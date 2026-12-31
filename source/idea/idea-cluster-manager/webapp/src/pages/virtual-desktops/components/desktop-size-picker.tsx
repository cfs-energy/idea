// Shared desktop size picker used by both New desktop and Rename or resize.
// Renders guided suggestions (newest startable generation first), vCPU/memory/GPU filters,
// searchable All types grouped by family, unavailable-size swap hints, and non-silent explanations
// when sizes (ARM, GPU, blocked) are excluded.
import React, {memo, useId} from "react"
import {Button, FormField, Input, Mono, Select, SelectProps, Tiles} from "../../../ui"
import {AvailabilityBars, availabilityColor, availabilityLabel, AvailabilityLevel, AvailabilityReading, levelOf, likeForLike, readingOf} from "../../../components/availability/availability"
import {
    cpuMemFacts,
    cpuSizeLabel,
    DesktopConstraints,
    excludedSizeReasons,
    explainMissingType,
    familyOf,
    gpuLead,
    gpuNames,
    groupSizesByFamily,
    hasGpu,
    InstanceTypeRecord,
    newDesktopDiskNote,
    plainSizes,
    SizeFamily,
    sizeFacts,
    SizeNeed,
    sizesFor,
    WorkNeed,
} from "../desktop-sizes"

const MATCHES_SHOWN = 4
const availabilityText = (reading: AvailabilityReading): string => {
    if (reading.level === "limited") return "Limited capacity"
    if (reading.level === "unavailable") return "Unavailable right now"
    return availabilityLabel(reading)
}
const FAMILIES: { id: SizeFamily, text: string }[] = [
    {id: "gpu", text: "GPU"},
    {id: "compute", text: "Compute"},
    {id: "memory", text: "Memory"},
]

const warning = (level?: AvailabilityLevel): level is "limited" | "unavailable" =>
    level === "limited" || level === "unavailable"

const isWindows = (os: string): boolean => os.toLowerCase().includes("windows")

const blockEnter = (event: React.KeyboardEvent): void => {
    if (event.key === "Enter") event.preventDefault()
}

export interface DesktopSizePickerProps {
    mode: "launch" | "resize"
    offered: InstanceTypeRecord[]
    clusterSizes?: InstanceTypeRecord[]
    denied?: string[]
    constraints?: DesktopConstraints
    availableProjectNeeds?: WorkNeed[]
    zone?: string
    selectedType: string
    currentType?: string
    currentInfo?: InstanceTypeRecord
    wantGpu: boolean
    baseOs: string
    loading: boolean
    showAll: boolean
    family: SizeFamily | ""
    typeQuery: string
    minVcpus: string
    minGib: string
    gpuFilter: string
    allMatches: boolean
    customMode?: boolean
    hideHeading?: boolean
    errorText?: string
    scopeNote?: string
    emptyMessage?: string
    rateOf: (instanceType: string) => number | undefined
    formatMoney: (amount: number) => string
    onSelect: (instanceType: string) => void
    onSwap?: (instanceType: string) => void
    onToggleShowAll: () => void
    onFamilyChange: (family: SizeFamily | "") => void
    onTypeQueryChange: (query: string) => void
    onFilterChange: (patch: { minVcpus?: string, minGib?: string, gpu?: string }) => void
    onShowAllMatches: () => void
    onEnterCustomMode?: () => void
    onExitCustomMode?: () => void
    onOpenNeed?: (need: WorkNeed, query?: string) => void
}

/** Parses active vCPU/memory/GPU filter fields into a SizeNeed when any filter is set. */
export function parseSizeNeed(minVcpus: string, minGib: string, gpuFilter: string, offered: InstanceTypeRecord[]): SizeNeed | undefined {
    const v = Math.max(0, Number.parseInt(minVcpus, 10) || 0)
    const g = Math.max(0, Number.parseFloat(minGib) || 0)
    const card = gpuNames(offered).some(item => item.name === gpuFilter) ? gpuFilter : ""
    return v || g || card ? {vcpus: v, gib: g, gpu: card} : undefined
}

/** Renders the Machine size picker shared by New desktop and Rename or resize. */
export const DesktopSizePicker = memo(function DesktopSizePicker(props: DesktopSizePickerProps): React.ReactElement {
    const {
        mode,
        offered,
        clusterSizes = [],
        denied = [],
        constraints,
        availableProjectNeeds,
        zone,
        selectedType,
        currentType,
        currentInfo,
        wantGpu,
        baseOs,
        loading,
        showAll,
        family,
        typeQuery,
        minVcpus,
        minGib,
        gpuFilter,
        allMatches,
        customMode = false,
        hideHeading = false,
        errorText,
        scopeNote,
        emptyMessage,
        rateOf,
        formatMoney,
        onSelect,
        onSwap,
        onToggleShowAll,
        onFamilyChange,
        onTypeQueryChange,
        onFilterChange,
        onShowAllMatches,
        onEnterCustomMode,
        onExitCustomMode,
        onOpenNeed,
    } = props

    const allGroupName = useId()
    const byName = new Map<string, InstanceTypeRecord>()
    for (const item of offered) byName.set(item.InstanceType, item)
    if (currentInfo && !byName.has(currentInfo.InstanceType)) {
        byName.set(currentInfo.InstanceType, currentInfo)
    }

    const selected = selectedType ? byName.get(selectedType) : undefined
    const currentRecord = currentType ? byName.get(currentType) : undefined
    const swap = selected && levelOf(selected, zone) === "unavailable"
        ? likeForLike(selected, offered, zone)
        : undefined
    const priced = offered.some(t => rateOf(t.InstanceType) !== undefined)
    const gpus = gpuNames(offered)
    const need = parseSizeNeed(minVcpus, minGib, gpuFilter, offered)
    const matches = need ? sizesFor(offered, need, rateOf, zone) : []
    const few = allMatches || matches.findIndex(t => t.InstanceType === selectedType) >= MATCHES_SHOWN
        ? matches
        : matches.slice(0, MATCHES_SHOWN)
    const suggested = !need ? plainSizes(offered, rateOf, wantGpu, zone) : []

    const renderTile = (type: InstanceTypeRecord, opts: { detail?: boolean, label?: string } = {}) => {
        const {detail = false, label} = opts
        const rate = rateOf(type.InstanceType)
        const reading = readingOf(type, zone)
        const isCurrent = !!currentType && type.InstanceType === currentType
        const isGpu = hasGpu(type)
        const showReading = !!(reading && (warning(reading.level) || isGpu))
        const lead = detail
            ? <Mono>{type.InstanceType}</Mono>
            : (label || (isGpu ? gpuLead(type) : cpuMemFacts(type)))
        const showSpecs = !detail && (!!label || isGpu)
        return {
            value: type.InstanceType,
            label: <span className="vd-size__head">
                <span className={`vd-size__name${!detail && isGpu ? " vd-size__name--gpu" : ""}`}>
                    {lead}
                    {isCurrent && <span className="vd-size__current">Current</span>}
                </span>
                {rate !== undefined && <Mono className="vd-size__rate">{formatMoney(rate)}/h</Mono>}
            </span>,
            description: <span className="vd-size__line">
                {detail ? <span className="vd-size__facts">{sizeFacts(type)}</span>
                    : <>
                        {showSpecs && <span className="vd-size__facts">{cpuMemFacts(type)}</span>}
                        {showSpecs && <span className="vd-size__sep" aria-hidden="true">·</span>}
                        <Mono className="vd-size__type">{type.InstanceType}</Mono>
                    </>}
                {showReading && reading && <span className="vd-inline vd-size__level" style={{color: availabilityColor(reading.level)}}>
                    <AvailabilityBars reading={reading}/>{availabilityText(reading)}
                </span>}
            </span>,
        }
    }

    const guidedItems = need
        ? few.map(t => renderTile(t))
        : (() => {
            const items = [...suggested]
            const pinRecord = (record: InstanceTypeRecord | undefined): void => {
                if (!record) return
                if (items.some(s => s.type.InstanceType === record.InstanceType)) return
                const label = hasGpu(record) ? gpuLead(record) : cpuSizeLabel(record, items.map(i => i.type))
                items.unshift({
                    type: record,
                    label,
                    rate: rateOf(record.InstanceType),
                    level: levelOf(record, zone),
                })
            }
            if (mode === "resize") {
                pinRecord(currentRecord)
                if (selected && selected.InstanceType !== currentRecord?.InstanceType) {
                    pinRecord(selected)
                }
            } else {
                pinRecord(selected)
            }
            return items.map(s => renderTile(s.type, {label: s.label}))
        })()

    const gpuOptions: SelectProps.Option[] = [
        {value: "", label: "Any GPU"},
        ...gpus.map(g => ({value: g.name, label: g.label})),
    ]
    const presentFamilies = FAMILIES.filter(f => offered.some(t => familyOf(t) === f.id))
    const q = typeQuery.trim().toLowerCase()
    const allFiltered = offered.filter(t =>
        q ? `${t.InstanceType} ${sizeFacts(t)}`.toLowerCase().includes(q) : !family || familyOf(t) === family
    )
    const familyGroups = groupSizesByFamily(allFiltered, rateOf, zone)
    const missingExplanation = showAll && allFiltered.length === 0 && q.length > 0
        ? explainMissingType(typeQuery, clusterSizes, denied, constraints, mode, availableProjectNeeds)
        : undefined
    const gapReasons = mode === "resize" && constraints && !loading && !customMode
        ? excludedSizeReasons(constraints, clusterSizes, denied)
        : []
    const hasActionableGap = gapReasons.some(r => !!r.need)

    const headerAction = customMode && onExitCustomMode
        ? <Button variant="inline-link" onClick={onExitCustomMode}>Use stack sizes</Button>
        : !loading && offered.length > 1 ? <Button variant="inline-link" onClick={onToggleShowAll}>
            {showAll ? "Back to suggestions" : `All ${offered.length} types`}
        </Button> : null

    return <>
        {!hideHeading ? <div className="vd-step__head">
            <h3 tabIndex={-1} data-step-heading="true">
                {customMode ? "Custom machine" : showAll ? `All ${offered.length} types` : "Machine"}
            </h3>
            {headerAction}
        </div> : (headerAction || customMode || showAll) && <div className="vd-size-bar">
            <span className="vd-size-bar__label">
                {customMode ? "Custom EC2 type" : showAll ? `All ${offered.length} types` : "Suggested sizes"}
            </span>
            {headerAction}
        </div>}
        {scopeNote && !customMode && <div className="vd-launch__note">{scopeNote}</div>}
        {customMode ? <FormField label="EC2 instance type" description="Enter any valid EC2 instance type" errorText={errorText}>
            <Input value={selectedType} placeholder="e.g. m8i.4xlarge" onChange={({detail}) => onSelect(detail.value)}/>
        </FormField>
            : loading ? <div className="vd-machine-stage" role="status" aria-busy="true" aria-label="Loading desktop sizes">
                <div className="vd-skel-filters" aria-hidden="true">
                    <span className="vd-skel__field"/>
                    <span className="vd-skel__field"/>
                </div>
                <div className="vd-skel-list">
                    {[0, 1, 2, 3].map(i => <div key={i} className="vd-skel">
                        <span className="vd-skel__row">
                            <span className="vd-skel__bar vd-skel__bar--lg"/>
                            <span className="vd-skel__bar vd-skel__bar--rate"/>
                        </span>
                        <span className="vd-skel__bar vd-skel__bar--sm"/>
                    </div>)}
                </div>
            </div>
            : offered.length === 0 ? <div className="vd-size-empty">
                <div className="vd-launch__note">
                    {emptyMessage ?? (onEnterCustomMode
                        ? "No sizes are allowed for this stack. Choose another software stack, or enter an EC2 instance type."
                        : "No sizes are allowed for this stack. Choose another software stack, or ask your administrator.")}
                </div>
                {onEnterCustomMode && <div className="vd-step__actions">
                    <Button variant="normal" onClick={onEnterCustomMode}>Use any EC2 instance type</Button>
                </div>}
            </div>
            : showAll ? <div className="vd-launch__all">
                <div onKeyDown={blockEnter}>
                    <Input type="search" value={typeQuery} ariaLabel="Filter instance types"
                        placeholder="Filter by type, e.g. r8i or g6"
                        onChange={({detail}) => onTypeQueryChange(detail.value)}/>
                </div>
                {!q && presentFamilies.length > 1 && <div className="vd-filter-group" role="group" aria-label="Size family">
                    <button type="button" className="vd-chip-btn" aria-pressed={family === ""}
                        onClick={() => onFamilyChange("")}>All</button>
                    {presentFamilies.map(f => <button key={f.id} type="button" className="vd-chip-btn"
                        aria-pressed={family === f.id} onClick={() => onFamilyChange(f.id)}>{f.text}</button>)}
                </div>}
                {familyGroups.length === 0
                    ? <div className="vd-size-missing" role="status">
                        <p className="vd-size-missing__msg">
                            {missingExplanation ? missingExplanation.message : `No instance type matches "${typeQuery}".`}
                        </p>
                        <div className="vd-size-missing__actions">
                            {missingExplanation?.need && missingExplanation.actionLabel && onOpenNeed && (
                                <Button variant="normal" onClick={() => onOpenNeed(missingExplanation.need as WorkNeed, missingExplanation.query)}>
                                    {missingExplanation.actionLabel}
                                </Button>
                            )}
                            <Button variant="inline-link" onClick={() => onTypeQueryChange("")}>Clear</Button>
                        </div>
                        {mode === "resize" && missingExplanation?.need && (
                            <p className="vd-launch__note">{newDesktopDiskNote(baseOs)}</p>
                        )}
                    </div>
                    : <div className="vd-size-list">
                        <div role="radiogroup" aria-label="Instance type" className="vd-size-groups">
                            {familyGroups.map(group => <div key={group.family} className="vd-size-group">
                                <div className="vd-size-group__head"><Mono>{group.family}</Mono></div>
                                {group.sizes.map(t => {
                                    const tile = renderTile(t, {detail: true})
                                    const checked = t.InstanceType === selectedType
                                    return <label key={tile.value} className={`ui-tile${checked ? " ui-tile--checked" : ""}`}>
                                        <input type="radio" className="ui-radio__input" name={allGroupName}
                                            value={tile.value} checked={checked}
                                            onChange={() => onSelect(tile.value)}/>
                                        <span className="ui-check__label">
                                            {tile.label}
                                            {tile.description && <span className="ui-check__description">{tile.description}</span>}
                                        </span>
                                    </label>
                                })}
                            </div>)}
                        </div>
                    </div>}
                <div className="vd-launch__note">
                    <Mono>{offered.length}</Mono> {offered.length === 1 ? "type" : "types"} {mode === "resize" ? "available for this desktop" : "allowed for this stack"}
                    {mode === "launch" && isWindows(baseOs) ? " · ARM types are hidden on Windows" : ""}
                </div>
            </div>
            : <div className="vd-machine-stage">
                {offered.length > 1 && <div className="vd-launch__need" onKeyDown={blockEnter}>
                    <FormField label="Min vCPU">
                        <Input value={minVcpus} inputMode="numeric" autoComplete={false} placeholder="Any"
                            onChange={({detail}) => onFilterChange({minVcpus: detail.value})}/>
                    </FormField>
                    <FormField label="Min memory">
                        <Input value={minGib} inputMode="decimal" autoComplete={false} placeholder="Any" suffix="GiB"
                            onChange={({detail}) => onFilterChange({minGib: detail.value})}/>
                    </FormField>
                    {wantGpu && gpus.length > 1 && <FormField label="GPU">
                        <Select selectedOption={gpuOptions.find(o => o.value === (need?.gpu ?? "")) ?? gpuOptions[0]}
                            options={gpuOptions}
                            onChange={({detail}) => onFilterChange({gpu: detail.selectedOption.value ?? ""})}/>
                    </FormField>}
                </div>}
                {need && <div className="vd-launch__status" role="status">
                    <span>
                        {matches.length === 0
                            ? (mode === "resize" ? "No size for this desktop has all of that." : "No size for this stack has all of that.")
                            : <><Mono>{matches.length}</Mono> {matches.length === 1 ? "size matches" : "sizes match"}, newest first</>}
                    </span>
                    <Button variant="inline-link" onClick={() => onFilterChange({minVcpus: "", minGib: "", gpu: ""})}>Clear</Button>
                </div>}
                {guidedItems.length > 0 && <div className="vd-size-list">
                    <Tiles columns={1} value={selectedType || null} ariaLabel="Desktop size"
                        onChange={({detail}) => onSelect(detail.value)} items={guidedItems}/>
                </div>}
                {few.length < matches.length && <Button variant="inline-link" onClick={onShowAllMatches}>
                    {`Show ${matches.length - few.length} more`}
                </Button>}
                {!priced && <div className="vd-launch__note">Hourly prices aren't available on this cluster yet.</div>}
            </div>}
        {errorText && !customMode && <div className="ui-field__error" role="alert">{errorText}</div>}
        {selected && levelOf(selected, zone) === "unavailable" && <div className="vd-launch__warn" role="status">
            {selected.InstanceType} is unavailable right now and will probably not start.
            {swap && <> <Button variant="inline-link" onClick={() => {
                onFamilyChange("")
                ;(onSwap ?? onSelect)(swap.InstanceType)
            }}>Switch to {swap.InstanceType}</Button>, same CPU and memory or more, {readingOf(swap, zone)?.confirmed ? "available now" : "likely available"}.</>}
        </div>}
        {gapReasons.length > 0 && !missingExplanation && <div className="vd-size-gaps" aria-label="Other size options">
            <ul className="vd-size-gaps__list">
                {gapReasons.map(reason => <li key={reason.key} className="vd-size-gap">
                    <span className="vd-size-gap__text">{reason.text}</span>
                    {reason.need && reason.actionLabel && onOpenNeed && (
                        <Button variant="inline-link" onClick={() => onOpenNeed(reason.need as WorkNeed)}>
                            {reason.actionLabel}
                        </Button>
                    )}
                </li>)}
            </ul>
            {hasActionableGap && <div className="vd-launch__note">{newDesktopDiskNote(baseOs)}</div>}
        </div>}
    </>
})
