import React, {useEffect, useState} from "react";
import {AppContext} from "../../../common";
import {StatusTone} from "../../../components/stacked-status-bar";
import {sessionsHref} from "../virtual-desktop-dashboard";
import {STATE_GROUPS} from "./virtual-desktop-session-status-indicator";

export interface SummaryPart {
    count: number
    label: string
    tone?: StatusTone
    href?: string
}

/**
 * One line over a list: the counts that need attention first, each a filter link when it has one.
 * The total is the panel title's counter, so it is not said here again. Nothing when every count is zero.
 */
export function ListSummary({label, parts, children}: {label: string, parts: SummaryPart[], children?: React.ReactNode}) {
    if (!children && !parts.some(part => part.count > 0)) return null
    return <div className="vd-summary">
        <ul aria-label={label}>
            {parts.filter(part => part.count > 0).map(part => {
                const text = <><span className="mono">{part.count}</span> {part.label.toLowerCase()}</>
                return <li key={part.label} className="vd-summary__part">
                    {part.tone && <span className={`vd-diag__dot ui-tone--${part.tone}`} aria-hidden="true"/>}
                    {part.href ? <a className="vd-row-link" href={part.href}>{text}</a> : <span>{text}</span>}
                </li>
            })}
        </ul>
        {children}
    </div>
}

/** The summary line's height while its counts load, so the list under it does not move when they arrive. */
export const SummaryReserve = () => <div className="vd-summary vd-summary--reserve" aria-hidden="true"/>

// errors first, then what is moving, then what is settled
const ORDER = ['Failed', 'Setting up', 'Starting', 'Stopping', 'Terminating', 'Ready', 'Stopped']

/** The cluster-wide count of desktops by state, from the same analytics index as the overview. Says nothing if it cannot be read. */
export function SessionStateSummary({reloadKey}: {reloadKey?: number}) {
    const [counts, setCounts] = useState<Map<string, number>>()
    useEffect(() => {
        let current = true
        AppContext.get().getClusterSettingsService().getVirtualDesktopSettings().then(settings => {
            const index = settings?.opensearch?.dcv_session?.alias
            if (!index) return
            return AppContext.get().client().analytics().queryOpenSearch({
                data: {index, body: {size: 0, aggs: {state: {terms: {field: 'state.raw', size: 20}}}}}
            }).then(result => {
                const buckets: {key: string, doc_count: number}[] = (result.data?.aggregations as any)?.state?.buckets ?? []
                if (current) setCounts(new Map(buckets.map(bucket => [bucket.key, bucket.doc_count])))
            })
        }).catch(() => undefined)
        return () => {
            current = false
        }
    }, [reloadKey])
    if (!counts) return <SummaryReserve/>
    const parts = [...STATE_GROUPS].sort((a, b) => ORDER.indexOf(a.label) - ORDER.indexOf(b.label)).map(group => ({
        label: group.label,
        tone: group.tone,
        count: group.states.reduce((sum, state) => sum + (counts.get(state) ?? 0), 0),
        href: sessionsHref({state: group.states.join(',')})
    }))
    return <ListSummary label="Desktops" parts={parts}/>
}

/** Rank for listing desktops failure first, then in-between states, then ready, then stopped. */
export function stateRank(state?: string): number {
    const group = STATE_GROUPS.findIndex(entry => entry.states.includes(state ?? ''))
    return group < 0 ? ORDER.length : ORDER.indexOf(STATE_GROUPS[group].label)
}

export function byState<T extends {state?: string}>(items: T[]): T[] {
    return [...items].sort((a, b) => stateRank(a.state) - stateRank(b.state))
}
