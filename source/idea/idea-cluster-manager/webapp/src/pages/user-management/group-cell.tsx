import React from 'react';
import {Box, Popover, SpaceBetween, StatusIndicator} from '../../ui';
import {fromNow} from '../cluster-admin/cluster-services';
import '../cluster-admin/admin.css';

/** A one-line cell for a list of group names: the name when there is one, else a count that opens the full list. */
export function GroupCell({groups, empty = '—'}: {groups?: string[] | null; empty?: string}) {
    if (!groups?.length) return <Box color="text-body-secondary" tagOverride="span">{empty}</Box>;
    if (groups.length === 1) return <span className="mono">{groups[0]}</span>;
    return <Popover dismissButton={false} position="bottom" size="small" header={`${groups.length} groups`}
        content={<ul className="admin-group-list">{groups.map(group => <li key={group} className="mono">{group}</li>)}</ul>}>
        {`${groups.length} groups`}
    </Popover>;
}

export const groupsExport = (groups?: string[] | null) => (groups ?? []).join(', ');

/** A background task failed for this user or group: a short status, with the detail and time behind a popover. */
export function TaskFailureStatus({failure, label = 'Sync failed'}: {failure: {task?: string; message?: string; at?: string}; label?: string}) {
    const at = failure.at ? new Date(failure.at) : null;
    const when = at && !Number.isNaN(at.getTime()) ? at : null;
    return <Popover dismissButton={false} position="bottom" size="medium" header={label} content={<SpaceBetween size="xxs">
        <span>{failure.message || 'The last background change did not complete.'}</span>
        {when && <Box variant="small" color="text-body-secondary"><span title={when.toISOString()}>{fromNow(when.toISOString())}</span></Box>}
    </SpaceBetween>}>
        {/* dotted underline: the status opens its detail */}
        <span className="admin-popover-trigger"><StatusIndicator type="error">{label}</StatusIndicator></span>
    </Popover>;
}

/** A list date: "Dec 15, 2026" in mono (a list compares days, and a time wraps a phone card), the full local time on hover; a dash when missing or unreadable. */
export function ListDate({value}: {value?: string | null}) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return <Box color="text-body-secondary" tagOverride="span">—</Box>;
    return <span className="mono" title={date.toLocaleString()}>{date.toLocaleDateString(undefined, {year: 'numeric', month: 'short', day: 'numeric'})}</span>;
}
