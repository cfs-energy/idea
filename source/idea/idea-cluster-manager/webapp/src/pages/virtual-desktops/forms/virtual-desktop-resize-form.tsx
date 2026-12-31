// Docked panel ("Rename or resize") for updating an existing stopped desktop's name and size.
// Shares DesktopSizePicker with New desktop: starts from the current size (marked Current),
// orders sizes newest startable generation first with live prices, explains why other kinds
// (ARM, GPU, blocked) are not shown, and hands off to New desktop carrying over project and system.
import React, {Component} from "react"
import {DESKTOP_NAME_PATTERN, DESKTOP_NAME_RULE, patternOrUnchanged} from "../../../common/form-patterns"
import {VirtualDesktopSession} from "../../../client/data-model"
import {AppContext} from "../../../common"
import {AvailabilityBars, availabilityColor, availabilityLabel, AvailabilityLevel, AvailabilityReading, levelOf, readingOf} from "../../../components/availability/availability"
import {Button, Form, FormField, Input, Mono} from "../../../ui"
import {DesktopCosts, formatMoney, rateKey} from "../desktop-costs"
import {
    asInstanceTypes,
    DesktopConstraints,
    desktopScopeNote,
    excludedSizeReasons,
    GpuMaker,
    gpuManufacturerOf,
    hasGpu,
    InstanceTypeRecord,
    newDesktopDiskNote,
    offeredSizes,
    SizeFamily,
    sizeFacts,
    sizesFor,
    WorkNeed,
} from "../desktop-sizes"
import {DesktopSizePicker, parseSizeNeed} from "../components/desktop-size-picker"
import {LaunchPreset} from "./virtual-desktop-create-session-form"

const WORKDAY_HOURS = 8
const RATES_PER_CALL = 200
const availabilityText = (reading: AvailabilityReading): string => availabilityLabel(reading)
const warning = (level?: AvailabilityLevel): level is "limited" | "unavailable" =>
    level === "limited" || level === "unavailable"

export interface VirtualDesktopResizeFormProps {
    session: VirtualDesktopSession
    listing: unknown[]
    current?: unknown
    denied?: string[]
    deniedInstanceTypes?: string[]
    costs?: DesktopCosts
    onSubmit: (name: string, instanceType: string) => Promise<boolean>
    onDismiss: () => void
    onOpenNewDesktop: (preset: LaunchPreset) => void
}

interface VirtualDesktopResizeFormState {
    sessionName: string
    instanceType: string
    nameError: string
    sizeError: string
    error: string
    submitting: boolean
    clusterSizes: InstanceTypeRecord[]
    clusterDenied: string[]
    rates: Map<string, number | undefined>
    showAll: boolean
    family: SizeFamily | ""
    typeQuery: string
    minVcpus: string
    minGib: string
    gpuFilter: string
    allMatches: boolean
}

/** Resolves a session's GPU maker from its current instance type metadata or software stack. */
function resolveSessionGpu(session: VirtualDesktopSession, currentInfo: InstanceTypeRecord | undefined): GpuMaker {
    if (currentInfo) return gpuManufacturerOf(currentInfo)
    const stackGpu = session.software_stack?.gpu
    if (stackGpu === "AMD") return "AMD"
    if (stackGpu === "NVIDIA") return "NVIDIA"
    return "NO_GPU"
}

/** Resolves a session's processor architecture from its software stack or current instance metadata. */
function resolveSessionArch(session: VirtualDesktopSession, currentInfo: InstanceTypeRecord | undefined): "x86_64" | "arm64" {
    if (session.software_stack?.architecture === "arm64") return "arm64"
    if (session.software_stack?.architecture === "x86_64") return "x86_64"
    const archs = currentInfo?.ProcessorInfo?.SupportedArchitectures ?? []
    return archs.includes("arm64") && !archs.includes("x86_64") ? "arm64" : "x86_64"
}

/** Docked Rename or resize panel for an existing virtual desktop. */
class VirtualDesktopResizeForm extends Component<VirtualDesktopResizeFormProps, VirtualDesktopResizeFormState> {
    mounted = false

    constructor(props: VirtualDesktopResizeFormProps) {
        super(props)
        this.state = {
            sessionName: props.session.name ?? "",
            instanceType: props.session.server?.instance_type ?? "",
            nameError: "",
            sizeError: "",
            error: "",
            submitting: false,
            clusterSizes: [],
            clusterDenied: [],
            rates: new Map(),
            showAll: false,
            family: "",
            typeQuery: "",
            minVcpus: "",
            minGib: "",
            gpuFilter: "",
            allMatches: false,
        }
    }

    componentDidMount(): void {
        this.mounted = true
        this.loadRates()
        this.loadClusterSizes()
    }

    componentWillUnmount(): void {
        this.mounted = false
    }

    setError(_errorCode: string | undefined, message: string): void {
        if (this.mounted) this.setState({error: message})
    }

    baseOs(): string {
        return this.props.session.base_os ?? this.props.session.software_stack?.base_os ?? ""
    }

    currentInfo(): InstanceTypeRecord | undefined {
        const currentList = this.props.current ? asInstanceTypes([this.props.current]) : []
        if (currentList.length > 0) return currentList[0]
        const currentName = this.props.session.server?.instance_type
        if (!currentName) return undefined
        return asInstanceTypes(this.props.listing).find(t => t.InstanceType === currentName)
    }

    mergedDenied(): string[] {
        return [...new Set([
            ...(this.props.deniedInstanceTypes ?? []),
            ...(this.props.denied ?? []),
            ...this.state.clusterDenied,
        ])]
    }

    offered(): InstanceTypeRecord[] {
        return offeredSizes(this.props.listing, this.baseOs(), this.mergedDenied())
    }

    desktopZone(offered: InstanceTypeRecord[], current: InstanceTypeRecord | undefined): string | undefined {
        return current?.IdeaAvailability?.desktop_zone ?? offered[0]?.IdeaAvailability?.desktop_zone
    }

    constraints(current: InstanceTypeRecord | undefined): DesktopConstraints {
        const minRamGb = this.props.session.software_stack?.min_ram?.value
        return {
            architecture: resolveSessionArch(this.props.session, current),
            gpu: resolveSessionGpu(this.props.session, current),
            baseOs: this.baseOs(),
            hibernationEnabled: Boolean(this.props.session.hibernation_enabled),
            minRamMiB: typeof minRamGb === "number" && minRamGb > 0 ? minRamGb * 1024 : undefined,
            stackAllowedTypes: this.props.session.software_stack?.allowed_instance_types,
        }
    }

    /** Loads hourly rates for all offered sizes plus the current size; failures leave sizes usable without prices. */
    loadRates(): void {
        const baseOs = this.baseOs()
        if (!baseOs) return
        const names = new Set(asInstanceTypes(this.props.listing).map(t => t.InstanceType))
        const currentName = this.props.session.server?.instance_type
        if (currentName) names.add(currentName)
        const allTypes = [...names]
        if (allTypes.length === 0) return

        const readAll = async (): Promise<Map<string, number | undefined>> => {
            const known = new Map<string, number | undefined>()
            const myCosts = AppContext.get().client().myCosts()
            for (let i = 0; i < allTypes.length; i += RATES_PER_CALL) {
                const batch = allTypes.slice(i, i + RATES_PER_CALL)
                try {
                    const result = await myCosts.getInstanceTypeRates({instance_types: batch, base_os: baseOs})
                    const rates = result.rates ?? {}
                    for (const type of batch) {
                        const value = rates[type]
                        known.set(type, typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined)
                    }
                } catch {
                    // Sizes stay usable without live prices; recorded rates from props.costs still apply.
                }
            }
            return known
        }

        readAll().then(rates => {
            if (this.mounted) this.setState({rates})
        }).catch(() => undefined)
    }

    /** Loads all cluster-allowed sizes so search and reason lines can explain excluded ARM/GPU/other types. */
    loadClusterSizes(): void {
        AppContext.get().client().virtualDesktopUtils().listAllowedInstanceTypes({})
            .then(result => {
                if (!this.mounted) return
                this.setState({
                    clusterSizes: asInstanceTypes(result.listing),
                    clusterDenied: result.denied ?? [],
                })
            })
            .catch(() => undefined)
    }

    rateOf = (instanceType: string): number | undefined => {
        const os = this.baseOs()
        return this.state.rates.get(instanceType)
            ?? (os ? this.props.costs?.rates.get(rateKey(instanceType, os)) : undefined)
    }

    formatMoney = (amount: number): string => {
        return formatMoney(amount, this.props.costs?.currency ?? "USD")
    }

    validateName(name: string): string {
        const trimmed = name.trim()
        if (!trimmed) return "Desktop name is required."
        const pattern = patternOrUnchanged(DESKTOP_NAME_PATTERN, this.props.session.name)
        if (!new RegExp(pattern).test(trimmed)) return DESKTOP_NAME_RULE
        return ""
    }

    handleFilterChange = (patch: { minVcpus?: string, minGib?: string, gpu?: string }): void => {
        this.setState(state => {
            const minVcpus = patch.minVcpus ?? state.minVcpus
            const minGib = patch.minGib ?? state.minGib
            const gpuFilter = patch.gpu ?? state.gpuFilter
            const offered = this.offered()
            const current = this.currentInfo()
            const zone = this.desktopZone(offered, current)
            const need = parseSizeNeed(minVcpus, minGib, gpuFilter, offered)
            let instanceType = state.instanceType
            if (need) {
                const matches = sizesFor(offered, need, this.rateOf, zone)
                const best = matches.find(t => levelOf(t, zone) !== "unavailable")
                instanceType = best?.InstanceType ?? state.instanceType
            } else {
                instanceType = this.props.session.server?.instance_type ?? ""
            }
            return {
                ...state,
                minVcpus,
                minGib,
                gpuFilter,
                allMatches: false,
                instanceType,
                sizeError: "",
            }
        })
    }

    handleOpenNeed = (need: WorkNeed, query?: string): void => {
        this.props.onOpenNewDesktop({
            projectId: this.props.session.project?.project_id,
            workNeed: need,
            sourceStack: this.props.session.software_stack,
            typeQuery: query,
        })
    }

    handleSubmit = (event?: React.FormEvent): void => {
        event?.preventDefault()
        if (this.state.submitting) return
        const nameError = this.validateName(this.state.sessionName)
        const sizeError = this.state.instanceType.trim() ? "" : "Choose a desktop size."
        this.setState({nameError, sizeError, error: ""})
        if (nameError || sizeError) return

        this.setState({submitting: true})
        Promise.resolve()
            .then(() => this.props.onSubmit(this.state.sessionName.trim(), this.state.instanceType.trim()))
            .catch((error: { message?: string }) => {
                if (this.mounted) this.setState({error: error?.message ?? "Could not update virtual desktop."})
                return false
            })
            .finally(() => {
                if (this.mounted) this.setState({submitting: false})
            })
    }

    renderFooter(offered: InstanceTypeRecord[], current: InstanceTypeRecord | undefined, zone: string | undefined): React.ReactElement {
        const {instanceType, submitting} = this.state
        const byName = new Map<string, InstanceTypeRecord>(offered.map(t => [t.InstanceType, t]))
        if (current) byName.set(current.InstanceType, current)
        const selected = instanceType ? byName.get(instanceType) : undefined
        const reading = selected ? readingOf(selected, zone) : undefined
        const showReading = !!(reading && (warning(reading.level) || hasGpu(selected)))
        const rate = instanceType ? this.rateOf(instanceType) : undefined
        const currentName = this.props.session.server?.instance_type ?? ""
        const changedSize = Boolean(instanceType && currentName && instanceType !== currentName)

        return <div className="vd-launch__foot">
            {instanceType && <div className="vd-launch__receipt">
                <div className="vd-launch__machine">
                    <Mono className="vd-launch__machine-type">
                        {changedSize ? `${currentName} -> ${instanceType}` : instanceType}
                    </Mono>
                    {selected && <span className="vd-quiet vd-launch__machine-specs">{sizeFacts(selected, false)}</span>}
                    {showReading && reading && <span className="vd-inline vd-size__level" style={{color: availabilityColor(reading.level)}}>
                        <AvailabilityBars reading={reading}/>{availabilityText(reading)}
                    </span>}
                </div>
                {rate !== undefined && <div className="vd-launch__cost">
                    <span className="vd-launch__total-line">
                        <Mono className="vd-launch__total">{this.formatMoney(rate * WORKDAY_HOURS)}</Mono>
                        <span className="vd-launch__cost-unit">{WORKDAY_HOURS}-hour day</span>
                    </span>
                    <span className="vd-launch__cost-sub"><Mono>{this.formatMoney(rate)}/h</Mono></span>
                </div>}
            </div>}
            <Button variant="primary" formAction="submit" fullWidth disabled={submitting} loading={submitting}
                loadingText="Saving changes.">Save changes</Button>
        </div>
    }

    render(): React.ReactElement {
        const {session} = this.props
        const {
            sessionName,
            instanceType,
            nameError,
            sizeError,
            error,
            submitting,
            clusterSizes,
            showAll,
            family,
            typeQuery,
            minVcpus,
            minGib,
            gpuFilter,
            allMatches,
        } = this.state
        const offered = this.offered()
        const current = this.currentInfo()
        const zone = this.desktopZone(offered, current)
        const constraints = this.constraints(current)
        const denied = this.mergedDenied()
        const currentName = session.server?.instance_type ?? ""
        const hibernationLocked = Boolean(session.hibernation_enabled)
        const hibernationReasons = hibernationLocked ? excludedSizeReasons(constraints, clusterSizes, denied) : []
        const title = session.name ? `Rename or resize ${session.name}` : "Rename or resize"

        return <>
            <div className="vd-launch__scrim" aria-hidden="true" onClick={() => !submitting && this.props.onDismiss()}/>
            <aside className="vd-launch" aria-label={title}
                onKeyDown={event => { if (event.key === "Escape" && !submitting) this.props.onDismiss() }}>
                <form onSubmit={this.handleSubmit} noValidate>
                    <Form errorText={error || undefined}
                        header={<div className="vd-launch__head">
                            <h2>{title}</h2>
                            <Button variant="icon" iconName="close" ariaLabel="Close rename or resize"
                                onClick={() => this.props.onDismiss()}/>
                        </div>}
                        actions={this.renderFooter(offered, current, zone)}>
                        <div className="vd-launch__body">
                            <FormField label="Desktop name" description={DESKTOP_NAME_RULE} errorText={nameError || undefined}>
                                <Input value={sessionName} onChange={({detail}) => this.setState({sessionName: detail.value, nameError: ""})}/>
                            </FormField>
                            {hibernationLocked ? <section className="vd-step" aria-label="Machine">
                                <div className="vd-step__head"><h3>Machine</h3></div>
                                <div className="vd-launch__note">
                                    Current size: <Mono>{currentName || "Unknown"}</Mono>. A desktop that hibernates cannot change size.
                                </div>
                                {hibernationReasons.length > 0 && <div className="vd-size-gaps" aria-label="Other size options">
                                    <ul className="vd-size-gaps__list">
                                        {hibernationReasons.map(reason => <li key={reason.key} className="vd-size-gap">
                                            <span className="vd-size-gap__text">{reason.text}</span>
                                            {reason.need && reason.actionLabel && (
                                                <Button variant="inline-link" onClick={() => this.handleOpenNeed(reason.need as WorkNeed)}>
                                                    {reason.actionLabel}
                                                </Button>
                                            )}
                                        </li>)}
                                    </ul>
                                    <div className="vd-launch__note">{newDesktopDiskNote(this.baseOs())}</div>
                                </div>}
                            </section>
                                : <section className="vd-step" aria-label="Machine">
                                    <DesktopSizePicker
                                        mode="resize"
                                        offered={offered}
                                        clusterSizes={clusterSizes}
                                        denied={denied}
                                        constraints={constraints}
                                        zone={zone}
                                        selectedType={instanceType}
                                        currentType={currentName}
                                        currentInfo={current}
                                        wantGpu={constraints.gpu !== "NO_GPU"}
                                        baseOs={this.baseOs()}
                                        loading={false}
                                        showAll={showAll}
                                        family={family}
                                        typeQuery={typeQuery}
                                        minVcpus={minVcpus}
                                        minGib={minGib}
                                        gpuFilter={gpuFilter}
                                        allMatches={allMatches}
                                        errorText={sizeError || undefined}
                                        scopeNote={desktopScopeNote(constraints)}
                                        emptyMessage="No other sizes are available for this desktop."
                                        rateOf={this.rateOf}
                                        formatMoney={this.formatMoney}
                                        onSelect={nextType => this.setState({instanceType: nextType, sizeError: ""})}
                                        onToggleShowAll={() => this.setState(s => ({showAll: !s.showAll, typeQuery: "", family: ""}))}
                                        onFamilyChange={nextFamily => this.setState({family: nextFamily})}
                                        onTypeQueryChange={nextQuery => this.setState({typeQuery: nextQuery})}
                                        onFilterChange={this.handleFilterChange}
                                        onShowAllMatches={() => this.setState({allMatches: true})}
                                        onOpenNeed={this.handleOpenNeed}
                                    />
                                </section>}
                        </div>
                    </Form>
                </form>
            </aside>
        </>
    }
}

export default VirtualDesktopResizeForm
