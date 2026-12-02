/*
 * GPU desktop size availability: signal bars whose count carries the level, so it reads without
 * colour. The level comes from EC2 Spot placement scores the desktop controller checks every
 * 30 minutes; it is a hint, never a reason to refuse a launch.
 */
import React from "react";
import {
    colorBorderDividerDefault,
    colorTextStatusError,
    colorTextStatusSuccess,
    colorTextStatusWarning
} from "@cloudscape-design/design-tokens";

export type AvailabilityLevel = 'available' | 'limited' | 'unavailable'

const LEVELS: Record<AvailabilityLevel, { bars: number, color: string, label: string }> = {
    available: {bars: 3, color: colorTextStatusSuccess, label: 'Available'},
    limited: {bars: 2, color: colorTextStatusWarning, label: 'Limited'},
    unavailable: {bars: 1, color: colorTextStatusError, label: 'Unavailable'},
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

export function AvailabilityBars(props: { level: AvailabilityLevel }) {
    const {bars, color, label} = LEVELS[props.level]
    const fill = (n: number) => n <= bars ? color : colorBorderDividerDefault
    return <svg width="16" height="14" viewBox="0 0 18 16" role="img" aria-label={label} data-availability={props.level}>
        <rect x="1" y="9" width="4" height="6" rx="1" fill={fill(1)}/>
        <rect x="7" y="5" width="4" height="10" rx="1" fill={fill(2)}/>
        <rect x="13" y="1" width="4" height="14" rx="1" fill={fill(3)}/>
    </svg>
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
export function InstanceTypeLevels(props: { types?: string[], readings?: { [key: string]: any } }) {
    const types = props.types ?? []
    if (!types.length) {
        return <span>-</span>
    }
    return <span style={{display: 'flex', flexDirection: 'column', gap: '2px'}}>
        {types.map(type => {
            const level = levelFromReadings(props.readings, type)
            return <span key={type} style={{display: 'inline-flex', alignItems: 'center', gap: '6px'}}>
                {type}
                {level && <span style={{display: 'inline-flex', alignItems: 'center', gap: '4px', color: availabilityColor(level)}}>
                    <AvailabilityBars level={level}/>{availabilityLabel(level)}
                </span>}
            </span>
        })}
    </span>
}

/**
 * The sizes the launch form offers: GPU sizes only when a GPU is required (or the software only
 * runs on one), CPU sizes otherwise; sizes Unavailable in every zone are left out unless one is
 * selected or nothing else would be left.
 */
export function launchSizes(listing: any[], gpuRequired: boolean, selected?: string): any[] {
    const hasGpu = (t: any) => (t?.GpuInfo?.Gpus?.length ?? 0) > 0
    const gpuOnly = gpuRequired || !listing.some(t => !hasGpu(t))
    const kind = listing.filter(t => hasGpu(t) === gpuOnly)
    const usable = kind.filter(t => levelOf(t) !== 'unavailable' || t.InstanceType === selected)
    return usable.length > 0 ? usable : kind
}
