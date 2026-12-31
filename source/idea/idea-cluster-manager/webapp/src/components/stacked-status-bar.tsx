// Parts of one whole as a single horizontal bar coloured by status tone, with a labelled count per part.
import React from "react";
import "./bar-list.css";

export type StatusTone = 'ok' | 'info' | 'warn' | 'danger' | 'muted'

export interface StatusSegment {
    label: string
    count: number
    tone: StatusTone
    // a second part in the same tone (Starting after Setting up) is striped, so neighbours never read as one
    hatch?: boolean
    href?: string
}

// raw enum values (READY) never reach the screen as shouted labels
export const sentenceCase = (label: string) => label.charAt(0).toUpperCase() + label.slice(1).toLowerCase()

/** "Ready 4 · Stopped 2 · Error 1", leaving out empty parts. */
export const statusSummary = (segments: StatusSegment[]) =>
    segments.filter(segment => segment.count > 0).map(segment => `${sentenceCase(segment.label)} ${segment.count}`).join(' · ')

export function StackedStatusBar({segments, ariaLabel, empty = 'No sessions'}: {segments: StatusSegment[], ariaLabel: string, empty?: React.ReactNode}) {
    const shown = segments.filter(segment => segment.count > 0)
    if (!shown.length) {
        return <p className="bar-list__empty">{empty}</p>
    }
    return <div className="status-bar">
        <div className="status-bar__track" role="img" aria-label={`${ariaLabel}: ${statusSummary(shown)}`}>
            {shown.map(segment => <span key={segment.label} className={`status-bar__segment ui-tone--${segment.tone}${segment.hatch ? ' status-bar--hatch' : ''}`} style={{flexGrow: segment.count}}/>)}
        </div>
        <ul className="status-bar__legend">
            {shown.map(segment => {
                const content = <>
                    <span className={`status-bar__swatch ui-tone--${segment.tone}${segment.hatch ? ' status-bar--hatch' : ''}`} aria-hidden="true"/>
                    {sentenceCase(segment.label)} <span className="mono status-bar__count">{segment.count}</span>
                </>
                return <li key={segment.label}>
                    {segment.href ? <a className="status-bar__item" href={segment.href}>{content}</a> : <span className="status-bar__item">{content}</span>}
                </li>
            })}
        </ul>
    </div>
}
