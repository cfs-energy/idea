/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
 * with the License. A copy of the License is located at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
 * OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

// Docked launch panel ("New desktop"): one complete vertical outline that fills in
// (User in admin view, Project, Work, Software, Machine, Name and storage).
// One step is open at a time in its own place; finished rows reopen on click, single-option
// steps settle themselves as non-interactive rows, and nothing is preselected in Work or Machine.
import React, {Component, createRef} from 'react'
import {DESKTOP_NAME_PATTERN, DESKTOP_NAME_RULE} from '../../../common/form-patterns'
import {LaunchZoneProgress, Project, SocaMemory, SocaUserInputChoice, User, VirtualDesktopArchitecture, VirtualDesktopBaseOS, VirtualDesktopGPU, VirtualDesktopSessionType, VirtualDesktopSoftwareStack} from '../../../client/data-model'
import Utils from '../../../common/utils'
import {AppContext} from '../../../common'
import {Constants} from '../../../common/constants'
import {listAllUsersInGroups} from '../../../common/paging'
import {AvailabilityBars, availabilityColor, availabilityLabel, AvailabilityLevel, AvailabilityReading, levelOf, likeForLike, readingOf} from '../../../components/availability/availability'
import {Button, Form, FormField, Icon, Input, InputProps, Mono, Select, Toggle} from '../../../ui'
import {DesktopCosts, formatMoney, rateKey} from '../desktop-costs'
import {
    asInstanceTypes, availableNeeds, compareNeedPrices, cpuMemFacts, DesktopConstraints,
    findMatchingStack, gpuLead, gpuNames, hasGpu, hasStackGpu, InstanceTypeRecord, isDenied, NeedComparison,
    offeredSizes, SizeFamily, sizeFacts, SizeNeed, sizesFor,
    SoftwareChoice, softwareChoicesForNeed, stackNeed, stripTrailingArch, WorkNeed
} from '../desktop-sizes'
import {DesktopSizePicker} from '../components/desktop-size-picker'

export {isDenied, offeredSizes}

export interface LaunchPreset {
    projectId?: string
    workNeed?: WorkNeed
    sourceStack?: VirtualDesktopSoftwareStack
    typeQuery?: string
}

export interface VirtualDesktopCreateSessionFormProps {
    projects?: Project[]
    takenNames?: string[]
    maxRootVolumeMemory: number
    isAdminView?: boolean
    projectsLoadFailed?: boolean
    deniedInstanceTypes?: string[]
    costs?: DesktopCosts
    onSubmit: (session_name: string, username: string, project_id: string, base_os: VirtualDesktopBaseOS, software_stack_id: string, session_type: VirtualDesktopSessionType, instance_type: string, storage_size: number, hibernation_enabled: boolean, vpc_subnet_id: string, admin_custom_instance_type?: boolean, launch_id?: string) => Promise<boolean>
    onDismiss: () => void
}

type OutlineStep = 'user' | 'project' | 'needs' | 'software' | 'machine' | 'details'
type MarkerState = 'waiting' | 'open' | 'done' | 'error'

const STEP_COPY: Record<OutlineStep, {title: string, prompt: string, region: string}> = {
    user: {title: 'User', prompt: 'Who is this desktop for?', region: 'User'},
    project: {title: 'Project', prompt: 'Which project pays for it?', region: 'Project'},
    needs: {title: 'Work', prompt: 'What does your work need?', region: 'What does your work need?'},
    software: {title: 'Software', prompt: 'Which system?', region: 'Software'},
    machine: {title: 'Machine', prompt: 'How big?', region: 'Machine'},
    details: {title: 'Name and storage', prompt: 'Name and storage', region: 'Name and storage'},
}

const NEED_COPY: Record<WorkNeed, {title: string, help: string}> = {
    arm: {title: 'Can run on ARM', help: 'Open-source tools, Python, browsers, code you build yourself (AWS Graviton).'},
    x64: {title: 'Needs x64', help: 'Windows, and engineering software built for Intel or AMD.'},
    gpu: {title: 'Needs a GPU', help: '3D, visualization, machine learning.'},
}

const HIBERNATION_OS = ['windows2019', 'windows2022', 'windows2025', 'amazonlinux2023', 'rhel8', 'rhel9', 'rocky8', 'rocky9', 'ubuntu2204']
const G4AD_OS = ['windows2019', 'windows2022', 'rocky8', 'rocky9']
const WORKDAY_HOURS = 8, MAX_NAME = 64, RATES_PER_CALL = 200, CLOSE_TRANSITION_FALLBACK_MS = 220, LAUNCH_POLL_MS = 1000
const SETTLED_ZONE_STATUSES = new Set(['no-capacity', 'not-offered', 'started', 'failed'])
const REFUSED_ZONE_STATUSES = new Set(['no-capacity', 'not-offered'])
const isWindows = (baseOs: string) => baseOs.startsWith('windows')
const availabilityText = (reading: AvailabilityReading): string => availabilityLabel(reading)
const warning = (level?: AvailabilityLevel): level is 'limited' | 'unavailable' => level === 'limited' || level === 'unavailable'
const blockEnter = (event: React.KeyboardEvent) => { if (event.key === 'Enter' && (event.target as HTMLElement).tagName === 'INPUT') event.preventDefault() }

export function formatZoneName(zone: string | undefined, index: number): {label: string, id?: string, spoken: string} {
    const raw = (zone ?? '').trim()
    if (!raw) {
        const label = `Zone ${index + 1}`
        return {label, spoken: label}
    }
    const match = /\d([a-z])$/i.exec(raw)
    const label = match ? `Zone ${match[1].toUpperCase()}` : `Zone ${index + 1}`
    return {label, id: raw, spoken: `${label} (${raw})`}
}

function zoneStatusText(status: string | undefined): string {
    switch (status) {
        case 'waiting': return 'Waiting'
        case 'trying': return 'Asking…'
        case 'no-capacity': return 'No capacity'
        case 'not-offered': return 'Not offered'
        case 'started': return 'Started'
        case 'failed': return 'Failed'
        default: return 'Waiting'
    }
}

function isAllZonesRefused(zones: LaunchZoneProgress[]): boolean {
    return zones.length > 0 && zones.every(z => REFUSED_ZONE_STATUSES.has(z.status ?? ''))
}

function isAllZonesSettled(zones: LaunchZoneProgress[]): boolean {
    return zones.length > 0 && zones.every(z => SETTLED_ZONE_STATUSES.has(z.status ?? ''))
}

function newLaunchId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID()
    }
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function ZoneStatusMark({status}: {status?: string}) {
    if (status === 'trying') {
        return <span className="vd-zone__mark vd-zone__mark--trying" aria-hidden="true">
            <span className="vd-zone__spin"><Icon name="spinner" size={14}/></span>
            <span className="vd-zone__static"><Icon name="status-in-progress" size={14}/></span>
        </span>
    }
    if (status === 'started') {
        return <span className="vd-zone__mark vd-zone__mark--ok" aria-hidden="true"><Icon name="status-positive" size={14}/></span>
    }
    if (status === 'no-capacity' || status === 'failed') {
        return <span className="vd-zone__mark vd-zone__mark--no" aria-hidden="true"><Icon name="status-negative" size={14}/></span>
    }
    if (status === 'not-offered') {
        return <span className="vd-zone__mark vd-zone__mark--muted" aria-hidden="true"><Icon name="status-stopped" size={14}/></span>
    }
    return <span className="vd-zone__mark vd-zone__mark--waiting" aria-hidden="true">
        <svg viewBox="0 0 14 14" width="14" height="14" fill="none" focusable="false">
            <circle cx="7" cy="7" r="5.25" stroke="currentColor" strokeWidth="1.4"/>
        </svg>
    </span>
}

interface Values {
    session_name: string; user_name: string; project_id: string; base_os: string; software_stack: string
    instance_type: string; root_storage_size: string; hibernate_instance: boolean; advanced_options: boolean
    allow_custom_instance_type: boolean; dcv_session_type: VirtualDesktopSessionType; vpc_subnet_id: string
}

export interface VirtualDesktopCreateSessionFormState {
    open: boolean; submitting: boolean; error: string; values: Values; nameEdited: boolean; storageEdited: boolean; errors: {[k: string]: string}
    users: User[]; userDraft: string; userProjects?: Project[]; userProjectsLoading: boolean; budgetProject?: Project; budgetLoading: boolean
    stacks: VirtualDesktopSoftwareStack[]; stacksLoaded: boolean; workNeed: WorkNeed | ''; needComparison: NeedComparison; needComparisonLoaded: boolean
    keepFiltersOnNextStack: boolean; sizes: InstanceTypeRecord[]; sizesLoading: boolean; apiDenied: string[]
    family: SizeFamily | ''; rates: Map<string, number | undefined>; openStep: OutlineStep | null; closingStep: OutlineStep | null
    projectQuery: string; osFilter: 'all' | 'linux' | 'windows'; stackQuery: string
    minVcpus: string; minGib: string; gpu: string; allMatches: boolean; showAll: boolean; typeQuery: string
    announcement: string; launchZones: LaunchZoneProgress[]; launchRefused: boolean; launchType: string
}

function allowsMotion(): boolean {
    return typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: no-preference)').matches
}

function StepMarker({state}: {state: MarkerState}) {
    return <span className="vd-outline__marker" aria-hidden="true">
        <svg viewBox="0 0 22 22" width="22" height="22" fill="none" focusable="false">
            {state === 'done' ? <>
                <circle cx="11" cy="11" r="10" fill="var(--ok)"/>
                <path d="M6.5 11.2L9.6 14.3L15.6 8.1" stroke="var(--on-accent)" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"/>
            </> : state === 'open' ? <>
                <circle cx="11" cy="11" r="9" fill="var(--surface)" stroke="var(--text)" strokeWidth="1.75"/>
                <circle cx="11" cy="11" r="3.25" fill="var(--text)"/>
            </> : state === 'error' ? <>
                <circle cx="11" cy="11" r="9" fill="var(--surface)" stroke="var(--danger-line)" strokeWidth="1.75"/>
                <path d="M11 7v4.5M11 14.4v.1" stroke="var(--danger)" strokeWidth="1.9" strokeLinecap="round"/>
            </> : <circle cx="11" cy="11" r="8.5" fill="var(--surface)" stroke="var(--line-strong)" strokeWidth="1.5"/>}
        </svg>
    </span>
}

function StepChevron({expanded}: {expanded: boolean}) {
    return <svg className={`vd-outline__chev${expanded ? ' vd-outline__chev--open' : ''}`}
        viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M4 6l4 4 4-4"/>
    </svg>
}

class VirtualDesktopCreateSessionForm extends Component<VirtualDesktopCreateSessionFormProps, VirtualDesktopCreateSessionFormState> {
    instanceTypesInfo: {[k: string]: InstanceTypeRecord} = {}
    knownClusterSizes = new Map<string, InstanceTypeRecord>()
    pendingPreset?: LaunchPreset
    pendingTypeQuery?: string
    pendingFieldFocus?: 'session_name' | 'root_storage_size'
    userRequest = 0
    stackRequest = 0
    sizeRequest = 0
    listings = new Map<string, Promise<InstanceTypeRecord[]>>()
    prices: {[family: string]: Promise<Map<string, number | undefined>>} = {}
    mounted = false
    loadedUser?: string
    closeTimer?: ReturnType<typeof setTimeout>
    scrollRaf?: number
    activeLaunchId?: string
    pollTimer?: ReturnType<typeof setTimeout>
    pollPromise?: Promise<void>
    latestLaunchZones: LaunchZoneProgress[] = []
    lastSubmitError = ''
    announcedZones = new Map<number, string>()
    bodyRef = createRef<HTMLDivElement>()
    nameInputRef = createRef<InputProps.Ref>()
    storageInputRef = createRef<InputProps.Ref>()
    stepRefs: Partial<Record<OutlineStep, HTMLLIElement | null>> = {}
    headRefs: Partial<Record<OutlineStep, HTMLElement | null>> = {}

    constructor(props: VirtualDesktopCreateSessionFormProps) {
        super(props)
        this.state = {
            open: false, submitting: false, error: '', values: this.initialValues(), nameEdited: false, storageEdited: false, errors: {},
            users: [], userDraft: '', userProjectsLoading: false, budgetLoading: false, stacks: [], stacksLoaded: false, workNeed: '', needComparison: {prices: {}}, needComparisonLoaded: false,
            keepFiltersOnNextStack: false, sizes: [], sizesLoading: false, apiDenied: [],
            family: '', rates: new Map(), openStep: props.isAdminView ? 'user' : 'project', closingStep: null, projectQuery: '', osFilter: 'all',
            stackQuery: '', minVcpus: '', minGib: '', gpu: '', allMatches: false, showAll: false, typeQuery: '',
            announcement: '', launchZones: [], launchRefused: false, launchType: ''
        }
    }

    initialValues(): Values {
        return {
            session_name: '', user_name: '', project_id: '', base_os: '', software_stack: '', instance_type: '',
            root_storage_size: '10', hibernate_instance: false, advanced_options: false, allow_custom_instance_type: false,
            dcv_session_type: 'VIRTUAL', vpc_subnet_id: ''
        }
    }

    clients() { return AppContext.get().client() }

    componentDidMount() {
        this.mounted = true
        if (!this.props.isAdminView) return
        const groups: string[] = [Utils.getUserGroupName(Utils.getModuleId(Constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER)), Utils.getAdministratorGroup(Utils.getModuleId(Constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER))]
        listAllUsersInGroups(request => this.clients().auth().listUsersInGroup(request), groups)
            .then(users => this.mounted && this.setState({users}))
            .catch(() => { if (this.mounted) this.setState({error: 'The list of users could not be loaded. Close this form and try again.'}) })
    }

    stopPolling() {
        if (this.pollTimer !== undefined) {
            clearTimeout(this.pollTimer)
            this.pollTimer = undefined
        }
        this.activeLaunchId = undefined
    }

    componentWillUnmount() {
        this.mounted = false
        this.stopPolling()
        if (this.closeTimer !== undefined) clearTimeout(this.closeTimer)
        if (this.scrollRaf !== undefined) cancelAnimationFrame(this.scrollRaf)
    }

    componentDidUpdate(_prevProps: VirtualDesktopCreateSessionFormProps, prevState: VirtualDesktopCreateSessionFormState) {
        if (!this.state.open) return
        const justOpened = !prevState.open, stepChanged = prevState.openStep !== this.state.openStep

        // Keep closing body mounted only during the CSS collapse transition when motion is enabled.
        if (!justOpened && stepChanged && prevState.openStep && allowsMotion()) {
            if (this.closeTimer !== undefined) clearTimeout(this.closeTimer)
            this.setState({closingStep: prevState.openStep})
            this.closeTimer = setTimeout(() => {
                this.closeTimer = undefined
                if (this.mounted) this.setState({closingStep: null}, () => {
                    if (this.state.openStep) this.keepStepInView(this.state.openStep)
                })
            }, CLOSE_TRANSITION_FALLBACK_MS)
        }

        if (this.pendingFieldFocus && this.state.openStep === 'details') {
            const target = this.pendingFieldFocus === 'session_name' ? this.nameInputRef.current : this.storageInputRef.current
            this.pendingFieldFocus = undefined
            target?.focus()
            this.keepStepInView('details')
            return
        }

        if ((justOpened || stepChanged) && this.state.openStep) {
            const nextStep = this.state.openStep, item = this.stepRefs[nextStep]
            if (!item || !item.contains(document.activeElement)) this.headRefs[nextStep]?.focus({preventScroll: true})
            this.keepStepInView(nextStep)
        }
    }

    /** Settles the panel scroller on a whole outline row so no earlier step is cut under the header. */
    keepStepInView(step: OutlineStep) {
        if (typeof requestAnimationFrame !== 'function') return
        if (this.scrollRaf !== undefined) cancelAnimationFrame(this.scrollRaf)
        this.scrollRaf = requestAnimationFrame(() => {
            this.scrollRaf = undefined
            const body = this.bodyRef.current, item = this.stepRefs[step]
            if (!body || !item) return
            const bodyRect = body.getBoundingClientRect()
            if (bodyRect.height <= 0) return

            body.style.paddingBottom = ''
            const style = typeof getComputedStyle === 'function' ? getComputedStyle(body) : null
            const basePadBottom = style ? (parseFloat(style.paddingBottom) || 24) : 24
            const baseMaxScroll = Math.max(0, body.scrollHeight - body.clientHeight)
            if (baseMaxScroll <= 1) { body.scrollTop = 0; return }

            const margin = 12, current = body.scrollTop
            const topInBody = (el: HTMLElement) => el.getBoundingClientRect().top - bodyRect.top + current
            const itemRect = item.getBoundingClientRect()
            const itemTop = itemRect.top - bodyRect.top + current
            const itemBottom = itemRect.bottom - bodyRect.top + current

            const steps = this.steps()
            const snaps = steps.map((s, i) => {
                const el = this.stepRefs[s]
                if (!el) return null
                return i === 0 ? 0 : Math.max(0, Math.ceil(topInBody(el)))
            }).filter((v): v is number => v !== null)
            const stepSnap = snaps[steps.indexOf(step)] ?? Math.max(0, Math.ceil(itemTop))

            let target: number
            if (itemBottom <= body.clientHeight - margin) {
                target = 0
            } else if (itemTop < current + margin) {
                target = stepSnap
            } else if (itemBottom > current + body.clientHeight - margin) {
                const minScroll = Math.ceil(itemBottom - (body.clientHeight - margin))
                target = snaps.find(s => s >= minScroll && s <= stepSnap) ?? stepSnap
            } else {
                if (snaps.some(s => Math.abs(s - current) <= 1)) return
                const minScroll = Math.ceil(itemBottom - (body.clientHeight - margin))
                target = snaps.find(s => s >= minScroll && s <= stepSnap) ?? stepSnap
            }

            if (target > baseMaxScroll) {
                body.style.paddingBottom = `${basePadBottom + Math.ceil(target - baseMaxScroll)}px`
            }
            body.scrollTop = target
        })
    }

    steps(): OutlineStep[] {
        return this.props.isAdminView
            ? ['user', 'project', 'needs', 'software', 'machine', 'details']
            : ['project', 'needs', 'software', 'machine', 'details']
    }

    firstMissingStep(state = this.state): OutlineStep | null {
        if (this.props.isAdminView && !this.loadedUser) return 'user'
        if (!state.values.project_id) return 'project'
        if (!state.stacksLoaded) return 'needs'
        if (state.stacks.length === 0) return 'software'
        if (!state.workNeed) return 'needs'
        if (!state.values.software_stack) return 'software'
        if (!state.values.instance_type.trim()) return 'machine'
        return null
    }

    availableProjects(state = this.state): Project[] {
        return this.props.isAdminView ? (state.userProjects ?? []) : (this.props.projects ?? [])
    }

    showModal(preset?: LaunchPreset) {
        this.pendingPreset = preset
        this.pendingTypeQuery = preset?.typeQuery
        const presetProject = !this.props.isAdminView && preset?.projectId && this.props.projects?.some(p => p.project_id === preset.projectId)
            ? preset.projectId : undefined
        const soleProject = !this.props.isAdminView && this.props.projects?.length === 1 ? this.props.projects[0]?.project_id : undefined
        const autoProject = presetProject ?? soleProject
        const initialStep: OutlineStep = this.props.isAdminView
            ? (this.loadedUser ? (this.firstMissingStep(this.state) ?? 'details') : 'user')
            : autoProject ? 'needs' : 'project'
        this.stopPolling()
        this.setState({open: true, openStep: initialStep, closingStep: null, launchZones: [], launchRefused: false, launchType: '', error: this.props.projectsLoadFailed ? this.projectsEmptyLabel() : ''}, () => {
            if (autoProject) this.setProject(autoProject)
        })
    }

    hideForm() {
        this.stopPolling()
        this.setState({open: false, closingStep: null, launchZones: [], launchRefused: false, launchType: ''}, () => this.props.onDismiss())
    }
    setError(_errorCode: string, message: string) {
        this.lastSubmitError = message
        this.setState({error: message})
    }

    projectsEmptyLabel(): string {
        if (this.props.projectsLoadFailed) return 'Your projects could not be loaded. Close this form and try again.'
        return this.props.isAdminView ? 'This user is not in a project yet.' : "You aren't in a project yet. Ask your administrator to add you."
    }

    compare_software_stacks = (a: VirtualDesktopSoftwareStack, b: VirtualDesktopSoftwareStack): number => {
        if (a === undefined && b === undefined) return 0
        if (a === undefined || a.architecture === undefined) return -1
        if (b === undefined || b.architecture === undefined) return 1
        if (a.architecture !== b.architecture) return ['x86_64', 'arm64'].indexOf(a.architecture) - ['x86_64', 'arm64'].indexOf(b.architecture)
        if (a.gpu !== b.gpu) return ['NO_GPU', 'NVIDIA', 'AMD'].indexOf(a.gpu ?? '') - ['NO_GPU', 'NVIDIA', 'AMD'].indexOf(b.gpu ?? '')
        if (a.name === undefined) return 1
        if (b.name === undefined) return -1
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase(), undefined, {numeric: true})
    }

    generateSoftwareStackListing(softwareStacks: VirtualDesktopSoftwareStack[] | undefined): SocaUserInputChoice[] {
        return (softwareStacks?.filter(stack => stack.enabled === true) ?? []).sort(this.compare_software_stacks).map(stack => ({
            title: stack.name || stack.description,
            description: [stack.description !== stack.name ? stack.description : '', hasStackGpu(stack) ? `${stack.gpu} GPU` : '', stack.expiry_warning].filter(Boolean).join(' · '),
            value: stack.stack_id
        }))
    }

    getSoftwareStack(stack_id: string): VirtualDesktopSoftwareStack | undefined {
        const s = this.state.stacks.find(item => item.stack_id === stack_id)
        return s && {stack_id: s.stack_id, base_os: s.base_os, name: s.name, description: s.description, ami_id: s.ami_id,
            architecture: s.architecture, gpu: s.gpu, min_storage: s.min_storage, min_ram: s.min_ram,
            allowed_instance_types: s.allowed_instance_types, expiry_warning: s.expiry_warning}
    }

    getInstanceArch(instance_type: string): VirtualDesktopArchitecture | undefined {
        const archs: string[] = this.instanceTypesInfo[instance_type]?.ProcessorInfo?.SupportedArchitectures ?? []
        return archs.includes('x86_64') ? 'x86_64' : archs.includes('arm64') ? 'arm64' : undefined
    }

    getInstanceGPU(instance_type: string): VirtualDesktopGPU {
        const makers = (this.instanceTypesInfo[instance_type]?.GpuInfo?.Gpus ?? []).map(g => g.Manufacturer)
        return makers.includes('AMD') ? 'AMD' : makers.includes('NVIDIA') ? 'NVIDIA' : 'NO_GPU'
    }

    getMinRootVolumeSizeInGB(softwareStack: VirtualDesktopSoftwareStack | undefined, isHibernationEnabled: boolean, instanceTypeName: string): SocaMemory {
        const min: SocaMemory = {unit: softwareStack?.min_storage?.unit ?? 'gb', value: softwareStack?.min_storage?.value ?? (softwareStack ? 10 : 0)}
        const mib = this.instanceTypesInfo[instanceTypeName]?.MemoryInfo?.SizeInMiB
        if (isHibernationEnabled && instanceTypeName && mib) min.value = Math.ceil(min.value + (mib / 1024) * 1.3)
        return min
    }

    softwareChoices(need = this.state.workNeed, stacks = this.state.stacks): SoftwareChoice[] {
        return need ? softwareChoicesForNeed(stacks, need) : []
    }

    activeChoice(stackId = this.state.values.software_stack, need = this.state.workNeed, stacks = this.state.stacks): SoftwareChoice | undefined {
        return this.softwareChoices(need, stacks).find(c => c.stack.stack_id === stackId)
    }

    sessionTypeRule(values: Values): {choices: VirtualDesktopSessionType[], locked: boolean, reason?: string} {
        if (!values.base_os || !values.instance_type) return {choices: ['VIRTUAL', 'CONSOLE'], locked: false}
        if (this.getInstanceArch(values.instance_type) === 'arm64') return {choices: ['VIRTUAL'], locked: true, reason: 'only option for ARM64'}
        if (Utils.isWaylandDesktop(values.base_os)) return {choices: ['VIRTUAL'], locked: true, reason: 'only option for Wayland'}
        if (values.base_os.includes('windows')) return {choices: ['CONSOLE'], locked: true, reason: 'required for Windows'}
        if (this.getInstanceGPU(values.instance_type) === 'AMD') return {choices: ['CONSOLE'], locked: true, reason: 'required for AMD GPU'}
        return {choices: ['CONSOLE', 'VIRTUAL'], locked: false}
    }

    automaticName(values: Values): string {
        if (!values.base_os) return ''
        const owner = this.props.isAdminView ? values.user_name : AppContext.get().auth().getUsername()
        const name = [owner, values.base_os, values.instance_type].filter(Boolean).join('-').replace(/[^A-Za-z0-9._-]/g, '')
        const taken = new Set(this.props.takenNames)
        for (let n = 1; ; n++) {
            const suffix = n === 1 ? '' : `-${n}`
            const candidate = name.slice(0, MAX_NAME - suffix.length) + suffix
            if (!taken.has(candidate)) return candidate
        }
    }

    update(change: Partial<Values>, extra: Partial<VirtualDesktopCreateSessionFormState> = {}, after?: () => void) {
        this.setState(state => {
            const values = {...state.values, ...change}
            const rule = this.sessionTypeRule(values)
            if (!rule.choices.includes(values.dcv_session_type) || ('base_os' in change || 'instance_type' in change)) {
                values.dcv_session_type = rule.choices.includes('VIRTUAL') ? 'VIRTUAL' : rule.choices[0]
            }
            if ('software_stack' in change || 'instance_type' in change || 'hibernate_instance' in change) {
                const stack = (extra.stacks ?? state.stacks).find(s => s.stack_id === values.software_stack)
                const min = this.getMinRootVolumeSizeInGB(stack, values.hibernate_instance, values.instance_type).value
                const storageEdited = extra.storageEdited ?? state.storageEdited
                if (!storageEdited) values.root_storage_size = String(min)
                else if (Utils.asNumber(values.root_storage_size, 0) < min) values.root_storage_size = String(min)
            }
            if (!(extra.nameEdited ?? state.nameEdited)) values.session_name = this.automaticName(values)
            const errors = {...state.errors}
            Object.keys(change).forEach(key => delete errors[key])
            delete errors.root_storage_size
            const sizeChanged = ('instance_type' in change && values.instance_type !== state.values.instance_type)
                || 'software_stack' in change || 'project_id' in change || 'user_name' in change || 'allow_custom_instance_type' in change
            const clearRefusal = sizeChanged && (state.launchRefused || state.launchZones.length > 0)
                ? {launchZones: [] as LaunchZoneProgress[], launchRefused: false, launchType: '', ...(state.launchRefused ? {error: ''} : {})}
                : {}
            return {...state, ...clearRefusal, ...extra, values, errors}
        }, after)
    }

    isStepAnswered(step: OutlineStep, state = this.state): boolean {
        switch (step) {
            case 'user': return !!this.loadedUser
            case 'project': return !!state.values.project_id
            case 'needs': return !!state.workNeed
            case 'software': return !!state.values.software_stack
            case 'machine': return !!state.values.instance_type.trim()
            case 'details': return !!state.values.software_stack && (!!state.values.instance_type.trim() || state.values.allow_custom_instance_type)
        }
    }

    toggleStep(step: OutlineStep) {
        if (this.state.openStep === step) {
            if (!this.isStepAnswered(step)) return
            const missing = this.firstMissingStep(this.state)
            if (step !== 'details' && !missing) {
                const detailErrors = this.detailsErrors(this.state.values)
                if (detailErrors.session_name || detailErrors.root_storage_size) {
                    this.openDetailsForError(detailErrors)
                    return
                }
            }
            this.setState({openStep: missing, userDraft: step === 'user' ? '' : this.state.userDraft})
            return
        }
        this.setState({openStep: step, error: this.state.launchRefused ? this.state.error : '', userDraft: step === 'user' ? (this.loadedUser ?? '') : this.state.userDraft})
    }

    setUser(raw: string) {
        const user_name = raw.trim()
        if (!user_name) return
        if (user_name === this.loadedUser) { this.setState({openStep: this.firstMissingStep(this.state), userDraft: ''}); return }
        this.loadedUser = user_name
        const request = ++this.userRequest
        ++this.stackRequest
        ++this.sizeRequest
        this.update({user_name, project_id: '', base_os: '', software_stack: '', instance_type: '', hibernate_instance: false},
            {userDraft: '', storageEdited: false, error: '', userProjects: [], userProjectsLoading: true, budgetProject: undefined, budgetLoading: false,
                stacks: [], stacksLoaded: false, workNeed: '', needComparison: {prices: {}}, needComparisonLoaded: false, keepFiltersOnNextStack: false,
                sizes: [], sizesLoading: false, openStep: 'project',
                minVcpus: '', minGib: '', gpu: '', allMatches: false, showAll: false, family: '', typeQuery: '', announcement: `User ${user_name} selected. Which project pays for it?`})
        this.clients().projects().getUserProjects({username: user_name}).then(result => {
            if (!this.mounted || request !== this.userRequest) return
            const projects = result.projects ?? []
            this.setState({userProjects: projects, userProjectsLoading: false}, () => {
                const onlyId = projects[0]?.project_id
                if (projects.length === 1 && onlyId) this.setProject(onlyId)
            })
        }).catch(() => {
            if (!this.mounted || request !== this.userRequest) return
            this.setState({error: "This person's projects could not be loaded. Close this form and try again.", userProjectsLoading: false})
        })
    }

    setProject(project_id: string) {
        if (project_id === this.state.values.project_id && this.state.stacksLoaded) { this.setState({openStep: this.firstMissingStep(this.state)}); return }
        const project = this.availableProjects().find(p => p.project_id === project_id)
        const request = ++this.stackRequest
        ++this.sizeRequest
        const needsBudgetFetch = Boolean(project?.enable_budgets && !project?.budget?.budget_limit)
        this.update({project_id, base_os: '', software_stack: '', instance_type: '', hibernate_instance: false},
            {storageEdited: false, error: '', stacks: [], stacksLoaded: false, workNeed: '', needComparison: {prices: {}}, needComparisonLoaded: false,
                keepFiltersOnNextStack: false, sizes: [], sizesLoading: false, budgetProject: undefined, budgetLoading: needsBudgetFetch,
                openStep: 'needs', osFilter: 'all', stackQuery: '',
                minVcpus: '', minGib: '', gpu: '', allMatches: false, showAll: false, family: '', typeQuery: '', announcement: `Project ${project?.title ?? project_id} selected. What does your work need?`})
        this.loadStacks(project_id, request)
        this.clients().projects().getProject({project_id})
            .then(result => this.mounted && request === this.stackRequest && this.setState({budgetProject: result.project, budgetLoading: false}))
            .catch(() => { if (this.mounted && request === this.stackRequest) this.setState({budgetLoading: false}) })
    }

    setNeed(nextNeed: WorkNeed, carryQuery?: string) {
        const trimmedQuery = carryQuery?.trim() ?? ''
        if (nextNeed === this.state.workNeed && !trimmedQuery) {
            this.setState({openStep: this.firstMissingStep(this.state)})
            return
        }
        const choices = softwareChoicesForNeed(this.state.stacks, nextNeed)
        const current = this.getSoftwareStack(this.state.values.software_stack)
        const match = this.state.workNeed ? findMatchingStack(current, this.state.stacks, nextNeed) : undefined
        const target = match ?? (choices.length === 1 ? choices[0].stack : undefined)

        if (target) {
            const targetChoice = choices.find(c => c.stack.stack_id === target.stack_id)
            const stackId = target.stack_id ?? '', baseOs = target.base_os ?? ''
            const keepHibernate = HIBERNATION_OS.includes(baseOs) ? this.state.values.hibernate_instance : false
            const note = match
                ? `Switched to ${NEED_COPY[nextNeed].title}. Kept ${targetChoice?.title ?? target.name}. How big?`
                : `${NEED_COPY[nextNeed].title} selected. ${targetChoice?.title ?? target.name} selected. How big?`
            this.pendingTypeQuery = undefined
            this.update({base_os: baseOs, software_stack: stackId, instance_type: '', hibernate_instance: keepHibernate},
                {workNeed: nextNeed, openStep: 'machine', error: '', sizes: [], allMatches: false,
                    showAll: trimmedQuery.length > 0, family: '', typeQuery: trimmedQuery,
                    osFilter: 'all', stackQuery: '', keepFiltersOnNextStack: false, announcement: note},
                () => this.loadSizes())
            return
        }

        ++this.sizeRequest
        const changing = !!this.state.workNeed
        if (trimmedQuery) this.pendingTypeQuery = trimmedQuery
        this.update({base_os: '', software_stack: '', instance_type: '', hibernate_instance: false},
            {workNeed: nextNeed, openStep: 'software', error: '', sizes: [], sizesLoading: false, allMatches: false, showAll: false,
                family: '', typeQuery: '', osFilter: 'all', stackQuery: '', keepFiltersOnNextStack: changing,
                announcement: changing ? `Switched to ${NEED_COPY[nextNeed].title}. Which system?` : `${NEED_COPY[nextNeed].title} selected. Which system?`})
    }

    setStack(stack: VirtualDesktopSoftwareStack, label?: string, carryQuery?: string) {
        const stackId = stack.stack_id ?? '', baseOs = stack.base_os ?? ''
        const query = (carryQuery ?? this.pendingTypeQuery ?? '').trim()
        if (stackId === this.state.values.software_stack && this.state.sizes.length > 0 && !query) {
            this.setState({openStep: this.firstMissingStep(this.state)})
            return
        }
        const keepFilters = this.state.keepFiltersOnNextStack
        const resetFilters = keepFilters ? {} : {minVcpus: '', minGib: '', gpu: ''}
        this.pendingTypeQuery = undefined
        this.update({base_os: baseOs, software_stack: stackId, instance_type: '', hibernate_instance: false},
            {error: '', sizes: [], openStep: 'machine', allMatches: false, showAll: query.length > 0, family: '', typeQuery: query,
                keepFiltersOnNextStack: false, ...resetFilters,
                announcement: `${label || stripTrailingArch(stack.name || stack.description || '')} selected. How big?`},
            () => this.loadSizes())
    }

    selectSize = (instance_type: string) => {
        if (this.state.values.allow_custom_instance_type) { this.update({instance_type}); return }
        const record = this.instanceTypesInfo[instance_type]
        if (record && levelOf(record) === 'unavailable') {
            this.update({instance_type}, {openStep: 'machine', announcement: `${instance_type} selected, unavailable right now.`})
            return
        }
        this.update({instance_type}, {openStep: 'details', announcement: `${instance_type} selected. Name and storage.`}, () => {
            const detailErrors = this.detailsErrors(this.state.values)
            if (detailErrors.session_name || detailErrors.root_storage_size) this.openDetailsForError(detailErrors)
        })
    }

    swapSize = (instance_type: string) => {
        this.update({instance_type}, {openStep: 'machine', announcement: `Switched to ${instance_type}.`})
    }

    setHibernate(hibernate_instance: boolean) { this.update({hibernate_instance}, {error: ''}, () => this.loadSizes(true)) }

    /** Enabled stacks whose OS is supported by this cluster; auto-settles single-option needs/software and prefetches comparison prices. */
    loadStacks(project_id: string, request: number) {
        const vdc = this.clients().virtualDesktop()
        this.clients().virtualDesktopUtils().listSupportedOS({}).then(osResult =>
            vdc.listSoftwareStacks({disabled_also: false, project_id, paginator: {page_size: 100}}).then(stackResult => {
                if (!this.mounted || request !== this.stackRequest) return
                const supported = new Set(osResult.listing ?? [])
                const stacks = (stackResult.listing ?? [])
                    .filter(stack => stack.enabled === true && stack.base_os && supported.has(stack.base_os))
                    .sort(this.compare_software_stacks)
                const needs = availableNeeds(stacks)
                const preset = this.pendingPreset
                this.pendingPreset = undefined
                const presetNeed = preset?.workNeed && needs.includes(preset.workNeed) ? preset.workNeed : undefined
                const initialNeed: WorkNeed | '' = presetNeed ?? (needs.length === 1 ? needs[0] : '')
                const initialChoices = initialNeed ? softwareChoicesForNeed(stacks, initialNeed) : []
                const presetMatched = presetNeed ? findMatchingStack(preset?.sourceStack, stacks, presetNeed) : undefined
                const autoTarget = presetNeed
                    ? (presetMatched ?? (initialChoices.length === 1 ? initialChoices[0].stack : undefined))
                    : (initialNeed && initialChoices.length === 1 && !this.state.values.software_stack ? initialChoices[0].stack : undefined)
                const autoTargetChoice = autoTarget ? initialChoices.find(c => c.stack.stack_id === autoTarget.stack_id) : undefined
                const nextOpen: OutlineStep | null = this.state.openStep === 'user' || this.state.openStep === 'project'
                    ? this.state.openStep
                    : stacks.length === 0 ? 'software' : autoTarget ? 'machine' : initialNeed ? 'software' : 'needs'
                this.setState({stacks, stacksLoaded: true, workNeed: initialNeed, needComparison: {prices: {}}, needComparisonLoaded: needs.length <= 1, openStep: nextOpen}, () => {
                    if (needs.length > 1) {
                        this.prefetchNeedComparisons(stacks, request)
                    }
                    if (autoTarget) {
                        this.setStack(autoTarget, autoTargetChoice?.title, presetNeed ? preset?.typeQuery : undefined)
                    } else if (initialChoices.length > 1) {
                        this.prefetchStack(initialChoices[0].stack)
                    }
                })
            })
        ).catch(() => {
            if (!this.mounted || request !== this.stackRequest) return
            this.setState({error: 'The software stacks could not be loaded. Close this form and try again.'})
        })
    }

    allDenied(): string[] {
        return [...new Set([...(this.props.deniedInstanceTypes ?? []), ...this.state.apiDenied])]
    }

    listSizes(stack: VirtualDesktopSoftwareStack, hibernation_support: boolean): Promise<InstanceTypeRecord[]> {
        const key = `${this.state.values.project_id}|${stack.stack_id}|${hibernation_support}`
        let listing = this.listings.get(key)
        if (!listing) {
            listing = this.clients().virtualDesktopUtils().listAllowedInstanceTypes({hibernation_support, software_stack: stack}).then(result => {
                const records = asInstanceTypes(result.listing)
                for (const item of records) this.knownClusterSizes.set(item.InstanceType, item)
                if (result.denied?.length && this.mounted) {
                    const merged = [...new Set([...this.state.apiDenied, ...result.denied])]
                    if (merged.length !== this.state.apiDenied.length) this.setState({apiDenied: merged})
                }
                return records
            })
            this.listings.set(key, listing)
            listing.catch(() => this.listings.delete(key))
        }
        return listing
    }

    readPrices(base_os: string, types: string[]): Promise<Map<string, number | undefined>> {
        const family = isWindows(base_os) ? 'windows' : 'linux'
        const read = async (known: Map<string, number | undefined>) => {
            const missing = types.filter(type => !known.has(type))
            for (let i = 0; i < missing.length; i += RATES_PER_CALL) {
                const instance_types = missing.slice(i, i + RATES_PER_CALL)
                try {
                    const rates = (await this.clients().myCosts().getInstanceTypeRates({instance_types, base_os})).rates ?? {}
                    instance_types.forEach(type => known.set(type, Number.isFinite(rates[type]) && rates[type] > 0 ? rates[type] : undefined))
                } catch { /* sizes still show and launch without a price; the next read asks again */ }
            }
            return known
        }
        return this.prices[family] = (this.prices[family] ?? Promise.resolve(new Map<string, number | undefined>())).then(read)
    }

    prefetchStack(stack: VirtualDesktopSoftwareStack) {
        const clean = (stack.stack_id ? this.getSoftwareStack(stack.stack_id) : undefined) ?? stack
        this.listSizes(clean, false)
            .then(listing => this.mounted && stack.base_os ? this.readPrices(stack.base_os, listing.map(t => t.InstanceType)) : undefined)
            .catch(() => undefined)
    }

    /** Loads one representative stack per available work need so live same-size prices appear on the Work step. */
    prefetchNeedComparisons(stacks: VirtualDesktopSoftwareStack[], request: number) {
        const needs = availableNeeds(stacks)
        if (needs.length <= 1) return
        const reps = needs.map(need => {
            const pool = stacks.filter(s => stackNeed(s) === need)
            const rep = [...pool].sort((a, b) =>
                Number(isWindows(a.base_os ?? '')) - Number(isWindows(b.base_os ?? ''))
                || (a.min_ram?.value ?? 0) - (b.min_ram?.value ?? 0)
            )[0]
            return [need, rep] as const
        })
        const buckets: Partial<Record<WorkNeed, {offered: InstanceTypeRecord[], rateOf: (type: string) => number | undefined}>> = {}
        Promise.allSettled(reps.map(([need, stack]) => {
            const clean = (stack.stack_id ? this.getSoftwareStack(stack.stack_id) : undefined) ?? stack
            const baseOs = stack.base_os ?? ''
            return this.listSizes(clean, false).then(listing => {
                if (!this.mounted || request !== this.stackRequest) return
                const sizes = listing.filter(t => t.InstanceType.split('.')[0] !== 'g4ad' || G4AD_OS.includes(baseOs))
                const offered = offeredSizes(sizes, baseOs, this.allDenied())
                return this.readPrices(baseOs, sizes.map(t => t.InstanceType)).then(rates => {
                    if (!this.mounted || request !== this.stackRequest) return
                    buckets[need] = {
                        offered,
                        rateOf: type => rates.get(type) ?? (baseOs ? this.props.costs?.rates.get(rateKey(type, baseOs)) : undefined),
                    }
                })
            })
        })).then(() => {
            if (!this.mounted || request !== this.stackRequest) return
            this.setState({needComparison: compareNeedPrices(buckets), needComparisonLoaded: true})
        })
    }

    loadSizes(keepSelected = false) {
        const {base_os, software_stack, hibernate_instance, allow_custom_instance_type} = this.state.values
        const stack = this.getSoftwareStack(software_stack)
        if (!stack || !base_os || allow_custom_instance_type) {
            ++this.sizeRequest
            if (this.state.sizesLoading) this.setState({sizesLoading: false})
            return
        }
        const request = ++this.sizeRequest
        this.setState({sizesLoading: true, error: ''})
        this.listSizes(stack, hibernate_instance)
            .then(listing => this.readPrices(base_os, listing.map(t => t.InstanceType)).then(rates => ({listing, rates})))
            .then(({listing, rates}) => {
                if (!this.mounted || request !== this.sizeRequest) return
                this.instanceTypesInfo = Object.fromEntries(listing.map(t => [t.InstanceType, t]))
                const sizes = listing.filter(t => t.InstanceType.split('.')[0] !== 'g4ad' || G4AD_OS.includes(base_os))
                const offered = offeredSizes(sizes, base_os, this.allDenied())
                const prev = this.state.values.instance_type
                this.setState({sizes, rates, sizesLoading: false, family: ''}, () => {
                    if (keepSelected && prev) {
                        if (offered.some(t => t.InstanceType === prev)) {
                            this.update({instance_type: prev})
                        } else {
                            const need = this.need(offered)
                            const picked = need ? this.selectSuggested(offered) : ''
                            if (!need) this.update({instance_type: ''}, {openStep: 'machine'})
                            const reason = this.state.values.hibernate_instance ? 'with hibernation' : 'for this stack'
                            this.setState({announcement: picked
                                ? `${prev} is not available ${reason}; switched to ${picked}.`
                                : `${prev} is not available ${reason}; choose another size.`})
                        }
                    } else if (!this.state.values.instance_type && this.need(offered)) {
                        this.selectSuggested(offered)
                    }
                })
            }).catch(() => {
                if (!this.mounted || request !== this.sizeRequest) return
                this.setState({error: 'The desktop sizes could not be loaded. Close this form and try again.', sizesLoading: false})
            })
    }

    detailsErrors(values: Values): {session_name?: string, root_storage_size?: string} {
        const out: {session_name?: string, root_storage_size?: string} = {}
        if (Utils.isEmpty(values.session_name.trim())) out.session_name = 'Desktop name is required.'
        else if (!new RegExp(DESKTOP_NAME_PATTERN).test(values.session_name)) out.session_name = DESKTOP_NAME_RULE
        const storage = this.storageError(values)
        if (storage) out.root_storage_size = storage
        return out
    }

    openDetailsForError(detailErrors: {session_name?: string, root_storage_size?: string}) {
        this.pendingFieldFocus = detailErrors.session_name ? 'session_name' : 'root_storage_size'
        this.setState(state => ({openStep: 'details', errors: {...state.errors, ...detailErrors}}), () => {
            if (this.pendingFieldFocus) {
                const target = this.pendingFieldFocus === 'session_name' ? this.nameInputRef.current : this.storageInputRef.current
                this.pendingFieldFocus = undefined
                target?.focus()
                this.keepStepInView('details')
            }
        })
    }

    validate(values: Values): {[k: string]: string} {
        const errors: {[k: string]: string} = {}
        const required = (key: keyof Values, title: string) => { if (Utils.isEmpty(String(values[key] ?? '').trim())) errors[key] = `${title} is required.` }
        required('session_name', 'Desktop name')
        if (!errors.session_name && !new RegExp(DESKTOP_NAME_PATTERN).test(values.session_name)) errors.session_name = DESKTOP_NAME_RULE
        if (this.props.isAdminView) required('user_name', 'User')
        required('project_id', 'Project'); required('base_os', 'Software'); required('software_stack', 'Software')
        if (values.base_os && values.software_stack) required('instance_type', 'Desktop size')
        const storage = this.storageError(values)
        if (storage) errors.root_storage_size = storage
        return errors
    }

    blocker(values: Values): {text: string, detailsError?: boolean} | undefined {
        if (this.state.userProjectsLoading) return {text: 'Loading projects'}
        if (values.project_id && !this.state.stacksLoaded) return {text: 'Loading software'}
        if (values.project_id && this.state.stacks.length > 0 && !this.state.workNeed) return {text: 'Choose what your work needs'}
        if (this.state.sizesLoading) return {text: 'Loading sizes'}
        const errors = this.validate(values)
        const ask: [keyof Values, string, boolean][] = [['user_name', 'Choose a user', false], ['project_id', 'Choose a project', false],
            ['software_stack', 'Choose software', false], ['instance_type', 'Choose a size', false], ['session_name', 'Name the desktop', true], ['root_storage_size', '', true]]
        for (const [key, missing, isDetails] of ask) {
            const error = errors[key]
            if (error) return {text: error.endsWith(' is required.') && missing ? missing : error, detailsError: isDetails}
        }
        return undefined
    }

    storageError(values: Values): string | undefined {
        const text = values.root_storage_size.trim()
        if (!text) return 'Storage (GiB) is required.'
        const value = Number(text)
        if (!Number.isInteger(value)) return 'Storage (GiB) must be a whole number.'
        if (this.props.maxRootVolumeMemory && value > this.props.maxRootVolumeMemory) return `Storage (GiB) must be at most ${this.props.maxRootVolumeMemory}.`
        const min = this.getMinRootVolumeSizeInGB(this.getSoftwareStack(values.software_stack), values.hibernate_instance, values.instance_type)
        return value < min.value ? `Storage must be at least ${min.value} GiB.` : undefined
    }

    applyLaunchProgress(launchId: string, zones: LaunchZoneProgress[] | undefined) {
        if (!this.mounted || this.activeLaunchId !== launchId) return
        if (!Array.isArray(zones) || zones.length === 0) return
        this.latestLaunchZones = zones
        const newlySettled: string[] = []
        zones.forEach((entry, index) => {
            const status = entry.status ?? ''
            if (SETTLED_ZONE_STATUSES.has(status) && this.announcedZones.get(index) !== status) {
                this.announcedZones.set(index, status)
                const name = formatZoneName(entry.zone, index).spoken
                newlySettled.push(`${name}: ${zoneStatusText(status).toLowerCase()}.`)
            }
        })
        this.setState(state => ({
            ...state,
            launchZones: zones,
            ...(newlySettled.length > 0 ? {announcement: newlySettled.join(' ')} : {}),
        }))
    }

    scheduleNextPoll(launchId: string) {
        if (this.pollTimer !== undefined) clearTimeout(this.pollTimer)
        this.pollTimer = setTimeout(() => {
            this.pollTimer = undefined
            if (!this.mounted || this.activeLaunchId !== launchId || !this.state.submitting) return
            void this.runLaunchPoll(launchId, true)
        }, LAUNCH_POLL_MS)
    }

    runLaunchPoll(launchId: string, continuePolling: boolean): Promise<void> {
        if (!this.mounted || this.activeLaunchId !== launchId) return Promise.resolve()
        const current = Promise.resolve()
            .then(() => this.clients().virtualDesktopUtils().getLaunchProgress({launch_id: launchId}))
            .then(result => {
                this.applyLaunchProgress(launchId, result?.zones)
            })
            .catch(() => {
                // Keep the last reported zones and say nothing alarming.
            })
            .finally(() => {
                if (this.pollPromise === current) this.pollPromise = undefined
                if (continuePolling && this.mounted && this.activeLaunchId === launchId && this.state.submitting) {
                    this.scheduleNextPoll(launchId)
                }
            })
        this.pollPromise = current
        return current
    }

    refreshSizesAfterRefusal() {
        const {base_os, software_stack, hibernate_instance, allow_custom_instance_type, project_id} = this.state.values
        const stack = this.getSoftwareStack(software_stack)
        if (!stack || !base_os || allow_custom_instance_type) return
        this.listings.clear()
        const request = ++this.sizeRequest
        this.listSizes(stack, hibernate_instance).then(listing => {
            if (!this.mounted || request !== this.sizeRequest) return
            if (this.state.values.project_id !== project_id || this.state.values.software_stack !== software_stack) return
            this.instanceTypesInfo = Object.fromEntries(listing.map(t => [t.InstanceType, t]))
            const sizes = listing.filter(t => t.InstanceType.split('.')[0] !== 'g4ad' || G4AD_OS.includes(base_os))
            this.setState({sizes})
        }).catch(() => undefined)
    }

    useRefusalSwap = (instance_type: string) => {
        this.update({instance_type}, {
            launchZones: [], launchRefused: false, launchType: '', error: '',
            announcement: `Switched to ${instance_type}.`,
        })
    }

    openMachineAfterRefusal = () => {
        if (this.state.openStep === 'machine') {
            this.headRefs.machine?.focus({preventScroll: true})
            this.keepStepInView('machine')
            return
        }
        this.setState({openStep: 'machine'})
    }

    handleSubmit = (event?: React.FormEvent) => {
        event?.preventDefault()
        if (this.state.submitting) return
        const userName = this.props.isAdminView ? (this.loadedUser ?? '') : this.state.values.user_name
        const values = {...this.state.values, user_name: userName}, errors = this.validate(values)
        if (Object.keys(errors).length > 0) {
            const missingEarlier = !!(errors.user_name || errors.project_id || errors.software_stack || errors.instance_type)
            if (!missingEarlier && (errors.session_name || errors.root_storage_size)) {
                this.openDetailsForError({session_name: errors.session_name, root_storage_size: errors.root_storage_size})
                return
            }
            this.setState({errors, error: ''})
            return
        }
        const launchId = newLaunchId()
        const instanceType = values.instance_type.trim()
        this.stopPolling()
        this.activeLaunchId = launchId
        this.latestLaunchZones = []
        this.lastSubmitError = ''
        this.announcedZones.clear()
        this.setState({
            submitting: true, error: '', errors: {},
            launchZones: [], launchRefused: false, launchType: instanceType,
        })
        this.scheduleNextPoll(launchId)
        const custom = !!this.props.isAdminView && values.allow_custom_instance_type
        return Promise.resolve()
            .then(() => this.props.onSubmit(values.session_name, userName, values.project_id, values.base_os as VirtualDesktopBaseOS, values.software_stack,
                values.dcv_session_type, instanceType, Utils.asNumber(values.root_storage_size, 10), values.hibernate_instance, values.vpc_subnet_id, custom, launchId))
            .catch((error: {errorCode?: string, message?: string}) => {
                this.setError(error?.errorCode ?? '', error?.message ?? 'The desktop could not be launched.')
                return false
            })
            .then(async ok => {
                if (this.pollTimer !== undefined) {
                    clearTimeout(this.pollTimer)
                    this.pollTimer = undefined
                }
                if (!this.mounted || this.activeLaunchId !== launchId) return ok
                if (!ok) {
                    if (this.pollPromise) await this.pollPromise
                    if (!this.mounted || this.activeLaunchId !== launchId) return ok
                    const currentError = this.lastSubmitError || this.state.error
                    const needsFinalRead = (this.latestLaunchZones.length > 0 && !isAllZonesSettled(this.latestLaunchZones))
                        || (this.latestLaunchZones.length === 0 && /AWS has no |not offered in the networks/i.test(currentError))
                    if (needsFinalRead) {
                        await this.runLaunchPoll(launchId, false)
                    }
                }
                if (!this.mounted || this.activeLaunchId !== launchId) return ok
                this.activeLaunchId = undefined
                const zones = this.latestLaunchZones
                const refused = !ok && isAllZonesRefused(zones)
                if (refused) {
                    this.setState({submitting: false, launchZones: zones, launchRefused: true})
                    this.refreshSizesAfterRefusal()
                } else {
                    this.latestLaunchZones = []
                    this.setState({submitting: false, launchZones: [], launchRefused: false, launchType: ''})
                }
                return ok
            })
    }

    rateOf = (type: string): number | undefined => {
        const os = this.state.values.base_os
        return this.state.rates.get(type) ?? (os ? this.props.costs?.rates.get(rateKey(type, os)) : undefined)
    }

    wantsGpu(): boolean { return hasStackGpu(this.getSoftwareStack(this.state.values.software_stack)) }

    need(offered: InstanceTypeRecord[]): SizeNeed | undefined {
        const atLeast = (typed: string) => Math.max(0, Number(typed) || 0)
        const need = {vcpus: atLeast(this.state.minVcpus), gib: atLeast(this.state.minGib), gpu: gpuNames(offered).some(({name}) => name === this.state.gpu) ? this.state.gpu : ''}
        return need.vcpus > 0 || need.gib > 0 || need.gpu ? need : undefined
    }

    matches(offered: InstanceTypeRecord[], need: SizeNeed): InstanceTypeRecord[] { return sizesFor(offered, need, this.rateOf) }

    selectSuggested(offered: InstanceTypeRecord[]): string {
        const need = this.need(offered)
        const type = need ? this.matches(offered, need).find(t => levelOf(t) !== 'unavailable') : undefined
        const picked = type?.InstanceType ?? ''
        this.update({instance_type: picked})
        return picked
    }

    ask(offered: InstanceTypeRecord[], change: Partial<Pick<VirtualDesktopCreateSessionFormState, 'minVcpus' | 'minGib' | 'gpu'>>) {
        this.setState(state => ({...state, ...change, allMatches: false}), () => this.selectSuggested(offered))
    }

    money = (amount: number): string => formatMoney(amount, this.props.costs?.currency ?? 'USD')
    handleToggleShowAll = () => { this.setState(s => ({showAll: !s.showAll, typeQuery: '', family: ''})) }
    handleFamilyChange = (family: SizeFamily | '') => { this.setState({family}) }
    handleTypeQueryChange = (typeQuery: string) => { this.setState({typeQuery}) }
    handleShowAllMatches = () => { this.setState({allMatches: true}) }
    handleEnterCustomMode = () => { this.update({allow_custom_instance_type: true, instance_type: ''}, {openStep: 'machine'}) }
    handleExitCustomMode = () => { this.update({allow_custom_instance_type: false, instance_type: ''}, {}, () => this.loadSizes()) }
    handleOpenNeed = (nextNeed: WorkNeed, query?: string) => { this.setNeed(nextNeed, query) }

    budgetTag(project?: Project): {text: string, warn?: boolean} | undefined {
        const budget = project?.budget
        if (!project?.enable_budgets || !budget?.budget_limit || budget.is_missing) return undefined
        const limit = budget.budget_limit.amount, left = limit - (budget.actual_spend?.amount ?? 0)
        const fmt = (value: number) => Utils.getFormattedAmount({amount: value, unit: budget.budget_limit?.unit})
        return left < 0 ? {text: `Over by ${fmt(-left)}`, warn: true} : {text: `${fmt(left)} left`}
    }

    renderBudget(project?: Project, prefix?: string) {
        const source = this.state.budgetProject ?? project, budget = source?.budget
        if (!source?.enable_budgets || !budget?.budget_limit || budget.is_missing) {
            if (prefix) return <span className="vd-outline__sub">{prefix}</span>
            if (project?.enable_budgets && this.state.budgetLoading) return <span className="vd-outline__sub vd-outline__sub--reserve" aria-hidden="true"/>
            return null
        }
        const limit = budget.budget_limit.amount, left = limit - (budget.actual_spend?.amount ?? 0)
        const amount = (value: number) => Utils.getFormattedAmount({amount: value, unit: budget.budget_limit?.unit})
        return <span className="vd-outline__sub" data-testid="launch-budget">
            {prefix && <>{prefix} · </>}
            {left < 0 ? <span className="vd-outline__warn-inline">Over budget by <Mono>{amount(-left)}</Mono> of <Mono>{amount(limit)}</Mono></span>
                : <><Mono>{amount(left)}</Mono> of <Mono>{amount(limit)}</Mono> left</>}
        </span>
    }

    renderSkeleton(rows = 3, label = 'Loading') {
        return <div className="vd-skel-list" role="status" aria-busy="true" aria-label={label}>
            {Array.from({length: rows}, (_, i) => <div key={i} className="vd-skel">
                <span className="vd-skel__row"><span className="vd-skel__bar vd-skel__bar--lg"/><span className="vd-skel__bar vd-skel__bar--rate"/></span>
                <span className="vd-skel__bar vd-skel__bar--sm"/>
            </div>)}
        </div>
    }

    renderUserBody() {
        const {userDraft, errors, users} = this.state, q = userDraft.trim().toLowerCase(), ready = !!q
        const suggestions = q ? users.filter(u => `${u.username ?? ''} ${u.email ?? ''}`.toLowerCase().includes(q)).slice(0, 6) : []
        return <div className="vd-outline__stack">
            <FormField controlId="vd-user-input" description="Launch this desktop for another person" errorText={errors.user_name}>
                <input id="vd-user-input" type="text" role="combobox" className="ui-control"
                    aria-label="User" aria-autocomplete="list" aria-expanded={suggestions.length > 0}
                    aria-controls={suggestions.length > 0 ? 'vd-user-suggestions' : undefined}
                    aria-invalid={!!errors.user_name || undefined}
                    placeholder="Type or pick a username" autoComplete="off"
                    value={userDraft}
                    onChange={event => this.setState({userDraft: event.target.value})}
                    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (ready) this.setUser(this.state.userDraft) } }}/>
            </FormField>
            {suggestions.length > 0 && <ul id="vd-user-suggestions" role="listbox" aria-label="Matching users" className="vd-choice-list">
                {suggestions.map(u => <li key={u.username} role="presentation">
                    <button type="button" role="option" aria-selected={u.username === this.loadedUser}
                        className={`vd-choice${u.username === this.loadedUser ? ' vd-choice--active' : ''}`}
                        onClick={() => { if (u.username) this.setUser(u.username) }}>
                        <span className="vd-choice__row"><span className="vd-choice__title"><Mono>{u.username}</Mono></span></span>
                        {u.email && <span className="vd-choice__desc">{u.email}</span>}
                    </button>
                </li>)}
            </ul>}
            <div className="vd-step__actions">
                <Button variant="normal" disabled={!ready} onClick={() => this.setUser(this.state.userDraft)}>Continue</Button>
            </div>
        </div>
    }

    renderProjectBody(projects: Project[]) {
        const {values, userProjectsLoading, projectQuery} = this.state, q = projectQuery.trim().toLowerCase()
        const shown = q ? projects.filter(p => `${p.title ?? ''} ${p.description ?? ''}`.toLowerCase().includes(q)) : projects
        if (userProjectsLoading) return this.renderSkeleton(3, 'Loading projects')
        if (projects.length === 0) return !this.props.projectsLoadFailed ? <div className="vd-launch__note">{this.projectsEmptyLabel()}</div> : <></>
        return <div className="vd-outline__stack">
            {projects.length > 8 && <div onKeyDown={blockEnter}><Input type="search" value={projectQuery} ariaLabel="Find project" placeholder="Find project" onChange={({detail}) => this.setState({projectQuery: detail.value})}/></div>}
            <ul className="vd-choice-list">
                {shown.map(p => {
                    const tag = this.budgetTag(p), active = p.project_id === values.project_id
                    return <li key={p.project_id}><button type="button" className={`vd-choice${active ? ' vd-choice--active' : ''}`}
                        aria-current={active ? 'true' : undefined} onClick={() => { if (p.project_id) this.setProject(p.project_id) }}>
                        <span className="vd-choice__row">
                            <span className="vd-choice__title">{p.title}</span>
                            {tag && <>{' '}<span className={`vd-choice__tag${tag.warn ? ' vd-choice__tag--warn' : ''}`}>{tag.text}</span></>}
                        </span>
                        {p.description && <>{' '}<span className="vd-choice__desc">{p.description}</span></>}
                    </button></li>
                })}
            </ul>
        </div>
    }

    needMeta(need: WorkNeed): string {
        if (need === 'gpu') return 'Choose the card in the Machine step'
        const {prices, sharedSize, x64DiffPct, x64DiffRate} = this.state.needComparison
        const p = prices[need]
        if (!p) return ''
        const sizeNote = !sharedSize || p.vcpus !== sharedSize.vcpus || p.gib !== sharedSize.gib ? `${p.vcpus} vCPU · ${p.gib} GiB` : ''
        if (need === 'arm') {
            const otherRates = (['x64', 'gpu'] as WorkNeed[]).map(k => prices[k]?.rate).filter((r): r is number => r !== undefined)
            const cheapest = otherRates.length > 0 && otherRates.every(r => p.rate <= r)
            return [cheapest ? 'Lowest price' : '', sizeNote].filter(Boolean).join(' · ')
        }
        let diff = ''
        if (x64DiffPct !== undefined && x64DiffRate !== undefined) {
            if (x64DiffPct > 0) diff = `${x64DiffPct}% more than ARM (+${this.money(x64DiffRate)}/h)`
            else if (x64DiffPct < 0) diff = `${-x64DiffPct}% less than ARM`
            else diff = 'Same price as ARM'
        }
        return [diff, sizeNote].filter(Boolean).join(' · ')
    }

    renderNeedsBody() {
        const {stacks, stacksLoaded, workNeed, needComparison} = this.state
        if (!stacksLoaded) return this.renderSkeleton(3, 'Loading software')
        const needs = availableNeeds(stacks)
        const {prices, sharedSize} = needComparison
        // the comparison reads a Linux stack for every answer that has one
        const linuxPrices = stacks.some(s => isWindows(s.base_os ?? '')) && needs.every(need => stacks.some(s => stackNeed(s) === need && !isWindows(s.base_os ?? '')))
        const cpuOnlyNote = Boolean(sharedSize && prices.gpu && (prices.gpu.vcpus !== sharedSize.vcpus || prices.gpu.gib !== sharedSize.gib))
        return <div className="vd-outline__stack">
            <ul className="vd-choice-list">
                {needs.map(need => {
                    const copy = NEED_COPY[need]
                    const price = prices[need]
                    const meta = this.needMeta(need)
                    const active = workNeed === need
                    return <li key={need}>
                        <button type="button" className={`vd-choice vd-choice--work${active ? ' vd-choice--active' : ''}`}
                            aria-current={active ? 'true' : undefined} onClick={() => this.setNeed(need)}>
                            <span className="vd-choice__row">
                                <span className="vd-choice__title">{copy.title}</span>
                                {price !== undefined && <>{' '}<span className="vd-choice__price">
                                    {need === 'gpu' && <><span className="vd-choice__from">from</span>{' '}</>}
                                    <Mono className="vd-size__rate">{this.money(price.rate)}/h</Mono>
                                </span></>}
                            </span>
                            <span className="vd-choice__desc">{copy.help}</span>
                            <span className="vd-choice__meta">{meta}</span>
                        </button>
                    </li>
                })}
            </ul>
            {(sharedSize || (!this.state.needComparisonLoaded && needs.length > 1)) && <div className="vd-launch__note vd-launch__note--reserve" aria-hidden={!sharedSize || undefined}>
                {sharedSize ? `${linuxPrices ? (cpuOnlyNote ? 'Linux CPU prices for' : 'Linux prices for') : (cpuOnlyNote ? 'CPU prices compare' : 'Prices compare')} ${sharedSize.vcpus} vCPU · ${sharedSize.gib} GiB.${linuxPrices ? ' Windows costs more.' : ''}` : ''}
            </div>}
        </div>
    }

    renderSoftwareBody() {
        const {values, stacksLoaded, osFilter, stackQuery} = this.state
        if (!stacksLoaded) return this.renderSkeleton(4, 'Loading software')
        const choices = this.softwareChoices()
        if (choices.length === 0) return <div className="vd-launch__note">No software is set up for this project. Ask your administrator.</div>
        const hasLinux = choices.some(c => !isWindows(c.stack.base_os ?? '')), hasWin = choices.some(c => isWindows(c.stack.base_os ?? ''))
        const activeOs = (osFilter === 'linux' && !hasLinux) || (osFilter === 'windows' && !hasWin) ? 'all' : osFilter
        const q = stackQuery.trim().toLowerCase()
        const shown = choices.filter(c => {
            if (activeOs === 'linux' && isWindows(c.stack.base_os ?? '')) return false
            if (activeOs === 'windows' && !isWindows(c.stack.base_os ?? '')) return false
            if (!q) return true
            const s = c.stack
            const hay = [c.title, s.name ?? '', s.description ?? '', s.architecture ?? '', Utils.getOsTitle(s.base_os)].join(' ').toLowerCase()
            return hay.includes(q)
        })
        return <div className="vd-outline__stack">
            {hasLinux && hasWin && <div className="vd-filter-bar" role="group" aria-label="Filter software">
                <div className="vd-filter-group">
                    {(['all', 'linux', 'windows'] as const).map(id => <button key={id} type="button" className="vd-chip-btn"
                        aria-pressed={activeOs === id} onClick={() => this.setState({osFilter: id})}>{id === 'all' ? 'All' : id === 'linux' ? 'Linux' : 'Windows'}</button>)}
                </div>
            </div>}
            {choices.length > 8 && <div onKeyDown={blockEnter}><Input type="search" value={stackQuery} ariaLabel="Find software" placeholder="Find software" onChange={({detail}) => this.setState({stackQuery: detail.value})}/></div>}
            <ul className="vd-choice-list">
                {shown.map(c => {
                    const active = c.stack.stack_id === values.software_stack
                    return <li key={c.stack.stack_id ?? c.title}><button type="button" className={`vd-choice${active ? ' vd-choice--active' : ''}`}
                        aria-current={active ? 'true' : undefined} onClick={() => this.setStack(c.stack, c.title)}>
                        <span className="vd-choice__row">
                            <span className="vd-choice__title">{c.title}</span>
                            {c.tag && <>{' '}<span className="vd-choice__tag">{c.tag}</span></>}
                        </span>
                        {c.description && <>{' '}<span className="vd-choice__desc">{c.description}</span></>}
                        {c.expiry && <>{' '}<span className="vd-choice__warn">{c.expiry}</span></>}
                    </button></li>
                })}
            </ul>
        </div>
    }

    renderMachineBody(offered: InstanceTypeRecord[]) {
        const {values, sizesLoading, showAll, family, typeQuery, minVcpus, minGib, gpu, allMatches, errors, stacks} = this.state
        const stack = this.getSoftwareStack(values.software_stack)
        const minRamGb = stack?.min_ram?.value
        const constraints: DesktopConstraints | undefined = stack ? {
            architecture: stack.architecture === 'arm64' ? 'arm64' : 'x86_64',
            gpu: stack.gpu === 'AMD' ? 'AMD' : stack.gpu === 'NVIDIA' ? 'NVIDIA' : 'NO_GPU',
            baseOs: values.base_os,
            hibernationEnabled: values.hibernate_instance,
            minRamMiB: typeof minRamGb === 'number' && minRamGb > 0 ? minRamGb * 1024 : undefined,
            stackAllowedTypes: stack.allowed_instance_types,
        } : undefined

        return <div className="vd-outline__stack">
            <DesktopSizePicker
                mode="launch"
                hideHeading
                offered={offered}
                clusterSizes={[...this.knownClusterSizes.values()]}
                denied={this.allDenied()}
                constraints={constraints}
                availableProjectNeeds={availableNeeds(stacks)}
                selectedType={values.instance_type}
                wantGpu={this.wantsGpu()}
                baseOs={values.base_os}
                loading={sizesLoading}
                showAll={showAll}
                family={family}
                typeQuery={typeQuery}
                minVcpus={minVcpus}
                minGib={minGib}
                gpuFilter={gpu}
                allMatches={allMatches}
                customMode={values.allow_custom_instance_type}
                errorText={errors.instance_type}
                rateOf={this.rateOf}
                formatMoney={this.money}
                onSelect={this.selectSize}
                onSwap={this.swapSize}
                onToggleShowAll={this.handleToggleShowAll}
                onFamilyChange={this.handleFamilyChange}
                onTypeQueryChange={this.handleTypeQueryChange}
                onFilterChange={patch => this.ask(offered, patch)}
                onShowAllMatches={this.handleShowAllMatches}
                onEnterCustomMode={this.props.isAdminView ? this.handleEnterCustomMode : undefined}
                onExitCustomMode={this.handleExitCustomMode}
                onOpenNeed={this.handleOpenNeed}
            />
        </div>
    }

    renderDetailsBody() {
        const {values, errors} = this.state
        const stack = this.getSoftwareStack(values.software_stack)
        const hibernationAllowed = !!values.software_stack && HIBERNATION_OS.includes(values.base_os)
        const minStorage = this.getMinRootVolumeSizeInGB(stack, values.hibernate_instance, values.instance_type).value
        const sessionRule = this.sessionTypeRule(values)
        const set = (key: keyof Values) => ({detail}: {detail: {value: string}}) => this.update({[key]: detail.value} as Partial<Values>)
        const nameDescription = errors.session_name === DESKTOP_NAME_RULE
            ? undefined
            : (this.state.nameEdited ? DESKTOP_NAME_RULE : `Auto-filled from ${this.props.isAdminView ? 'username' : 'your name'}, system and size. Type to replace.`)

        return <div className="vd-outline__stack vd-details-body">
            <FormField label="Desktop name" errorText={errors.session_name} description={nameDescription}>
                <Input ref={this.nameInputRef} value={values.session_name} placeholder="username-system-size" onChange={({detail}) => this.update({session_name: detail.value}, {nameEdited: true})}/>
            </FormField>
            <div onKeyDown={blockEnter}><FormField label="Storage (GiB)" description={`At least ${minStorage} GiB${values.hibernate_instance ? ' with hibernation' : ' for this stack'}.`} errorText={errors.root_storage_size}>
                <Input ref={this.storageInputRef} value={values.root_storage_size} inputMode="numeric" onChange={({detail}) => this.update({root_storage_size: detail.value}, {storageEdited: true}, () => {
                    const error = this.storageError(this.state.values)
                    if (error) this.setState(s => ({errors: {...s.errors, root_storage_size: error}}))
                })}/>
            </FormField></div>
            {hibernationAllowed && <Toggle checked={values.hibernate_instance} onChange={({detail}) => this.setHibernate(detail.checked)}
                description="Save your open work when the desktop stops. The size can't be changed later.">Hibernate</Toggle>}
            <div className="vd-opt-adv">
                <Button variant="inline-link" ariaExpanded={values.advanced_options} onClick={() => this.update({advanced_options: !values.advanced_options})}>
                    {values.advanced_options ? 'Hide network and session' : 'Network and session'}
                </Button>
                {values.advanced_options && <div className="vd-opt-body">
                    {this.props.isAdminView && <Toggle checked={values.allow_custom_instance_type} description="Enter any valid EC2 instance type"
                        onChange={({detail}) => this.update({allow_custom_instance_type: detail.checked, instance_type: ''}, {openStep: detail.checked ? 'machine' : this.state.openStep}, () => this.loadSizes())}>Use any EC2 instance type</Toggle>}
                    {sessionRule.locked
                        ? <div className="vd-launch__note">Session type: <span className="vd-strong">{values.dcv_session_type === 'CONSOLE' ? 'Console' : 'Virtual'}</span> ({sessionRule.reason})</div>
                        : <FormField label="Session type" description="Leave as Virtual unless your administrator says otherwise.">
                            <Select selectedOption={{value: values.dcv_session_type, label: values.dcv_session_type === 'CONSOLE' ? 'Console' : 'Virtual'}}
                                options={sessionRule.choices.map(c => ({value: c, label: c === 'CONSOLE' ? 'Console' : 'Virtual'}))}
                                onChange={({detail}) => this.update({dcv_session_type: detail.selectedOption.value as VirtualDesktopSessionType})}/>
                        </FormField>}
                    <FormField label="Network subnet" description="Leave empty unless your administrator gave you a subnet ID.">
                        <Input value={values.vpc_subnet_id} placeholder="Default subnet" onChange={set('vpc_subnet_id')}/>
                    </FormField>
                </div>}
            </div>
        </div>
    }

    renderClosedSummary(step: OutlineStep, projects: Project[], isSingleOption: boolean): {value: React.ReactNode, sub?: React.ReactNode, trailing?: React.ReactNode} {
        const {values, workNeed} = this.state
        switch (step) {
            case 'user':
                return {value: <Mono>{this.loadedUser}</Mono>}
            case 'project': {
                const project = projects.find(p => p.project_id === values.project_id)
                return {value: project?.title ?? values.project_id, sub: this.renderBudget(project, isSingleOption ? 'Only option' : undefined) ?? undefined}
            }
            case 'needs':
                return {
                    value: workNeed ? NEED_COPY[workNeed].title : '',
                    sub: isSingleOption ? <span className="vd-outline__sub">Only option for this project</span> : undefined,
                }
            case 'software': {
                const choice = this.activeChoice(values.software_stack), stack = this.getSoftwareStack(values.software_stack)
                return {
                    value: choice?.title || stack?.name || stack?.description || values.software_stack,
                    sub: (isSingleOption || choice?.tag || stack?.expiry_warning) ? <>
                        {isSingleOption && <span className="vd-outline__sub">Only option</span>}
                        {choice?.tag && <span className="vd-outline__sub">{choice.tag}</span>}
                        {stack?.expiry_warning && <span className="vd-outline__warn">{stack.expiry_warning}</span>}
                    </> : undefined,
                }
            }
            case 'machine': {
                const typeName = values.instance_type.trim(), selected = this.instanceTypesInfo[typeName]
                const rate = typeName ? this.rateOf(typeName) : undefined, reading = selected ? readingOf(selected) : undefined
                const gpuRow = !!(selected && hasGpu(selected))
                const showReading = !!(reading && (warning(reading.level) || gpuRow)) && !this.state.submitting
                return {
                    value: gpuRow && selected ? gpuLead(selected) : <Mono>{typeName}</Mono>,
                    sub: <>
                        {gpuRow && selected ? <span className="vd-outline__sub">{cpuMemFacts(selected)} · <Mono>{typeName}</Mono></span>
                            : selected ? <span className="vd-outline__sub">{sizeFacts(selected, false)}</span>
                            : values.allow_custom_instance_type ? <span className="vd-outline__sub">Custom EC2 type</span> : null}
                        {showReading && reading && <span className="vd-inline vd-outline__sub" style={{color: availabilityColor(reading.level)}}><AvailabilityBars reading={reading}/>{availabilityText(reading)}</span>}
                    </>,
                    trailing: rate !== undefined ? <Mono className="vd-outline__rate">{this.money(rate)}/h</Mono> : undefined,
                }
            }
            case 'details': {
                const hibernationAllowed = !!values.software_stack && HIBERNATION_OS.includes(values.base_os)
                const sessionRule = this.sessionTypeRule(values)
                const parts = [
                    `${values.root_storage_size || '0'} GiB`,
                    hibernationAllowed ? (values.hibernate_instance ? 'Hibernate on' : 'Hibernate off') : '',
                    values.vpc_subnet_id.trim() ? 'Custom subnet' : '',
                    values.dcv_session_type === 'CONSOLE' && !sessionRule.locked ? 'Console' : '',
                ].filter(Boolean)
                const detailErr = this.detailsErrors(values), errMsg = detailErr.session_name || detailErr.root_storage_size
                return {
                    value: values.session_name || 'Not named',
                    sub: <><span className="vd-outline__sub">{parts.join(' · ')}</span>{errMsg && <span className="vd-outline__err">{errMsg}</span>}</>,
                }
            }
        }
    }

    renderStepBody(step: OutlineStep, projects: Project[], offered: InstanceTypeRecord[]) {
        switch (step) {
            case 'user': return this.renderUserBody()
            case 'project': return this.renderProjectBody(projects)
            case 'needs': return this.renderNeedsBody()
            case 'software': return this.renderSoftwareBody()
            case 'machine': return this.renderMachineBody(offered)
            case 'details': return this.renderDetailsBody()
        }
    }

    renderOutline(projects: Project[], offered: InstanceTypeRecord[]) {
        const {values, stacks, stacksLoaded, workNeed, userProjectsLoading, openStep, closingStep} = this.state
        const needs = availableNeeds(stacks), choices = this.softwareChoices(), allSteps = this.steps()
        return <ol className="vd-outline">
            {allSteps.map((step, index) => {
                const copy = STEP_COPY[step], isLast = index === allSteps.length - 1, isOpen = openStep === step
                const isAnswered = this.isStepAnswered(step)
                const detailErr = step === 'details' && values.software_stack ? this.detailsErrors(values) : {}
                const hasError = !!(detailErr.session_name || detailErr.root_storage_size)
                const isDone = step === 'details' ? !!values.instance_type.trim() && !hasError : isAnswered
                const isSingleOption = (step === 'project' && !userProjectsLoading && projects.length === 1 && isAnswered)
                    || (step === 'needs' && stacksLoaded && needs.length === 1 && isAnswered)
                    || (step === 'software' && stacksLoaded && !!workNeed && choices.length === 1 && isAnswered)
                const isInteractive = !isSingleOption && isAnswered
                const markerState: MarkerState = hasError ? 'error' : isOpen ? 'open' : isDone ? 'done' : 'waiting'
                const panelId = `vd-outline-panel-${step}`, shouldMountBody = isOpen || closingStep === step
                const summary = !isOpen && isAnswered ? this.renderClosedSummary(step, projects, isSingleOption) : null
                const headContent = isOpen ? <span className="vd-outline__prompt">{copy.prompt}</span>
                    : summary ? <span className="vd-outline__text">
                        <span className="vd-outline__label">{copy.title}</span>
                        <span className="vd-outline__value">{summary.value}</span>
                        {summary.sub}
                    </span>
                    : <span className="vd-outline__waiting">{copy.title}</span>
                const itemClass = ['vd-outline__item', isDone ? 'vd-outline__item--done' : '', isOpen ? 'vd-outline__item--open' : '', isLast ? 'vd-outline__item--last' : ''].filter(Boolean).join(' ')
                return <li key={step} ref={el => { this.stepRefs[step] = el }} className={itemClass}>
                    <StepMarker state={markerState}/>
                    <h3 className="vd-outline__heading">
                        {isInteractive ? <button ref={el => { this.headRefs[step] = el }} type="button"
                            className="vd-outline__head vd-outline__head--btn" aria-expanded={isOpen} aria-controls={panelId}
                            onClick={() => this.toggleStep(step)}>
                            {headContent}
                            <span className="vd-outline__aside">{summary?.trailing}<StepChevron expanded={isOpen}/></span>
                        </button> : <div ref={el => { this.headRefs[step] = el }} tabIndex={isOpen ? -1 : undefined}
                            className="vd-outline__head vd-outline__head--static">
                            {headContent}
                            {summary?.trailing && <span className="vd-outline__aside">{summary.trailing}</span>}
                        </div>}
                    </h3>
                    <div id={panelId} role="region" aria-label={copy.region}
                        className={`vd-outline__wrap${isOpen ? ' vd-outline__wrap--open' : ''}`}
                        aria-hidden={!isOpen || undefined} inert={!isOpen ? true : undefined}
                        onTransitionEnd={event => {
                            if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows') {
                                if (closingStep === step) {
                                    if (this.closeTimer !== undefined) { clearTimeout(this.closeTimer); this.closeTimer = undefined }
                                    this.setState({closingStep: null})
                                }
                                if (this.state.openStep) this.keepStepInView(this.state.openStep)
                            }
                        }}>
                        <div className="vd-outline__inner">
                            {shouldMountBody && <div className="vd-outline__body">{this.renderStepBody(step, projects, offered)}</div>}
                        </div>
                    </div>
                </li>
            })}
        </ol>
    }

    renderLaunchProgress(offered: InstanceTypeRecord[], selected: InstanceTypeRecord | undefined) {
        const {submitting, launchZones, launchRefused, launchType, error} = this.state
        const askedType = launchType || this.state.values.instance_type.trim()
        if (submitting && launchZones.length === 0) {
            return <div className="vd-launch-progress vd-launch-progress--pending" role="status">
                <div className="vd-launch-progress__head">
                    <ZoneStatusMark status="trying"/>
                    <span className="vd-launch-progress__title">
                        {askedType ? <>Asking AWS for <Mono>{askedType}</Mono></> : 'Asking AWS for your desktop'}
                    </span>
                </div>
            </div>
        }
        const hasStarted = launchZones.some(z => z.status === 'started')
        const hasActiveOrStarted = hasStarted || launchZones.some(z => z.status === 'trying')
        const swap = launchRefused && selected ? likeForLike(selected, offered) : undefined
        const swapRate = swap ? this.rateOf(swap.InstanceType) : undefined
        const title = launchRefused
            ? (askedType ? <>Asked AWS for <Mono>{askedType}</Mono></> : 'Asked AWS for your desktop')
            : hasStarted
                ? (askedType ? <>Starting <Mono>{askedType}</Mono></> : 'Starting your desktop')
                : (askedType ? <>Asking AWS for <Mono>{askedType}</Mono></> : 'Asking AWS for your desktop')
        return <div className={`vd-launch-progress${launchRefused ? ' vd-launch-progress--refused' : ''}`}>
            <div className="vd-launch-progress__head">
                {submitting && !hasActiveOrStarted && <ZoneStatusMark status="trying"/>}
                <span className="vd-launch-progress__title">{title}</span>
            </div>
            <p className="vd-launch-progress__hint">A zone is one of AWS's separate sites in this region.</p>
            <ol className="vd-launch-progress__zones">
                {launchZones.map((entry, index) => {
                    const name = formatZoneName(entry.zone, index)
                    const status = entry.status ?? 'waiting'
                    return <li key={`${entry.zone ?? ''}-${index}`} className={`vd-zone vd-zone--${status}`}>
                        <ZoneStatusMark status={status}/>
                        <span className="vd-zone__name">
                            {name.label}{name.id && <>{' '}<Mono className="vd-zone__az">({name.id})</Mono></>}
                        </span>
                        <span className="vd-zone__status">{hasStarted && status === 'waiting' ? 'Not needed' : zoneStatusText(status)}</span>
                    </li>
                })}
            </ol>
            {launchRefused && error && <p className="vd-launch-progress__error" role="alert">{error}</p>}
            {launchRefused && <div className="vd-launch-progress__actions">
                {swap
                    ? <Button variant="primary" fullWidth onClick={() => this.useRefusalSwap(swap.InstanceType)}>
                        Switch to {swap.InstanceType}{swapRate !== undefined && `, ${this.money(swapRate)}/h`}
                    </Button>
                    : <Button variant="primary" fullWidth onClick={this.openMachineAfterRefusal}>
                        Choose another size
                    </Button>}
                <Button variant="normal" formAction="submit">Try again</Button>
            </div>}
        </div>
    }

    renderFooter(offered: InstanceTypeRecord[]) {
        const {values, submitting, openStep, launchRefused, launchZones} = this.state, blocker = this.blocker(values)
        const typeName = values.instance_type.trim(), selected = typeName ? this.instanceTypesInfo[typeName] : undefined
        const reading = selected ? readingOf(selected) : undefined, rate = typeName ? this.rateOf(typeName) : undefined
        const showReading = !!(reading && (warning(reading.level) || hasGpu(selected))) && !submitting
        const showProgress = submitting || (launchRefused && launchZones.length > 0)
        return <div className="vd-launch__foot">
            {typeName && <div className="vd-launch__receipt">
                <div className="vd-launch__machine">
                    <Mono className="vd-launch__machine-type">{typeName}</Mono>
                    {selected && <span className="vd-quiet vd-launch__machine-specs">{sizeFacts(selected, false)}</span>}
                    {showReading && reading && <span className="vd-inline vd-size__level" style={{color: availabilityColor(reading.level)}}><AvailabilityBars reading={reading}/>{availabilityText(reading)}</span>}
                    {!warning(reading?.level) && values.hibernate_instance && <span className="vd-quiet">Hibernation on · size can't change later</span>}
                </div>
                {rate !== undefined && <div className="vd-launch__cost">
                    <span className="vd-launch__total-line">
                        <Mono className="vd-launch__total">{this.money(rate * WORKDAY_HOURS)}</Mono>
                        <span className="vd-launch__cost-unit">{WORKDAY_HOURS}-hour day</span>
                    </span>
                    <span className="vd-launch__cost-sub"><Mono>{this.money(rate)}/h</Mono></span>
                </div>}
            </div>}
            {blocker && !showProgress && <div className="vd-launch__missing" id="vd-launch-missing" role="status">
                {blocker.detailsError && openStep !== 'details'
                    ? <button type="button" className="vd-launch__missing-link" onClick={() => this.openDetailsForError(this.detailsErrors(values))}>{blocker.text}</button>
                    : blocker.text}
            </div>}
            {showProgress
                ? this.renderLaunchProgress(offered, selected)
                : <Button variant="primary" formAction="submit" fullWidth disabled={!!blocker}>Launch desktop</Button>}
        </div>
    }

    render() {
        if (!this.state.open) return null
        const {values, submitting, announcement, launchRefused, launchZones} = this.state, projects = this.availableProjects()
        const offered = offeredSizes(this.state.sizes, values.base_os, this.allDenied())
        const formError = launchRefused && launchZones.length > 0 ? undefined : (this.state.error || undefined)
        return <>
            <div className="vd-launch__scrim" aria-hidden="true" onClick={() => !submitting && this.hideForm()}/>
            <aside className="vd-launch" aria-label="New desktop" onKeyDown={event => { if (event.key === 'Escape' && !submitting) this.hideForm() }}>
                <form onSubmit={this.handleSubmit} noValidate>
                    <Form errorText={formError}
                        header={<div className="vd-launch__head"><h2>New desktop</h2><Button variant="icon" iconName="close" ariaLabel="Close new desktop" onClick={() => this.hideForm()}/></div>}
                        actions={this.renderFooter(offered)}>
                        <div className="vd-launch__body" ref={this.bodyRef}>
                            {this.renderOutline(projects, offered)}
                            <div className="ui-sr-only" role="status" aria-live="polite">{announcement}</div>
                        </div>
                    </Form>
                </form>
            </aside>
        </>
    }
}

export default VirtualDesktopCreateSessionForm
