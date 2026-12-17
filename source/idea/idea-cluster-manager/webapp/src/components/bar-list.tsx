// Counts by category as a compact list: label, bar and count (the share in the tooltip and the accessible name), largest first, the tail folded into "Other".
import React from "react";
import "./bar-list.css";

export interface BarListItem {
    key: string
    label: string
    count: number
}

export interface BarListRow extends BarListItem {
    other?: boolean
    percent: number
}

/** Sorts descending, keeps the first `limit` rows and sums the rest, plus `otherCount` the source did not itemise, into "Other". */
export function barListRows(items: BarListItem[], limit = 8, otherCount = 0): BarListRow[] {
    const sorted = [...items].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    const rest = sorted.slice(limit).reduce((sum, item) => sum + item.count, otherCount)
    const total = sorted.reduce((sum, item) => sum + item.count, otherCount)
    const rows: Array<BarListItem & {other?: boolean}> = sorted.slice(0, limit)
    if (rest > 0) {
        rows.push({key: '', label: 'Other', count: rest, other: true})
    }
    return rows.map(row => ({...row, percent: total ? row.count / total * 100 : 0}))
}

export const formatPercent = (percent: number) => percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`

export interface BarListProps {
    items: BarListItem[]
    otherCount?: number
    limit?: number
    // where a row links to; "Other" never links because it is not one value
    href?: (key: string) => string | undefined
    ariaLabel: string
    empty?: React.ReactNode
    // labels are figures or IDs (instance types): set in the mono face like everywhere else
    mono?: boolean
}

export function BarList({items, otherCount = 0, limit = 8, href, ariaLabel, empty = 'No sessions', mono}: BarListProps) {
    const rows = barListRows(items, limit, otherCount)
    if (!rows.length) {
        return <p className="bar-list__empty">{empty}</p>
    }
    const max = Math.max(...rows.map(row => row.count))
    return <ul className="bar-list" aria-label={ariaLabel}>
        {rows.map(row => {
            const link = row.other ? undefined : href?.(row.key)
            const percent = formatPercent(row.percent)
            const content = <>
                <span className={`bar-list__label${mono && !row.other ? ' mono' : ''}`} title={row.label}>{row.label}</span>
                <span className="bar-list__track" aria-hidden="true" title={`${percent} of the total`}>
                    <span className="bar-list__bar" style={{width: `${max ? row.count / max * 100 : 0}%`}}/>
                </span>
                <span className="bar-list__count mono">{row.count.toLocaleString('en-US')}</span>
            </>
            const name = `${row.label}: ${row.count} (${percent})`
            return <li key={row.other ? '$other' : row.key}>
                {link
                    ? <a className="bar-list__row bar-list__row--link" href={link} aria-label={name}>{content}</a>
                    : <div className="bar-list__row" aria-label={name}>{content}</div>}
            </li>
        })}
    </ul>
}
