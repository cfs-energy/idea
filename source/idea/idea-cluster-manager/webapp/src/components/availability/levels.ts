/*
 * GPU desktop size availability: signal bars whose count carries the level, so it reads without
 * colour. The level comes from EC2 Spot placement scores the desktop controller checks every
 * 30 minutes; it is a hint, never a reason to refuse a launch.
 */
// Availability levels and the size-substitution rules. No React here: common/utils.ts imports this
// file, and the service worker bundles utils.

export type AvailabilityLevel = 'available' | 'limited' | 'unavailable'

// colours are design tokens (src/ui/tokens.css), so they follow the theme
export const LEVELS: Record<AvailabilityLevel, { bars: number, color: string, label: string }> = {
    available: {bars: 3, color: 'var(--ok)', label: 'Available'},
    limited: {bars: 2, color: 'var(--warn)', label: 'Limited'},
    unavailable: {bars: 1, color: 'var(--danger)', label: 'Unavailable'},
}

export function isAvailabilityLevel(value: unknown): value is AvailabilityLevel {
    return value === 'available' || value === 'limited' || value === 'unavailable'
}

export function availabilityLabel(level: AvailabilityLevel): string {
    return LEVELS[level].label
}

export function availabilityColor(level: AvailabilityLevel): string {
    return LEVELS[level].color
}


/**
 * A type's level from a readings map keyed by size, or by family for the families read from
 * launches (the HPC ones).
 */
export function levelFromReadings(readings: { [key: string]: any } | undefined, instanceType: string): AvailabilityLevel | undefined {
    const reading = readings?.[instanceType] ?? readings?.[instanceType.split('.')[0]]
    return isAvailabilityLevel(reading?.level) ? reading.level : undefined
}

/** The size listing entry's level for its best zone, or for one zone when given. */
export function levelOf(instanceTypeInfo: any, zone?: string): AvailabilityLevel | undefined {
    const availability = instanceTypeInfo?.IdeaAvailability
    const level = zone ? availability?.zones?.[zone] : availability?.level
    return isAvailabilityLevel(level) ? level : undefined
}

/**
 * A like-for-like size that reads Available: same architecture and GPU maker, at least the CPUs
 * and memory of the wanted one, the smallest such. Undefined when none qualifies.
 */
export function likeForLike(wanted: any, candidates: any[], zone?: string): any | undefined {
    return candidates
        .filter(t => t.InstanceType !== wanted.InstanceType && levelOf(t, zone) === 'available'
            && fits(wanted, t))
        .sort((a, b) => cpus(a) - cpus(b) || mem(a) - mem(b))[0]
}

const arch = (t: any) => (t?.ProcessorInfo?.SupportedArchitectures ?? []).join(',')
const gpu = (t: any) => (t?.GpuInfo?.Gpus ?? []).map((g: any) => g.Manufacturer).join(',')
const cpus = (t: any) => t?.VCpuInfo?.DefaultVCpus ?? 0
const mem = (t: any) => t?.MemoryInfo?.SizeInMiB ?? 0
// a size can replace another in place: same processor architecture and GPU maker (or none), and
// at least its CPUs and memory
const fits = (wanted: any, t: any) => arch(t) === arch(wanted) && gpu(t) === gpu(wanted)
    && cpus(t) >= cpus(wanted) && mem(t) >= mem(wanted)
// the kind of family: m, c, r, g, gr, ... and its generation number
const kind = (t: any) => /^[a-z]+/.exec(t?.InstanceType ?? '')?.[0] ?? ''
const generation = (t: any) => Number(/^[a-z]+(\d+)/.exec(t?.InstanceType ?? '')?.[1] ?? 0)

/** The size this desktop's type should move to: previous generation, or no longer offered. */
export function needsNewerSize(current: any, listing: any[]): 'previous' | 'withdrawn' | undefined {
    if (!current) return undefined
    if (!listing.some(t => t.InstanceType === current.InstanceType)) return 'withdrawn'
    return current.CurrentGeneration === false ? 'previous' : undefined
}

/**
 * A current-generation size of the same kind (m for m, c for c, g for g) that fits in place, the
 * newest generation and then the smallest such, leaving out any that reads Unavailable in the zone.
 */
export function newerLikeForLike(wanted: any, candidates: any[], zone?: string): any | undefined {
    return candidates
        .filter(t => t.InstanceType !== wanted.InstanceType && t.CurrentGeneration !== false
            && kind(t) === kind(wanted) && levelOf(t, zone) !== 'unavailable' && fits(wanted, t))
        .sort((a, b) => generation(b) - generation(a) || cpus(a) - cpus(b) || mem(a) - mem(b))[0]
}

/** Instance types, one per line, each with its level when there is a reading. */

/**
 * The sizes the launch form offers: GPU sizes only when a GPU is required (or the software only
 * runs on one), CPU sizes otherwise. Nothing is hidden for its availability: an Unavailable size
 * sorts last with its badge, so a bad half hour never takes a size away.
 */
export function launchSizes(listing: any[], gpuRequired: boolean): any[] {
    const hasGpu = (t: any) => (t?.GpuInfo?.Gpus?.length ?? 0) > 0
    const gpuOnly = gpuRequired || !listing.some(t => !hasGpu(t))
    return listing.filter(t => hasGpu(t) === gpuOnly)
}
