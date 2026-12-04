/*
 * Desktop instance types: every allow and deny entry with how often it read Unavailable
 * this week, so an administrator can turn off the ones that waste users' time. Disabling adds the
 * entry to the deny list, which a release upgrade never undoes; nothing is removed automatically.
 */
import React, {useEffect, useState} from "react";
import {Alert, Box, Button, Container, Header, SegmentedControl, SpaceBetween, StatusIndicator, Table} from "@cloudscape-design/components";
import {colorBorderDividerDefault} from "@cloudscape-design/design-tokens";
import {AppContext} from "../../common";
import {settingNotSavedMessage} from "../virtual-desktops/virtual-desktop-settings";
import {AvailabilityBars, availabilityColor, availabilityLabel, isAvailabilityLevel} from "../../components/availability/availability";

export interface CatalogRow {
    entry: string
    scope: 'family' | 'size'
    disabled: boolean
    disabled_by_family?: boolean
    // null when the region's offerings could not be read
    offered: boolean | null
    previous_generation: boolean
    in_use: number
    gpu: boolean
    level?: string | null
    days: { day: string, level: string }[]
}

// a GPU entry offered to users that read Unavailable on at least this many of its last 7 days
export const MOSTLY_UNAVAILABLE_DAYS = 5

export const unavailableDays = (row: CatalogRow) => row.days.filter(d => d.level === 'unavailable').length
export const mostlyUnavailable = (row: CatalogRow) => !row.disabled && unavailableDays(row) >= MOSTLY_UNAVAILABLE_DAYS

type Filter = 'all' | 'offered' | 'mostly-unavailable' | 'disabled'
const FILTERS: Record<Filter, (row: CatalogRow) => boolean> = {
    all: () => true,
    offered: row => !row.disabled,
    'mostly-unavailable': mostlyUnavailable,
    disabled: row => row.disabled,
}

function Week({row}: { row: CatalogRow }) {
    if (!row.days.length) {
        return <Box variant="small" color="text-body-secondary">No readings yet{row.gpu ? '' : ' (a CPU type reads only its own launches)'}</Box>
    }
    const n = unavailableDays(row)
    return <span style={{display: 'inline-flex', alignItems: 'center', gap: '10px'}}>
        <span role="img" aria-label={`Unavailable on ${n} of the last ${row.days.length} days`} style={{display: 'inline-flex', gap: '2px'}}>
            {row.days.map(d => <span key={d.day} title={`${d.day}: ${isAvailabilityLevel(d.level) ? availabilityLabel(d.level) : 'no reading'}`}
                style={{width: '8px', height: '16px', borderRadius: '2px',
                    background: row.disabled || !isAvailabilityLevel(d.level) ? colorBorderDividerDefault : availabilityColor(d.level)}}/>)}
        </span>
        <Box variant="small" color={mostlyUnavailable(row) ? 'text-status-error' : 'text-body-secondary'}>
            Unavailable {n} of {row.days.length} days
        </Box>
    </span>
}

export default function InstanceTypeCatalog({values, moduleId, onSaved}: {
    values: any, moduleId: string, onSaved: (patch: Record<string, any>) => void
}) {
    const [rows, setRows] = useState<CatalogRow[]>([])
    const [loading, setLoading] = useState(true)
    const [filter, setFilter] = useState<Filter>('all')
    const [confirming, setConfirming] = useState<CatalogRow | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const allow: string[] = values?.dcv_session?.instance_types?.allow ?? []
    const deny: string[] = values?.dcv_session?.instance_types?.deny ?? []

    const load = async () => {
        try {
            const result = await AppContext.get().client().virtualDesktopAdmin().listInstanceTypeCatalog({})
            setRows((result.listing ?? []) as CatalogRow[])
            setError('')
        } catch (e: any) {
            setError(e?.message ?? 'Could not load desktop instance types.')
        } finally {
            setLoading(false)
        }
    }
    useEffect(() => {
        void load()
    }, [])

    const save = async (nextAllow: string[], nextDeny: string[]) => {
        setBusy(true)
        try {
            const result = await AppContext.get().client().clusterSettings().updateModuleSettings({
                module_id: moduleId, settings: {dcv_session: {instance_types: {allow: nextAllow, deny: nextDeny}}}
            })
            if (!result.success) {
                throw new Error(settingNotSavedMessage(result))
            }
            onSaved({'dcv_session.instance_types.allow': nextAllow, 'dcv_session.instance_types.deny': nextDeny})
            setConfirming(null)
            await load()
        } catch (e: any) {
            setError(e?.message ?? 'The change was not saved.')
        } finally {
            setBusy(false)
        }
    }
    const disable = (row: CatalogRow) => save(allow, [...deny.filter(d => d !== row.entry), row.entry])
    const enable = (row: CatalogRow) => save(allow.includes(row.entry) ? allow : [...allow, row.entry], deny.filter(d => d !== row.entry))

    const worst = rows.filter(mostlyUnavailable)
    const sorted = [...rows].sort((a, b) => unavailableDays(b) - unavailableDays(a) || a.entry.localeCompare(b.entry))
    const count = (f: Filter) => rows.filter(FILTERS[f]).length

    return <Container header={<Header variant="h2"
        description="Every type users can choose, with how often it read Unavailable over the last 7 days in the best desktop zone. GPU types are checked every 30 minutes, and every type also reads its own launches. Nothing is removed automatically, and an upgrade never turns a disabled type back on.">
        Desktop instance types</Header>}>
        <SpaceBetween size="m">
            {error && <Alert type="error">{error}</Alert>}
            {worst.length > 0 && filter !== 'mostly-unavailable' && !confirming &&
                <Alert type="warning" action={<Button onClick={() => setFilter('mostly-unavailable')}>Review them</Button>}>
                    {worst.length} offered {worst.length === 1 ? 'type was' : 'types were'} Unavailable on most days this week: {worst.map(r => r.entry).join(', ')}. Disabling hides a type from new desktops; desktops already on it keep working and can still start.
                </Alert>}
            {confirming && <Alert type="warning" header={`Disable ${confirming.entry}?`} action={<SpaceBetween size="xs" direction="horizontal">
                <Button variant="link" disabled={busy} onClick={() => setConfirming(null)}>Cancel</Button>
                <Button variant="primary" loading={busy} onClick={() => disable(confirming)}>Disable {confirming.entry}</Button>
            </SpaceBetween>}>
                Users can't choose it for new desktops. {confirming.in_use > 0
                    ? `The ${confirming.in_use} ${confirming.in_use === 1 ? 'desktop' : 'desktops'} on it keep running and can still start.`
                    : 'No desktops use it.'} Upgrades will not turn it back on.
            </Alert>}
            <SegmentedControl selectedId={filter} onChange={e => setFilter(e.detail.selectedId as Filter)} label="Filter instance types" options={[
                {id: 'all', text: `All (${count('all')})`},
                {id: 'offered', text: `Offered (${count('offered')})`},
                {id: 'mostly-unavailable', text: `Mostly unavailable (${count('mostly-unavailable')})`},
                {id: 'disabled', text: `Disabled (${count('disabled')})`},
            ]}/>
            <Table variant="embedded" loading={loading} loadingText="Loading instance types" items={sorted.filter(FILTERS[filter])}
                empty={<Box textAlign="center" color="inherit">No instance types in this view.</Box>}
                columnDefinitions={[
                    {id: 'entry', header: 'Type', cell: row => <SpaceBetween size="xxxs">
                        <Box fontWeight="bold">{row.entry}</Box>
                        <Box variant="small" color="text-body-secondary">{row.scope === 'family' ? 'Whole family' : 'One size'}{row.previous_generation ? ' · previous generation' : ''}</Box>
                    </SpaceBetween>},
                    {id: 'in_use', header: 'Desktops', cell: row => <span style={{fontVariantNumeric: 'tabular-nums'}}>{row.in_use}</span>},
                    {id: 'now', header: 'Now', cell: row => isAvailabilityLevel(row.level)
                        ? <span style={{display: 'inline-flex', alignItems: 'center', gap: '6px'}}><AvailabilityBars level={row.level}/>{availabilityLabel(row.level)}</span>
                        : <Box color="text-body-secondary">-</Box>},
                    {id: 'week', header: 'Last 7 days', cell: row => <Week row={row}/>},
                    {id: 'status', header: 'Status', cell: row => row.offered === false
                        ? <StatusIndicator type="warning">Not offered in this region</StatusIndicator>
                        : row.disabled ? <StatusIndicator type="stopped">{row.disabled_by_family ? `Disabled with ${row.entry.split('.')[0]}` : 'Disabled'}</StatusIndicator> : <StatusIndicator type="success">Offered</StatusIndicator>},
                    {id: 'action', header: 'Action', cell: row => row.disabled_by_family
                        ? null
                        : row.disabled
                        ? <Button disabled={busy} onClick={() => enable(row)}>Enable</Button>
                        : <Button disabled={busy} onClick={() => setConfirming(row)}>Disable</Button>},
                ]}/>
        </SpaceBetween>
    </Container>
}
