/*
 * GPU desktop size availability: signal bars whose count carries the level, so it reads without
 * colour. The level comes from EC2 Spot placement scores the desktop controller checks every
 * 30 minutes; it is a hint, never a reason to refuse a launch.
 */
import React from "react";
import {AvailabilityLevel, AvailabilityReading, availabilityColor, availabilityLabel, LEVELS, readingFromReadings} from "./levels";

export * from "./levels";

export function AvailabilityBars(props: { level: AvailabilityLevel, confirmed?: boolean } | { reading: AvailabilityReading }) {
    const reading: AvailabilityReading = 'reading' in props ? props.reading : {level: props.level, confirmed: props.confirmed}
    const {bars, color} = LEVELS[reading.level]
    const label = availabilityLabel(reading)
    const fill = (n: number) => n <= bars ? color : 'var(--line-strong)'
    return <svg width="16" height="14" viewBox="0 0 18 16" role="img" aria-label={label} data-availability={reading.level}>
        <rect x="1" y="9" width="4" height="6" rx="1" style={{fill: fill(1)}}/>
        <rect x="7" y="5" width="4" height="10" rx="1" style={{fill: fill(2)}}/>
        <rect x="13" y="1" width="4" height="14" rx="1" style={{fill: fill(3)}}/>
    </svg>
}

export function InstanceTypeLevels(props: { types?: string[], readings?: { [key: string]: any } }) {
    const types = props.types ?? []
    if (!types.length) {
        return <span>-</span>
    }
    return <span style={{display: 'flex', flexDirection: 'column', gap: '2px'}}>
        {types.map(type => {
            const reading = readingFromReadings(props.readings, type)
            return <span key={type} style={{display: 'inline-flex', alignItems: 'center', gap: '6px'}}>
                {type}
                {reading && <span style={{display: 'inline-flex', alignItems: 'center', gap: '4px', color: availabilityColor(reading.level)}}>
                    <AvailabilityBars reading={reading}/>{availabilityLabel(reading)}
                </span>}
            </span>
        })}
    </span>
}
