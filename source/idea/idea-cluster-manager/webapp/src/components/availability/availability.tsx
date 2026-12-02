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

export type AvailabilityLevel = 'available' | 'limited' | 'scarce'

const LEVELS: Record<AvailabilityLevel, { bars: number, color: string, label: string }> = {
    available: {bars: 3, color: colorTextStatusSuccess, label: 'Available'},
    limited: {bars: 2, color: colorTextStatusWarning, label: 'Limited'},
    scarce: {bars: 1, color: colorTextStatusError, label: 'Scarce'},
}

export function isAvailabilityLevel(value: unknown): value is AvailabilityLevel {
    return value === 'available' || value === 'limited' || value === 'scarce'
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

/** The size listing entry's level for its best zone, or for one zone when given. */
export function levelOf(instanceTypeInfo: any, zone?: string): AvailabilityLevel | undefined {
    const availability = instanceTypeInfo?.IdeaAvailability
    const level = zone ? availability?.zones?.[zone] : availability?.level
    return isAvailabilityLevel(level) ? level : undefined
}

/**
 * A like-for-like size that reads Available: same architecture and GPU maker, at least the CPUs
 * and memory of the scarce one, the smallest such. Undefined when none qualifies.
 */
export function likeForLike(scarce: any, candidates: any[], zone?: string): any | undefined {
    const arch = (t: any) => (t?.ProcessorInfo?.SupportedArchitectures ?? []).join(',')
    const gpu = (t: any) => (t?.GpuInfo?.Gpus ?? []).map((g: any) => g.Manufacturer).join(',')
    const cpus = (t: any) => t?.VCpuInfo?.DefaultVCpus ?? 0
    const mem = (t: any) => t?.MemoryInfo?.SizeInMiB ?? 0
    return candidates
        .filter(t => t.InstanceType !== scarce.InstanceType && levelOf(t, zone) === 'available'
            && arch(t) === arch(scarce) && gpu(t) === gpu(scarce) && gpu(t) !== ''
            && cpus(t) >= cpus(scarce) && mem(t) >= mem(scarce))
        .sort((a, b) => cpus(a) - cpus(b) || mem(a) - mem(b))[0]
}
