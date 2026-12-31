import React from "react";
import {Project} from "../../client/data-model";
import Utils from "../../common/utils";
import {formatAgo, formatShortDateTime} from "./hpc-utils";

/** The projects a queue or application is open to, in one line: up to two by name, more as a count
 * with every name on hover. A list of bullets made every row as tall as its longest list. */
export function ProjectSummary({projects, total}: {projects?: Project[], total?: number}) {
    if (Utils.isEmpty(projects)) {
        return <span className="hpc-cost-none">{'\u2013'}</span>
    }
    const names = projects!.map(project => project.title || project.name || '')
    // total: how many enabled projects there are; a list of every one of them reads as "6 projects" on every row
    if (total != null && total > 2 && names.length >= total) {
        return <span title={names.join(', ')}>All projects</span>
    }
    if (names.length <= 2) {
        return <span>{names.join(', ')}</span>
    }
    return <span title={names.join(', ')}>{`${names.length} projects`}</span>
}

/** For a CSV or a sort: every project's name. */
export const projectNames = (projects?: Project[]) => (projects ?? []).map(project => project.title || project.name || '').join(', ')

/** A date in a table cell: mono, short, the full date and time on hover. Relative ("2 hr ago") where
 * the age is what matters, as on active jobs. */
export function DateCell({value, relative}: {value?: string, relative?: boolean}) {
    if (!value) {
        return <span className="mono hpc-cost-none">{'\u2013'}</span>
    }
    return <span className="mono" title={new Date(value).toLocaleString()}>{relative ? formatAgo(value) : formatShortDateTime(value)}</span>
}

const CENTS = new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2})

/** Money in a table column: always cents, so $24.87 and $113.00 line up on the decimal point. The page-wide
 * rule (cents only under $100) mixes "$113" with "$24.87" in one column. */
export const formatColumnMoney = (amount: number) => CENTS.format(amount)
