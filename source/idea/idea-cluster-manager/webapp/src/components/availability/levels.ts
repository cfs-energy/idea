/*
 * GPU desktop size availability: signal bars whose count carries the level, so it reads without
 * colour. The level comes from EC2 Spot placement scores the desktop controller checks every
 * 30 minutes; it is a hint, never a reason to refuse a launch.
 */
// Availability levels and the size-substitution rules. No React here: common/utils.ts imports this
// file, and the service worker bundles utils.

export type AvailabilityLevel = 'available' | 'limited' | 'unavailable'

export interface AvailabilityReading {
    level: AvailabilityLevel
    confirmed?: boolean
}

// colours are design tokens (src/ui/tokens.css), so they follow the theme
export const LEVELS: Record<AvailabilityLevel, { bars: number, color: string, label: string }> = {
    available: {bars: 3, color: 'var(--ok)', label: 'Likely available'},
    limited: {bars: 2, color: 'var(--warn)', label: 'Limited'},
    unavailable: {bars: 1, color: 'var(--danger)', label: 'Unavailable'},
}

export function isAvailabilityLevel(value: unknown): value is AvailabilityLevel {
    return value === 'available' || value === 'limited' || value === 'unavailable'
}

export function asAvailabilityReading(value: unknown): AvailabilityReading | undefined {
    if (isAvailabilityLevel(value)) {
        return {level: value, confirmed: false}
    }
    if (typeof value === 'object' && value !== null) {
        const candidate = value as { level?: unknown, confirmed?: unknown }
        if (isAvailabilityLevel(candidate.level)) {
            return {level: candidate.level, confirmed: candidate.confirmed === true}
        }
    }
    return undefined
}

export function availabilityLabel(reading: AvailabilityReading | AvailabilityLevel): string {
    const item = typeof reading === 'string' ? {level: reading, confirmed: false} : reading
    if (item.level === 'available') {
        return item.confirmed === true ? 'Available' : 'Likely available'
    }
    return LEVELS[item.level].label
}

export function availabilityColor(level: AvailabilityLevel): string {
    return LEVELS[level].color
}


/**
 * A type's reading from a readings map keyed by size, or by family for the families read from
 * launches (the HPC ones).
 */
export function readingFromReadings(readings: { [key: string]: any } | undefined, instanceType: string): AvailabilityReading | undefined {
    const reading = readings?.[instanceType] ?? readings?.[instanceType.split('.')[0]]
    return asAvailabilityReading(reading)
}

export function levelFromReadings(readings: { [key: string]: any } | undefined, instanceType: string): AvailabilityLevel | undefined {
    return readingFromReadings(readings, instanceType)?.level
}

/** The size listing entry's reading for its best zone, or for one zone when given. */
export function readingOf(instanceTypeInfo: any, zone?: string): AvailabilityReading | undefined {
    const availability = instanceTypeInfo?.IdeaAvailability
    const level = zone ? availability?.zones?.[zone] : availability?.level
    const confirmed = zone ? (availability?.confirmed_zones ?? []).includes(zone) : availability?.confirmed === true
    return isAvailabilityLevel(level) ? {level, confirmed} : undefined
}

/** The size listing entry's level for its best zone, or for one zone when given. */
export function levelOf(instanceTypeInfo: any, zone?: string): AvailabilityLevel | undefined {
    return readingOf(instanceTypeInfo, zone)?.level
}

/**
 * A like-for-like size that reads Available: same architecture, same GPU model with at least as
 * many GPUs, and at least the CPUs and memory of the wanted one: newest generation first, then
 * smallest. Undefined when none qualifies.
 */
export function likeForLike(wanted: any, candidates: any[], zone?: string): any | undefined {
    return candidates
        .filter(t => t.InstanceType !== wanted.InstanceType && levelOf(t, zone) === 'available'
            && fits(wanted, t))
        .sort((a, b) => generation(b) - generation(a) || gpuTotal(a) - gpuTotal(b) || cpus(a) - cpus(b) || mem(a) - mem(b))[0]
}

const arch = (t: any) => (t?.ProcessorInfo?.SupportedArchitectures ?? []).join(',')
const cpus = (t: any) => t?.VCpuInfo?.DefaultVCpus ?? 0
const mem = (t: any) => t?.MemoryInfo?.SizeInMiB ?? 0
const gpuCounts = (t: any): Map<string, number> => {
    const counts = new Map<string, number>()
    for (const g of t?.GpuInfo?.Gpus ?? []) {
        const key = `${g?.Manufacturer ?? ''}|${g?.Name ?? ''}`
        counts.set(key, (counts.get(key) ?? 0) + (g?.Count ?? 1))
    }
    return counts
}
const gpuTotal = (t: any): number => (t?.GpuInfo?.Gpus ?? []).reduce((sum: number, g: any) => sum + (g?.Count ?? 1), 0)
const gpuFits = (wanted: any, candidate: any): boolean => {
    const w = gpuCounts(wanted), c = gpuCounts(candidate)
    if (w.size !== c.size) return false
    for (const [key, count] of w) {
        if ((c.get(key) ?? 0) < count) return false
    }
    return true
}
// a size can replace another in place: same processor architecture, same GPU model with at least
// as many GPUs (or none), and at least its CPUs and memory
const fits = (wanted: any, t: any) => arch(t) === arch(wanted) && gpuFits(wanted, t)
    && cpus(t) >= cpus(wanted) && mem(t) >= mem(wanted)
// the kind of family: m, c, r, g, gr, ... and its numeric generation (10 > 9)
const kind = (t: any) => /^[a-z]+/.exec(t?.InstanceType ?? '')?.[0] ?? ''
const generation = (t: any) => {
    const match = /^[a-z]+(\d+)/i.exec(t?.InstanceType ?? '')
    return match ? Number.parseInt(match[1], 10) : 0
}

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
