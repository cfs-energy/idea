/*
 * Formats EC2 instance sizes specs-first (vCPU, memory, GPU, hourly price) with the EC2 type
 * second, and detects ARM / Graviton sizes so they are labelled clearly and never auto-chosen.
 */

import {SocaInstanceTypeOptions, SocaMemory} from '../../client/data-model';
import {formatMoney} from './hpc-utils';

export function isArmInstance(name?: string, option?: SocaInstanceTypeOptions): boolean {
    if (option?.architecture && option.architecture.toLowerCase().includes('arm')) {
        return true;
    }
    if (!name) {
        return false;
    }
    // AWS Graviton instance families carry a 'g' suffix right after the generation digit (e.g. c8g., m7gd., r8gn.)
    return /^[a-z]+\d+g[a-z]*\./i.test(name.trim());
}

export function memoryGiB(memory?: SocaMemory): number | null {
    if (memory?.value == null || !Number.isFinite(memory.value)) {
        return null;
    }
    const unit = (memory.unit || 'mib').toLowerCase();
    if (unit === 'mib' || unit === 'mb') {
        return Math.round((memory.value / 1024) * 10) / 10;
    }
    if (unit === 'gib' || unit === 'gb') {
        return Math.round(memory.value * 10) / 10;
    }
    if (unit === 'tib' || unit === 'tb') {
        return Math.round(memory.value * 1024 * 10) / 10;
    }
    return null;
}

export function formatInstanceSizeLabel(
    name: string,
    option?: SocaInstanceTypeOptions,
    hourlyRate?: number
): string {
    const parts: string[] = [];
    const vcpus = option?.default_vcpu_count ?? (
        option?.default_core_count != null
            ? option.default_core_count * (option.default_threads_per_core ?? option.threads_per_core ?? 1)
            : undefined
    );
    if (vcpus != null && vcpus > 0) {
        parts.push(`${vcpus} vCPU`);
    }
    const gib = memoryGiB(option?.memory);
    if (gib != null && gib > 0) {
        parts.push(`${gib} GiB`);
    }
    if (option?.gpu_count != null && option.gpu_count > 0) {
        const gpuLabel = option.gpu_name ? `${option.gpu_count}× ${option.gpu_name} GPU` : `${option.gpu_count} GPU`;
        parts.push(gpuLabel);
    }
    if (hourlyRate != null && Number.isFinite(hourlyRate) && hourlyRate > 0) {
        parts.push(`${formatMoney(hourlyRate)}/hr`);
    }
    if (isArmInstance(name, option)) {
        parts.push('needs ARM software');
    }
    if (parts.length === 0) {
        return name;
    }
    return `${parts.join(' · ')} (${name})`;
}

/**
 * Picks the first non-ARM instance type from a queue's list so generated samples never
 * preselect or auto-choose a Graviton size.
 */
export function pickDefaultNonArmInstance(
    instanceTypes: ReadonlyArray<string>,
    optionsByName: ReadonlyMap<string, SocaInstanceTypeOptions>
): string | undefined {
    return instanceTypes.find((name) => !isArmInstance(name, optionsByName.get(name)));
}

/**
 * Finds the smallest non-ARM allowed instance type with strictly more memory than the current one
 * (used for OOM Run again suggestions).
 */
export function pickHigherMemoryInstance(
    currentName: string | undefined,
    candidates: ReadonlyArray<string>,
    optionsByName: ReadonlyMap<string, SocaInstanceTypeOptions>
): string | undefined {
    const currentMem = memoryGiB(currentName ? optionsByName.get(currentName)?.memory : undefined) ?? 0;
    const currentIsArm = isArmInstance(currentName, currentName ? optionsByName.get(currentName) : undefined);
    const larger = candidates
        .filter((name) => {
            if (name === currentName) {
                return false;
            }
            const opt = optionsByName.get(name);
            // never switch an x86 job onto ARM automatically
            if (!currentIsArm && isArmInstance(name, opt)) {
                return false;
            }
            const mem = memoryGiB(opt?.memory);
            return mem != null && mem > currentMem;
        })
        .sort((a, b) => {
            const memA = memoryGiB(optionsByName.get(a)?.memory) ?? Number.MAX_SAFE_INTEGER;
            const memB = memoryGiB(optionsByName.get(b)?.memory) ?? Number.MAX_SAFE_INTEGER;
            return memA - memB;
        });
    return larger[0];
}

/**
 * Summarizes a queue's allowed machine sizes in plain words (vCPU, memory, GPU, ARM)
 * without listing raw EC2 type names in form help text.
 */
export function formatQueueSizesSummary(
    queue: {name?: string; architecture?: string; instance_types?: string[]} | undefined,
    optionsByName: ReadonlyMap<string, SocaInstanceTypeOptions>
): string {
    if (!queue?.name) {
        return '';
    }
    const types = (queue.instance_types ?? []).filter(Boolean);
    const vcpus: number[] = [];
    const mems: number[] = [];
    let hasGpu = false;
    const gpuNames = new Set<string>();
    let armCount = 0;

    for (const name of types) {
        const opt = optionsByName.get(name);
        if (isArmInstance(name, opt)) {
            armCount++;
        }
        if (!opt) {
            continue;
        }
        const v = opt.default_vcpu_count ?? (
            opt.default_core_count != null
                ? opt.default_core_count * (opt.default_threads_per_core ?? opt.threads_per_core ?? 1)
                : undefined
        );
        if (v != null && v > 0) {
            vcpus.push(v);
        }
        const gib = memoryGiB(opt.memory);
        if (gib != null && gib > 0) {
            mems.push(gib);
        }
        if (opt.gpu_count != null && opt.gpu_count > 0) {
            hasGpu = true;
            if (opt.gpu_name) {
                gpuNames.add(opt.gpu_name);
            }
        }
    }

    const parts: string[] = [];
    if (vcpus.length > 0) {
        const minV = Math.min(...vcpus);
        const maxV = Math.max(...vcpus);
        parts.push(minV === maxV ? `${minV} vCPU` : `${minV} to ${maxV} vCPU`);
    }
    if (mems.length > 0) {
        const minM = Math.min(...mems);
        const maxM = Math.max(...mems);
        parts.push(minM === maxM ? `${minM} GiB` : `${minM} to ${maxM} GiB`);
    }
    if (hasGpu) {
        parts.push(gpuNames.size > 0 ? `GPU (${Array.from(gpuNames).join(', ')})` : 'GPU');
    }
    const allArm = types.length > 0 && armCount === types.length;
    if (allArm || queue.architecture?.toLowerCase() === 'arm64') {
        parts.push('needs ARM software');
    } else if (armCount > 0) {
        parts.push('includes ARM sizes');
    }

    if (parts.length > 0) {
        return `Queue ${queue.name}: ${parts.join(', ')}.`;
    }
    if (types.length > 0) {
        const noun = types.length === 1 ? 'size' : 'sizes';
        const arch = queue.architecture ? ` (${queue.architecture})` : '';
        return `Queue ${queue.name}${arch}: ${types.length} ${noun} available.`;
    }
    return '';
}
