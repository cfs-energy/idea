// Plain desktop sizes for the launch panel: the allowed listing folded into a few named sizes by
// vCPU count, each the cheapest size that can start right now. Raw instance types stay behind the
// panel's "Show all instance types".
import {AvailabilityLevel, levelOf} from "../../components/availability/levels";

export interface PlainSize {
    name: string
    type: any
    rate?: number
    level?: AvailabilityLevel
    /** picked for the user until they choose another */
    preselected: boolean
}

const NAMES = ['Small', 'Medium', 'Large', 'X-Large']
const BALANCED_MIB_PER_VCPU = 4096
// one vCPU runs a remote desktop's session, compositor and browser badly: it is only in the full list
const MIN_VCPUS = 2
// where the panel starts, on a stack without a GPU
const PRESELECTED_VCPUS = 16

const vcpus = (t: any): number => t?.VCpuInfo?.DefaultVCpus ?? 0
const mib = (t: any): number => t?.MemoryInfo?.SizeInMiB ?? 0
export const hasGpu = (t: any) => (t?.GpuInfo?.Gpus?.length ?? 0) > 0
const generation = (t: any) => Number(/^[a-z]+(\d+)/.exec(t?.InstanceType ?? '')?.[1] ?? 0)
// unknown sits between a reading of available and one of limited: most sizes have no reading
const LEVEL_RANK = (t: any) => ({available: 0, limited: 2, unavailable: 3} as Record<string, number>)[levelOf(t) ?? ''] ?? 1
// a desktop shape: current generation, not bare metal, not burstable (credits run out mid-session)
const desktopShaped = (t: any) => t?.CurrentGeneration !== false && !t?.BareMetal && !/metal/.test(t?.InstanceType ?? '')
    && !t?.BurstablePerformanceSupported

/** The vCPU counts to offer: up to four in a row, with one step above the preselected count when there is one. */
function countsToOffer(all: number[], wantGpu: boolean): number[] {
    const roomy = all.filter(count => count >= MIN_VCPUS)
    const usable = roomy.length ? roomy : all
    // a GPU desktop is chosen by its card, and each step up costs far more: its smallest sizes lead
    if (wantGpu) return usable.slice(0, NAMES.length)
    // 4, 8, 16, 32: odd counts (12, 48) sit between the steps and stay in the full list
    const doubling = usable.filter(count => Number.isInteger(Math.log2(count)))
    const steps = doubling.length ? doubling : usable
    const above = steps.findIndex(count => count > PRESELECTED_VCPUS)
    const end = Math.max(NAMES.length, above < 0 ? steps.length : above + 1)
    return steps.slice(0, end).slice(-NAMES.length)
}

/**
 * Up to four named sizes, smallest first. GPU stacks get GPU sizes, the rest get sizes without a
 * GPU. Within a vCPU count, sizes with at least 4 GiB per vCPU are preferred, then the best
 * availability, then the lowest rate, then the newest generation. Preselected, among sizes not known
 * to be scarce or unavailable: 16 vCPU, else the nearest below it, else the nearest above. On a GPU
 * stack it is the cheapest.
 */
export function plainSizes(offered: any[], rateOf: (type: string) => number | undefined, wantGpu: boolean): PlainSize[] {
    const matching = offered.filter(t => hasGpu(t) === wantGpu)
    const kind = matching.length ? matching : offered
    const pool = kind.filter(desktopShaped)
    const candidates = pool.length ? pool : kind
    const counts = countsToOffer([...new Set(candidates.map(vcpus))].sort((a, b) => a - b), wantGpu)
    const sizes: PlainSize[] = counts.map((count, i) => {
        const same = candidates.filter(t => vcpus(t) === count)
        const balanced = same.filter(t => mib(t) / Math.max(1, count) >= BALANCED_MIB_PER_VCPU)
        const rate = (t: any) => rateOf(t.InstanceType) ?? Infinity
        const type = (balanced.length ? balanced : same)
            .sort((a, b) => LEVEL_RANK(a) - LEVEL_RANK(b) || rate(a) - rate(b) || generation(b) - generation(a) || mib(a) - mib(b))[0]
        return {name: NAMES[i], type, rate: rateOf(type.InstanceType), level: levelOf(type), preselected: false}
    })
    const startable = sizes.filter(s => s.level === undefined || s.level === 'available')
    const choices = startable.length ? startable : sizes.filter(s => s.level !== 'unavailable')
    const pick = wantGpu
        ? choices.reduce<PlainSize | undefined>((best, s) => !best || (s.rate ?? Infinity) < (best.rate ?? Infinity) ? s : best, undefined)
        : choices.filter(s => vcpus(s.type) <= PRESELECTED_VCPUS).pop() ?? choices[0]
    if (pick) pick.preselected = true
    return sizes
}

/** What someone asked for: at least this many vCPUs and GiB, and one GPU by name or '' for whatever the stack has. */
export interface SizeNeed {
    vcpus: number
    gib: number
    gpu: string
}

/** The GPUs the offered sizes carry, by name. */
export function gpuNames(offered: any[]): {name: string, label: string}[] {
    const labels = new Map<string, string>()
    for (const gpu of offered.flatMap(t => t?.GpuInfo?.Gpus ?? [])) {
        const name = gpu.Name ?? gpu.Manufacturer
        if (name) labels.set(name, [gpu.Manufacturer, gpu.Name].filter(Boolean).join(' '))
    }
    return [...labels].map(([name, label]) => ({name, label})).sort((a, b) => a.label.localeCompare(b.label))
}

/** Cheapest first; sizes without a price come after them, and unavailable sizes last. */
export function cheapestFirst(sizes: any[], rateOf: (type: string) => number | undefined): any[] {
    const last = (t: any) => levelOf(t) === 'unavailable' ? 1 : 0
    const rate = (t: any) => rateOf(t.InstanceType) ?? Number.MAX_VALUE
    return [...sizes].sort((a, b) => last(a) - last(b) || rate(a) - rate(b) || vcpus(a) - vcpus(b) || mib(a) - mib(b))
}

/** Every offered size that has what was asked for, cheapest first. */
export function sizesFor(offered: any[], need: SizeNeed, rateOf: (type: string) => number | undefined): any[] {
    const card = (t: any) => !need.gpu || (t?.GpuInfo?.Gpus ?? []).some((gpu: any) => (gpu.Name ?? gpu.Manufacturer) === need.gpu)
    return cheapestFirst(offered.filter(t => vcpus(t) >= need.vcpus && mib(t) >= need.gib * 1024 && card(t)), rateOf)
}
