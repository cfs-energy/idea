// Plain desktop sizes for the launch panel: the allowed listing folded into a few named sizes by
// vCPU count, each the cheapest size that can start right now. Raw instance types stay behind the
// panel's "Show all instance types".
import {AvailabilityLevel, levelOf} from "../../components/availability/levels";

export interface PlainSize {
    name: string
    type: any
    rate?: number
    level?: AvailabilityLevel
    recommended: boolean
}

const NAMES = ['Small', 'Medium', 'Large', 'X-Large']
const BALANCED_MIB_PER_VCPU = 4096
const MIN_RECOMMENDED_VCPUS = 2

const vcpus = (t: any): number => t?.VCpuInfo?.DefaultVCpus ?? 0
const mib = (t: any): number => t?.MemoryInfo?.SizeInMiB ?? 0
export const hasGpu = (t: any) => (t?.GpuInfo?.Gpus?.length ?? 0) > 0
const generation = (t: any) => Number(/^[a-z]+(\d+)/.exec(t?.InstanceType ?? '')?.[1] ?? 0)
// unknown sits between a reading of available and one of limited: most sizes have no reading
const LEVEL_RANK = (t: any) => ({available: 0, limited: 2, unavailable: 3} as Record<string, number>)[levelOf(t) ?? ''] ?? 1
// a desktop shape: current generation, not bare metal, not burstable (credits run out mid-session)
const desktopShaped = (t: any) => t?.CurrentGeneration !== false && !t?.BareMetal && !/metal/.test(t?.InstanceType ?? '')
    && !t?.BurstablePerformanceSupported

/**
 * Up to four named sizes, smallest first. GPU stacks get GPU sizes, the rest get sizes without a
 * GPU. Within a vCPU count, sizes with at least 4 GiB per vCPU are preferred, then the best
 * availability, then the lowest rate, then the newest generation. The cheapest size with at least
 * two vCPUs that is not known to be scarce or unavailable is recommended.
 */
export function plainSizes(offered: any[], rateOf: (type: string) => number | undefined, wantGpu: boolean): PlainSize[] {
    const matching = offered.filter(t => hasGpu(t) === wantGpu)
    const kind = matching.length ? matching : offered
    const pool = kind.filter(desktopShaped)
    const candidates = pool.length ? pool : kind
    const counts = [...new Set(candidates.map(vcpus))].sort((a, b) => a - b).slice(0, NAMES.length)
    const sizes: PlainSize[] = counts.map((count, i) => {
        const same = candidates.filter(t => vcpus(t) === count)
        const balanced = same.filter(t => mib(t) / Math.max(1, count) >= BALANCED_MIB_PER_VCPU)
        const rate = (t: any) => rateOf(t.InstanceType) ?? Infinity
        const type = (balanced.length ? balanced : same)
            .sort((a, b) => LEVEL_RANK(a) - LEVEL_RANK(b) || rate(a) - rate(b) || generation(b) - generation(a) || mib(a) - mib(b))[0]
        return {name: NAMES[i], type, rate: rateOf(type.InstanceType), level: levelOf(type), recommended: false}
    })
    const startable = sizes.filter(s => s.level === undefined || s.level === 'available')
    const choices = startable.length ? startable : sizes.filter(s => s.level !== 'unavailable')
    // one vCPU runs a remote desktop's session, compositor and browser badly: recommend two or more when the
    // stack offers it; a one-vCPU size stays on the list to pick
    const roomy = choices.filter(s => vcpus(s.type) >= MIN_RECOMMENDED_VCPUS)
    const pick = (roomy.length ? roomy : choices)
        .reduce<PlainSize | undefined>((best, s) => !best || (s.rate ?? Infinity) < (best.rate ?? Infinity) ? s : best, undefined)
    if (pick) pick.recommended = true
    return sizes
}
