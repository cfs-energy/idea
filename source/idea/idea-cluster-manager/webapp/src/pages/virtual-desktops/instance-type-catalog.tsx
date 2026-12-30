/*
 * Desktop instance types: every allow and deny entry with how often it read Unavailable
 * this week, so an administrator can turn off the ones that waste users' time. Disabling adds the
 * entry to the deny list, which a release upgrade never undoes; nothing is removed automatically.
 */
import React, {useEffect, useState} from "react";
import {Alert, Box, Button, Container, Header, Input, SpaceBetween, StatusIndicator} from "../../ui";
import {AppContext} from "../../common";
import {settingNotSavedMessage} from "./virtual-desktop-settings";
import {AvailabilityBars, availabilityLabel, isAvailabilityLevel} from "../../components/availability/availability";
import '../cluster-admin/admin.css';
import './instance-types.css';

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
    confirmed?: boolean
    days: { day: string, level: string }[]
}

// a GPU entry offered to users that read Unavailable on at least this many of its last 7 days
export const MOSTLY_UNAVAILABLE_DAYS = 5

export const unavailableDays = (row: CatalogRow) => row.days.filter(d => d.level === 'unavailable').length
/** What the 7-day bar shows in words: the amber days too, so the label and the bar count the same days. */
export const weekLabel = (row: CatalogRow) => {
    const limited = row.days.filter(d => d.level === 'limited').length
    const n = unavailableDays(row)
    return limited ? `Limited ${limited} · unavailable ${n} of ${row.days.length} days` : `Unavailable ${n} of ${row.days.length} days`
}
export const mostlyUnavailable = (row: CatalogRow) => !row.disabled && unavailableDays(row) >= MOSTLY_UNAVAILABLE_DAYS

/** The deny entry (the type itself or its family) that overrides this type's allow entry, if any. */
export const cancelledBy = (row: CatalogRow, allow: string[], deny: string[]): string | undefined => {
    if (!allow.includes(row.entry)) return undefined
    const family = row.entry.split('.')[0]
    return deny.includes(row.entry) ? row.entry : row.entry !== family && deny.includes(family) ? family : undefined
}

type Filter = 'all' | 'offered' | 'mostly-unavailable' | 'disabled'
const FILTERS: Record<Filter, (row: CatalogRow) => boolean> = {
    all: () => true,
    offered: row => !row.disabled,
    'mostly-unavailable': mostlyUnavailable,
    disabled: row => row.disabled,
}
// the worst families sort first, so the first rows are the ones worth reading
const PAGE = 10

const FILTER_LABELS: Record<Filter, string> = {all: 'All', offered: 'Offered', 'mostly-unavailable': 'Mostly unavailable', disabled: 'Disabled'}

export const familyOf = (entry: string) => entry.split('.')[0]

export interface FamilyGroup {
    family: string
    // the family's own allow or deny entry, when there is one
    row?: CatalogRow
    sizes: CatalogRow[]
}

/** Rows grouped by family, the family's own entry first; families with the most unavailable days first, then newest generation first. */
export function groupByFamily(rows: CatalogRow[]): FamilyGroup[] {
    const groups = new Map<string, FamilyGroup>()
    for (const row of rows) {
        const family = familyOf(row.entry)
        const group = groups.get(family) ?? {family, sizes: []}
        if (row.scope === 'family' && row.entry === family) group.row = row
        else group.sizes.push(row)
        groups.set(family, group)
    }
    const worst = (group: FamilyGroup) => Math.max(...[group.row, ...group.sizes].filter((row): row is CatalogRow => !!row).map(row => unavailableDays(row)))
    const familyGen = (family: string) => {
        const match = /^[a-z]+(\d+)/i.exec(family)
        return match ? Number.parseInt(match[1], 10) : 0
    }
    return [...groups.values()]
        .map(group => ({...group, sizes: [...group.sizes].sort((a, b) => a.entry.localeCompare(b.entry, 'en', {numeric: true}))}))
        .sort((a, b) => worst(b) - worst(a) || familyGen(b.family) - familyGen(a.family) || a.family.localeCompare(b.family, 'en', {numeric: true}))
}

function Week({row}: { row: CatalogRow }) {
    if (!row.days.length) {
        return <span className="vd-types__quiet">No readings yet{row.gpu ? '' : ' (a CPU type reads only its own launches)'}</span>
    }
    const n = unavailableDays(row)
    // a clean week says nothing: Offered already says it can be launched, and the header counts the clean ones
    if (n === 0) return null
    return <span className="admin-inline">
        <span role="img" aria-label={`Unavailable on ${n} of the last ${row.days.length} days`} className="admin-week">
            {row.days.map(d => <span key={d.day} title={`${d.day}: ${isAvailabilityLevel(d.level) ? availabilityLabel({level: d.level}) : 'no reading'}`}
                className={`admin-week__day${!row.disabled && isAvailabilityLevel(d.level) ? ` admin-week__day--${d.level}` : ''}`}/>)}
        </span>
        <span className={mostlyUnavailable(row) ? 'vd-types__bad' : 'vd-types__warn'}>{weekLabel(row)}</span>
    </span>
}

function Status({row, allow, deny}: {row: CatalogRow, allow: string[], deny: string[]}) {
    const cancel = cancelledBy(row, allow, deny)
    return <span className="vd-types__status">
        {row.offered === false
            ? <StatusIndicator type="warning">Not offered in this region</StatusIndicator>
            : row.disabled ? <StatusIndicator type="stopped">{row.disabled_by_family ? `Disabled with ${familyOf(row.entry)}` : 'Disabled'}</StatusIndicator> : <StatusIndicator type="success">Offered</StatusIndicator>}
        {cancel && <span className="vd-types__warn">In the allow list, but deny {cancel} cancels it</span>}
    </span>
}

export default function InstanceTypeCatalog({values, moduleId, onSaved}: {
    values: any, moduleId: string, onSaved: (patch: Record<string, any>) => void
}) {
    const [rows, setRows] = useState<CatalogRow[]>([])
    const [loading, setLoading] = useState(true)
    const [filter, setFilter] = useState<Filter>('all')
    const [query, setQuery] = useState('')
    const [open, setOpen] = useState<Record<string, boolean>>({})
    const [showAll, setShowAll] = useState(false)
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
    const families = groupByFamily(rows)
    // counted in families, the unit the list shows a row for
    const count = (f: Filter) => families.filter(group => [group.row, ...group.sizes].some(row => row && FILTERS[f](row))).length
    const term = query.trim().toLowerCase()
    const shown = rows.filter(FILTERS[filter]).filter(row => !term || row.entry.toLowerCase().includes(term))
    // a group shows when its family entry or any size matches; the family line always heads it
    const groups = families.flatMap(group => {
        const sizes = group.sizes.filter(row => shown.includes(row))
        const own = group.row && shown.includes(group.row)
        return own || sizes.length ? [{...group, sizes, own}] : []
    })
    const shownGroups = showAll ? groups : groups.slice(0, PAGE)
    const cleanWeek = families.filter(group => [group.row, ...group.sizes].every(row => !row || (row.days.length && !unavailableDays(row)))).length
    const attention = (row: CatalogRow) => mostlyUnavailable(row) || row.offered === false || !!cancelledBy(row, allow, deny)
    const isOpen = (group: FamilyGroup) => open[group.family] ?? (!!term || filter !== 'all' || [group.row, ...group.sizes].some(row => row && attention(row)))
    const action = (row: CatalogRow) => row.disabled_by_family ? null
        : row.disabled ? <Button disabled={busy} onClick={() => enable(row)}>Enable</Button>
        : <Button variant="inline-link" disabled={busy} onClick={() => setConfirming(row)}>Disable</Button>

    // three columns: the name (with how its week went, when it was not clean), desktops on it, and its status
    const cells = (row: CatalogRow) => <>
        <span className="vd-types__used mono" title="Desktops on this type">{row.in_use}<span className="vd-types__unit"> {row.in_use === 1 ? 'desktop' : 'desktops'}</span></span>
        <Status row={row} allow={allow} deny={deny}/>
        <span className="vd-types__action">{action(row)}</span>
    </>
    // the live reading only when it is not plain Available, and the week only when it had a bad day
    const health = (row: CatalogRow) => {
        const reading = isAvailabilityLevel(row.level) ? {level: row.level, confirmed: row.confirmed === true} : undefined
        const now = reading && reading.level !== 'available'
            ? <span className="admin-inline vd-types__quiet"><AvailabilityBars reading={reading}/>{availabilityLabel(reading)} now</span> : null
        const week = <Week row={row}/>
        return <span className="vd-types__health">{week}{now}</span>
    }
    const size = (row: CatalogRow) => <div className="vd-types__row">
        <span className="vd-types__name">
            <span className="mono">{row.entry}</span>
            {row.previous_generation && <span className="vd-types__quiet">previous generation</span>}
            {health(row)}
        </span>
        {cells(row)}
    </div>
    // one row per family: its name (the fold toggle when it has sizes), then the family entry's own state when it is listed
    const familyRow = (group: FamilyGroup, expanded: boolean, used: number) => {
        const own = group.row
        const meta = [own ? 'whole family' : '', group.sizes.length ? `${group.sizes.length} ${group.sizes.length === 1 ? 'size' : 'sizes'}` : '',
            !own && used ? `${used} ${used === 1 ? 'desktop' : 'desktops'}` : '', own?.previous_generation ? 'previous generation' : ''].filter(Boolean).join(' · ')
        const name = <>
            <span className="vd-types__line"><span className="mono vd-types__family">{own ? `${group.family}.*` : group.family}</span>
                <span className="vd-types__quiet vd-types__meta"> {meta}</span></span>
            {own && health(own)}
        </>
        return <div className="vd-types__row vd-types__row--family">
            {group.sizes.length > 0
                ? <button type="button" className="vd-types__name vd-types__toggle" aria-label={`${own ? `${group.family}.*` : group.family} ${meta}`} aria-expanded={expanded} aria-controls={`vd-types-${group.family}`}
                    onClick={() => setOpen({...open, [group.family]: !expanded})}>
                    <span className="vd-types__chevron" aria-hidden="true"/>{name}
                </button>
                : <span className="vd-types__name vd-types__toggle--static">{name}</span>}
            {own && cells(own)}
        </div>
    }

    return <Container header={<Header variant="h2"
        description={`What users can pick when they launch a desktop. Availability is over the last 7 days in the best zone.${cleanWeek ? ` ${cleanWeek} of ${families.length} ${families.length === 1 ? 'family was' : 'families were'} available all week.` : ''}`}>
        Desktop instance types</Header>}>
        <div className="vd-types-panel"><SpaceBetween size="m">
            {error && <Alert type="error">{error}</Alert>}
            {worst.length > 0 && filter !== 'mostly-unavailable' && !confirming &&
                <Alert type="warning" action={<Button onClick={() => setFilter('mostly-unavailable')}>Review them</Button>}>
                    {worst.length} offered {worst.length === 1 ? 'type was' : 'types were'} Unavailable on most days this week: {worst.map(r => r.entry).join(', ')}. Disabling hides a type from new desktops; desktops already on it keep working and can still start.
                </Alert>}
            {confirming && <Alert type="warning" header={`Disable ${confirming.entry}?`} action={<SpaceBetween size="xs" direction="horizontal">
                <Button variant="link" disabled={busy} onClick={() => setConfirming(null)}>Cancel</Button>
                <Button className="ui-btn--danger" loading={busy} onClick={() => disable(confirming)}>Disable {confirming.entry}</Button>
            </SpaceBetween>}>
                Users can't choose it for new desktops. {confirming.in_use > 0
                    ? `The ${confirming.in_use} ${confirming.in_use === 1 ? 'desktop' : 'desktops'} on it keep running and can still start.`
                    : 'No desktops use it.'} Upgrades will not turn it back on, and nothing is removed automatically.
            </Alert>}
            <div className="vd-types__toolbar">
                <Input type="search" value={query} placeholder="Find a type" ariaLabel="Find an instance type" className="vd-types__search"
                    onChange={({detail}) => setQuery(detail.value)}/>
                <div className="vd-types__chips" role="group" aria-label="Filter instance types">
                    {(Object.keys(FILTERS) as Filter[]).map(id => <button key={id} type="button" className="vd-chip" aria-pressed={filter === id}
                        onClick={() => setFilter(id)}>{FILTER_LABELS[id]} <span className="mono vd-chip__count">{count(id)}</span></button>)}
                </div>
            </div>
            {loading ? <StatusIndicator type="loading">Loading instance types</StatusIndicator>
                : !groups.length ? <Box color="text-body-secondary">{term ? `No type matches "${query.trim()}".` : 'No instance types in this view.'}</Box>
                : <ul className="vd-types" aria-label="Instance types by family">
                    {shownGroups.map(group => {
                        const expanded = isOpen(group)
                        const used = group.row ? group.row.in_use : group.sizes.reduce((sum, row) => sum + row.in_use, 0)
                        const sizesId = `vd-types-${group.family}`
                        return <li key={group.family} className="vd-types__group">
                            {familyRow(group, expanded, used)}
                            {expanded && group.sizes.length > 0 && <ul id={sizesId} className="vd-types__sizes">
                                {group.sizes.map(row => <li key={row.entry}>{size(row)}</li>)}
                            </ul>}
                        </li>
                    })}
                </ul>}
            {!loading && groups.length > PAGE && <div className="vd-types__more"><Button variant="inline-link" ariaExpanded={showAll} onClick={() => setShowAll(!showAll)}>
                {showAll ? `Show the first ${PAGE}` : `Show all ${groups.length}`}</Button></div>}
        </SpaceBetween></div>
    </Container>
}
