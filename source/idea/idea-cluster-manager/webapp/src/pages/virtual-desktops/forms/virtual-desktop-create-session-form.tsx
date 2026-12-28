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

// Docked launch panel ("New desktop"): progressive questionnaire (User in admin view, Project,
// What does your work need?, Software, Machine) where settled answers collapse into a top ledger.
// Single-option steps settle automatically; nothing is preselected in Needs or Machine unless the
// person types a minimum.
import React, {Component, createRef} from 'react'
import {DESKTOP_NAME_PATTERN, DESKTOP_NAME_RULE} from '../../../common/form-patterns'
import {Project, SocaMemory, SocaUserInputChoice, User, VirtualDesktopArchitecture, VirtualDesktopBaseOS, VirtualDesktopGPU, VirtualDesktopSessionType, VirtualDesktopSoftwareStack} from '../../../client/data-model'
import Utils from '../../../common/utils'
import {AppContext} from '../../../common'
import {Constants} from '../../../common/constants'
import {listAllUsersInGroups} from '../../../common/paging'
import {AvailabilityBars, availabilityColor, levelOf, likeForLike} from '../../../components/availability/availability'
import {Button, Form, FormField, Input, Mono, Select, SelectProps, Tiles, Toggle} from '../../../ui'
import {DesktopCosts, formatMoney, rateKey} from '../desktop-costs'
import {
    availableNeeds, cheapestFirst, compareNeedPrices, cpuMemFacts, cpuSizeLabel, familyOf,
    findMatchingStack, gpuLead, gpuNames, hasGpu, hasStackGpu, isDenied, NeedComparison,
    offeredSizes, PlainSize, plainSizes, SizeFamily, sizeFacts, SizeNeed, sizesFor,
    SoftwareChoice, softwareChoicesForNeed, stackNeed, stripTrailingArch, WorkNeed
} from '../desktop-sizes'

export {isDenied, offeredSizes}

export interface VirtualDesktopCreateSessionFormProps {
    projects?: Project[]
    takenNames?: string[]
    maxRootVolumeMemory: number
    isAdminView?: boolean
    projectsLoadFailed?: boolean
    deniedInstanceTypes?: string[]
    costs?: DesktopCosts
    onSubmit: (session_name: string, username: string, project_id: string, base_os: VirtualDesktopBaseOS, software_stack_id: string, session_type: VirtualDesktopSessionType, instance_type: string, storage_size: number, hibernation_enabled: boolean, vpc_subnet_id: string, admin_custom_instance_type?: boolean) => Promise<boolean>
    onDismiss: () => void
}

type Step = 'user' | 'project' | 'needs' | 'software' | 'machine'
type EditableStep = 'user' | 'project' | 'needs' | 'software'

const NEED_COPY: Record<WorkNeed, {title: string, short: string, help: string}> = {
    arm: {title: 'Runs on ARM', short: 'ARM', help: 'Open-source tools, Python, browsers, code you build yourself (AWS Graviton).'},
    x64: {title: 'Needs x64', short: 'x64', help: 'Windows, and engineering software built for Intel or AMD.'},
    gpu: {title: 'Needs a GPU', short: 'GPU', help: '3D, visualization, machine learning.'},
}

const FAMILIES: {id: SizeFamily, text: string}[] = [{id: 'gpu', text: 'GPU'}, {id: 'compute', text: 'Compute'}, {id: 'memory', text: 'Memory'}]
const HIBERNATION_OS = ['windows2019', 'windows2022', 'windows2025', 'amazonlinux2023', 'rhel8', 'rhel9', 'rocky8', 'rocky9', 'ubuntu2204']
const G4AD_OS = ['windows2019', 'windows2022', 'rocky8', 'rocky9']
const WORKDAY_HOURS = 8, MAX_NAME = 64, MATCHES_SHOWN = 4, RATES_PER_CALL = 200
const isWindows = (baseOs: string) => baseOs.startsWith('windows')
const AVAILABILITY_TEXT = {available: 'available', limited: 'scarce, may wait', unavailable: 'unavailable'}
const warning = (level?: string) => level === 'limited' || level === 'unavailable'
const blockEnter = (event: React.KeyboardEvent) => { if (event.key === 'Enter' && (event.target as HTMLElement).tagName === 'INPUT') event.preventDefault() }

interface Values {
    session_name: string; user_name: string; project_id: string; base_os: string; software_stack: string
    instance_type: string; root_storage_size: string; hibernate_instance: boolean; advanced_options: boolean
    allow_custom_instance_type: boolean; dcv_session_type: VirtualDesktopSessionType; vpc_subnet_id: string
}

export interface VirtualDesktopCreateSessionFormState {
    open: boolean; submitting: boolean; error: string; values: Values; nameEdited: boolean; storageEdited: boolean; errors: {[k: string]: string}
    users: User[]; userDraft: string; userProjects?: Project[]; userProjectsLoading: boolean; budgetProject?: Project
    stacks: VirtualDesktopSoftwareStack[]; stacksLoaded: boolean; workNeed: WorkNeed | ''; needComparison: NeedComparison
    keepFiltersOnNextStack: boolean; sizes: any[]; sizesLoading: boolean
    family: SizeFamily | ''; rates: Map<string, number | undefined>; editing: EditableStep | null
    projectQuery: string; osFilter: 'all' | 'linux' | 'windows'; stackQuery: string
    minVcpus: string; minGib: string; gpu: string; allMatches: boolean; showAll: boolean; typeQuery: string
    showOptions: boolean; announcement: string
}

class VirtualDesktopCreateSessionForm extends Component<VirtualDesktopCreateSessionFormProps, VirtualDesktopCreateSessionFormState> {
    instanceTypesInfo: {[k: string]: any} = {}
    userRequest = 0
    stackRequest = 0
    sizeRequest = 0
    listings = new Map<string, Promise<any[]>>()
    prices: {[family: string]: Promise<Map<string, number | undefined>>} = {}
    mounted = false
    loadedUser?: string
    stepRef = createRef<HTMLDivElement>()

    constructor(props: VirtualDesktopCreateSessionFormProps) {
        super(props)
        this.state = {
            open: false, submitting: false, error: '', values: this.initialValues(), nameEdited: false, storageEdited: false, errors: {},
            users: [], userDraft: '', userProjectsLoading: false, stacks: [], stacksLoaded: false, workNeed: '', needComparison: {prices: {}},
            keepFiltersOnNextStack: false, sizes: [], sizesLoading: false,
            family: '', rates: new Map(), editing: null, projectQuery: '', osFilter: 'all',
            stackQuery: '', minVcpus: '', minGib: '', gpu: '', allMatches: false, showAll: false, typeQuery: '',
            showOptions: false, announcement: ''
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

    componentWillUnmount() { this.mounted = false }

    componentDidUpdate(_prevProps: VirtualDesktopCreateSessionFormProps, prevState: VirtualDesktopCreateSessionFormState) {
        if (!this.state.open) return
        const prevStep = this.activeStep(prevState), nextStep = this.activeStep(this.state)
        if (!prevState.open || prevStep !== nextStep || prevState.showAll !== this.state.showAll) this.focusStep(nextStep)
    }

    focusStep(step: Step) {
        const root = this.stepRef.current
        if (!root || root.contains(document.activeElement)) return
        const target = root.querySelector<HTMLElement>(step === 'user' ? 'input:not([disabled])' : '[data-step-heading]')
        target?.focus()
    }

    activeStep(state = this.state): Step {
        if (state.editing) return state.editing
        if (this.props.isAdminView && !this.loadedUser) return 'user'
        if (!state.values.project_id) return 'project'
        if (!state.stacksLoaded) return 'needs'
        if (state.stacks.length === 0) return 'software'
        if (!state.workNeed) return 'needs'
        if (!state.values.software_stack) return 'software'
        return 'machine'
    }

    availableProjects(state = this.state): Project[] {
        return this.props.isAdminView ? (state.userProjects ?? []) : (this.props.projects ?? [])
    }

    showModal() {
        this.setState({open: true, error: this.props.projectsLoadFailed ? this.projectsEmptyLabel() : ''}, () => {
            if (!this.props.isAdminView && this.props.projects?.length === 1) this.setProject(this.props.projects[0].project_id!)
        })
    }

    hideForm() { this.setState({open: false}, () => this.props.onDismiss()) }
    setError(_errorCode: string, message: string) { this.setState({error: message}) }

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
        const makers = (this.instanceTypesInfo[instance_type]?.GpuInfo?.Gpus ?? []).map((g: any) => g.Manufacturer)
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
            return {...state, ...extra, values, errors}
        }, after)
    }

    reopen(step: EditableStep) {
        this.setState({editing: step, error: '', userDraft: step === 'user' ? (this.loadedUser ?? '') : ''})
    }

    setUser(raw: string) {
        const user_name = raw.trim()
        if (!user_name) return
        if (user_name === this.loadedUser) { this.setState({editing: null, userDraft: ''}); return }
        this.loadedUser = user_name
        const request = ++this.userRequest
        ++this.stackRequest
        ++this.sizeRequest
        this.update({user_name, project_id: '', base_os: '', software_stack: '', instance_type: '', hibernate_instance: false},
            {userDraft: '', storageEdited: false, error: '', userProjects: [], userProjectsLoading: true, budgetProject: undefined,
                stacks: [], stacksLoaded: false, workNeed: '', needComparison: {prices: {}}, keepFiltersOnNextStack: false,
                sizes: [], sizesLoading: false, editing: null,
                minVcpus: '', minGib: '', gpu: '', allMatches: false, showAll: false, family: '', typeQuery: '', announcement: `User ${user_name} selected.`})
        this.clients().projects().getUserProjects({username: user_name}).then(result => {
            if (!this.mounted || request !== this.userRequest) return
            const projects = result.projects ?? []
            this.setState({userProjects: projects, userProjectsLoading: false}, () => { if (projects.length === 1) this.setProject(projects[0].project_id!) })
        }).catch(() => {
            if (!this.mounted || request !== this.userRequest) return
            this.setState({error: "This person's projects could not be loaded. Close this form and try again.", userProjectsLoading: false})
        })
    }

    setProject(project_id: string) {
        if (project_id === this.state.values.project_id && this.state.stacksLoaded) { this.setState({editing: null}); return }
        const project = this.availableProjects().find(p => p.project_id === project_id)
        const request = ++this.stackRequest
        ++this.sizeRequest
        this.update({project_id, base_os: '', software_stack: '', instance_type: '', hibernate_instance: false},
            {storageEdited: false, error: '', stacks: [], stacksLoaded: false, workNeed: '', needComparison: {prices: {}},
                keepFiltersOnNextStack: false, sizes: [], sizesLoading: false, budgetProject: undefined,
                editing: null, osFilter: 'all', stackQuery: '',
                minVcpus: '', minGib: '', gpu: '', allMatches: false, showAll: false, family: '', typeQuery: '', announcement: `Project ${project?.title ?? project_id} selected.`})
        this.loadStacks(project_id, request)
        this.clients().projects().getProject({project_id})
            .then(result => this.mounted && request === this.stackRequest && this.setState({budgetProject: result.project}))
            .catch(() => undefined)
    }

    setNeed(nextNeed: WorkNeed) {
        if (nextNeed === this.state.workNeed && this.state.editing === 'needs') {
            this.setState({editing: null})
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
                ? `Switched to ${NEED_COPY[nextNeed].title}. Kept ${targetChoice?.title ?? target.name}.`
                : `${NEED_COPY[nextNeed].title} selected. ${targetChoice?.title ?? target.name} selected.`
            this.update({base_os: baseOs, software_stack: stackId, instance_type: '', hibernate_instance: keepHibernate},
                {workNeed: nextNeed, editing: null, error: '', sizes: [], allMatches: false, showAll: false, family: '', typeQuery: '',
                    osFilter: 'all', stackQuery: '', keepFiltersOnNextStack: false, announcement: note},
                () => this.loadSizes())
            return
        }

        ++this.sizeRequest
        const changing = !!this.state.workNeed
        this.update({base_os: '', software_stack: '', instance_type: '', hibernate_instance: false},
            {workNeed: nextNeed, editing: null, error: '', sizes: [], sizesLoading: false, allMatches: false, showAll: false,
                family: '', typeQuery: '', osFilter: 'all', stackQuery: '', keepFiltersOnNextStack: changing,
                announcement: changing ? `Switched to ${NEED_COPY[nextNeed].title}. Choose software.` : `${NEED_COPY[nextNeed].title} selected.`})
    }

    setStack(stack: VirtualDesktopSoftwareStack, label?: string) {
        const stackId = stack.stack_id ?? '', baseOs = stack.base_os ?? ''
        if (stackId === this.state.values.software_stack && this.state.sizes.length > 0) { this.setState({editing: null}); return }
        const keepFilters = this.state.keepFiltersOnNextStack
        const resetFilters = keepFilters ? {} : {minVcpus: '', minGib: '', gpu: ''}
        this.update({base_os: baseOs, software_stack: stackId, instance_type: '', hibernate_instance: false},
            {error: '', sizes: [], editing: null, allMatches: false, showAll: false, family: '', typeQuery: '',
                keepFiltersOnNextStack: false, ...resetFilters,
                announcement: `${label || stripTrailingArch(stack.name || stack.description || '')} selected.`},
            () => this.loadSizes())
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
                const soleNeed: WorkNeed | '' = needs.length === 1 ? needs[0] : ''
                this.setState({stacks, stacksLoaded: true, workNeed: soleNeed, needComparison: {prices: {}}}, () => {
                    if (needs.length > 1) {
                        this.prefetchNeedComparisons(stacks, request)
                    } else if (soleNeed) {
                        const choices = softwareChoicesForNeed(stacks, soleNeed)
                        if (choices.length === 1 && !this.state.values.software_stack) {
                            this.setStack(choices[0].stack, choices[0].title)
                        } else if (choices.length > 1) {
                            this.prefetchStack(choices[0].stack)
                        }
                    }
                })
            })
        ).catch(() => {
            if (!this.mounted || request !== this.stackRequest) return
            this.setState({error: 'The software stacks could not be loaded. Close this form and try again.'})
        })
    }

    listSizes(stack: VirtualDesktopSoftwareStack, hibernation_support: boolean): Promise<any[]> {
        const key = `${this.state.values.project_id}|${stack.stack_id}|${hibernation_support}`
        let listing = this.listings.get(key)
        if (!listing) {
            listing = this.clients().virtualDesktopUtils().listAllowedInstanceTypes({hibernation_support, software_stack: stack}).then(result => result.listing ?? [])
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
        const clean = this.getSoftwareStack(stack.stack_id!) ?? stack
        this.listSizes(clean, false)
            .then(listing => this.mounted && stack.base_os ? this.readPrices(stack.base_os, listing.map(t => t.InstanceType)) : undefined)
            .catch(() => undefined)
    }

    /** Loads one representative stack per available work need so live same-size prices appear on the Needs step. */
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
        const buckets: Partial<Record<WorkNeed, {offered: any[], rateOf: (type: string) => number | undefined}>> = {}
        Promise.allSettled(reps.map(([need, stack]) => {
            const clean = this.getSoftwareStack(stack.stack_id!) ?? stack
            const baseOs = stack.base_os ?? ''
            return this.listSizes(clean, false).then(listing => {
                if (!this.mounted || request !== this.stackRequest) return
                const sizes = listing.filter(t => t.InstanceType.split('.')[0] !== 'g4ad' || G4AD_OS.includes(baseOs))
                const offered = offeredSizes(sizes, baseOs, this.props.deniedInstanceTypes)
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
            this.setState({needComparison: compareNeedPrices(buckets)})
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
                const offered = offeredSizes(sizes, base_os, this.props.deniedInstanceTypes)
                const prev = this.state.values.instance_type
                this.setState({sizes, rates, sizesLoading: false, family: ''}, () => {
                    if (keepSelected && prev) {
                        if (offered.some(t => t.InstanceType === prev)) {
                            this.update({instance_type: prev})
                        } else {
                            const need = this.need(offered)
                            const picked = need ? this.selectSuggested(offered) : ''
                            if (!need) this.update({instance_type: ''})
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

    blocker(values: Values): string | undefined {
        if (this.state.editing === 'user') return 'Choose a user'
        if (this.state.editing === 'project') return this.state.userProjectsLoading ? 'Loading projects' : 'Choose a project'
        if (this.state.editing === 'needs') return !this.state.stacksLoaded ? 'Loading software' : 'Choose what your work needs'
        if (this.state.editing === 'software') return !this.state.stacksLoaded ? 'Loading software' : 'Choose software'
        if (this.state.userProjectsLoading) return 'Loading projects'
        if (values.project_id && !this.state.stacksLoaded) return 'Loading software'
        if (values.project_id && this.state.stacks.length > 0 && !this.state.workNeed) return 'Choose what your work needs'
        if (this.state.sizesLoading) return 'Loading sizes'
        const errors = this.validate(values)
        const ask: [keyof Values, string][] = [['user_name', 'Choose a user'], ['project_id', 'Choose a project'],
            ['software_stack', 'Choose software'], ['instance_type', 'Choose a size'], ['session_name', 'Name the desktop'], ['root_storage_size', '']]
        for (const [key, missing] of ask) {
            const error = errors[key]
            if (error) return error.endsWith(' is required.') && missing ? missing : error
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

    handleSubmit = (event?: React.FormEvent) => {
        event?.preventDefault()
        if (this.state.submitting || this.state.editing) return
        const userName = this.props.isAdminView ? (this.loadedUser ?? '') : this.state.values.user_name
        const values = {...this.state.values, user_name: userName}, errors = this.validate(values)
        this.setState(state => ({errors, error: '', showOptions: state.showOptions || !!errors.root_storage_size}))
        if (Object.keys(errors).length > 0) return
        this.setState({submitting: true})
        const custom = !!this.props.isAdminView && values.allow_custom_instance_type
        return Promise.resolve()
            .then(() => this.props.onSubmit(values.session_name, userName, values.project_id, values.base_os as VirtualDesktopBaseOS, values.software_stack,
                values.dcv_session_type, values.instance_type.trim(), Utils.asNumber(values.root_storage_size, 10), values.hibernate_instance, values.vpc_subnet_id, custom))
            .catch(error => { this.setError(error?.errorCode, error?.message ?? 'The desktop could not be launched.'); return false })
            .finally(() => this.mounted && this.setState({submitting: false}))
    }

    rateOf(type: string): number | undefined {
        const os = this.state.values.base_os
        return this.state.rates.get(type) ?? (os ? this.props.costs?.rates.get(rateKey(type, os)) : undefined)
    }

    wantsGpu(): boolean { return hasStackGpu(this.getSoftwareStack(this.state.values.software_stack)) }

    need(offered: any[]): SizeNeed | undefined {
        const atLeast = (typed: string) => Math.max(0, Number(typed) || 0)
        const need = {vcpus: atLeast(this.state.minVcpus), gib: atLeast(this.state.minGib), gpu: gpuNames(offered).some(({name}) => name === this.state.gpu) ? this.state.gpu : ''}
        return need.vcpus > 0 || need.gib > 0 || need.gpu ? need : undefined
    }

    matches(offered: any[], need: SizeNeed): any[] { return sizesFor(offered, need, type => this.rateOf(type)) }

    selectSuggested(offered: any[]): string {
        const need = this.need(offered)
        const type = need ? this.matches(offered, need).find(t => levelOf(t) !== 'unavailable') : undefined
        const picked = type?.InstanceType ?? ''
        this.update({instance_type: picked})
        return picked
    }

    ask(offered: any[], change: Partial<Pick<VirtualDesktopCreateSessionFormState, 'minVcpus' | 'minGib' | 'gpu'>>) {
        this.setState(state => ({...state, ...change, allMatches: false}), () => this.selectSuggested(offered))
    }

    plainSizes(offered: any[]): PlainSize[] { return plainSizes(offered, type => this.rateOf(type), this.wantsGpu()) }
    money(amount: number): string { return formatMoney(amount, this.props.costs?.currency ?? 'USD') }

    budgetTag(project?: Project): {text: string, warn?: boolean} | undefined {
        const budget = project?.budget
        if (!project?.enable_budgets || !budget?.budget_limit || budget.is_missing) return undefined
        const limit = budget.budget_limit.amount, left = limit - (budget.actual_spend?.amount ?? 0)
        const fmt = (value: number) => Utils.getFormattedAmount({amount: value, unit: budget.budget_limit?.unit})
        return left < 0 ? {text: `Over by ${fmt(-left)}`, warn: true} : {text: `${fmt(left)} left`}
    }

    renderBudget() {
        const project = this.state.budgetProject, budget = project?.budget
        if (!project?.enable_budgets || !budget?.budget_limit || budget.is_missing) return null
        const limit = budget.budget_limit.amount, left = limit - (budget.actual_spend?.amount ?? 0)
        const amount = (value: number) => Utils.getFormattedAmount({amount: value, unit: budget.budget_limit?.unit})
        return <span className="vd-ledger__sub" data-testid="launch-budget">
            {left < 0 ? <span style={{color: 'var(--warn)'}}>Over budget by <Mono>{amount(-left)}</Mono> of <Mono>{amount(limit)}</Mono></span>
                : <><Mono>{amount(left)}</Mono> of <Mono>{amount(limit)}</Mono> left</>}
        </span>
    }

    renderLedger(step: Step, projects: Project[]) {
        const {values, stacks, workNeed} = this.state
        const needs = availableNeeds(stacks), choices = this.softwareChoices()
        const choice = this.activeChoice(values.software_stack)
        const project = projects.find(p => p.project_id === values.project_id), stack = this.getSoftwareStack(values.software_stack)
        const showUser = !!this.props.isAdminView && !!this.loadedUser && step !== 'user'
        const showProject = !!values.project_id && step !== 'project'
        const showNeed = !!workNeed && step !== 'needs'
        const showSoftware = !!values.software_stack && step !== 'software'
        if (!showUser && !showProject && !showNeed && !showSoftware) return null
        return <dl className="vd-ledger" aria-label="Selected options">
            {showUser && <div className="vd-ledger__row">
                <dt>User</dt><dd><Mono>{this.loadedUser}</Mono></dd>
                <dd className="vd-ledger__act"><Button variant="inline-link" ariaLabel="Change user" onClick={() => this.reopen('user')}>Change</Button></dd>
            </div>}
            {showProject && <div className="vd-ledger__row">
                <dt>Project</dt><dd><span className="vd-ledger__val">{project?.title ?? values.project_id}</span>{this.renderBudget()}</dd>
                <dd className="vd-ledger__act">{projects.length > 1 && <Button variant="inline-link" ariaLabel="Change project" onClick={() => this.reopen('project')}>Change</Button>}</dd>
            </div>}
            {showNeed && <div className="vd-ledger__row">
                <dt>Need</dt>
                <dd>
                    <span className="vd-ledger__val">{NEED_COPY[workNeed].short}</span>
                    {needs.length === 1 && <span className="vd-ledger__sub">Only option for this project</span>}
                </dd>
                <dd className="vd-ledger__act">{needs.length > 1 && <Button variant="inline-link" ariaLabel="Change work need" onClick={() => this.reopen('needs')}>Change</Button>}</dd>
            </div>}
            {showSoftware && <div className="vd-ledger__row">
                <dt>Software</dt>
                <dd>
                    <span className="vd-ledger__val">{choice?.title || stack?.name || stack?.description || values.software_stack}</span>
                    {choice?.tag && <span className="vd-ledger__sub">{choice.tag}</span>}
                    {stack?.expiry_warning && <span className="vd-ledger__sub" style={{color: 'var(--warn)'}}>{stack.expiry_warning}</span>}
                </dd>
                <dd className="vd-ledger__act">{choices.length > 1 && <Button variant="inline-link" ariaLabel="Change software" onClick={() => this.reopen('software')}>Change</Button>}</dd>
            </div>}
        </dl>
    }

    renderSkeleton(rows = 3, label = 'Loading') {
        return <div className="vd-skel-list" role="status" aria-busy="true" aria-label={label}>
            {Array.from({length: rows}, (_, i) => <div key={i} className="vd-skel"><span className="vd-skel__bar vd-skel__bar--lg"/><span className="vd-skel__bar vd-skel__bar--sm"/></div>)}
        </div>
    }

    renderUserStep() {
        const {userDraft, errors, users} = this.state, q = userDraft.trim().toLowerCase(), ready = !!q
        const suggestions = q ? users.filter(u => `${u.username ?? ''} ${u.email ?? ''}`.toLowerCase().includes(q)).slice(0, 6) : []
        return <section className="vd-step" ref={this.stepRef} aria-label="User">
            <div className="vd-step__head"><h3 tabIndex={-1} data-step-heading="true">User</h3></div>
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
                        onClick={() => this.setUser(u.username!)}>
                        <span className="vd-choice__row"><span className="vd-choice__title"><Mono>{u.username}</Mono></span></span>
                        {u.email && <span className="vd-choice__desc">{u.email}</span>}
                    </button>
                </li>)}
            </ul>}
            <div className="vd-step__actions">
                <Button variant="normal" disabled={!ready} onClick={() => this.setUser(this.state.userDraft)}>Continue</Button>
                {this.loadedUser && <Button variant="inline-link" onClick={() => this.setState({editing: null, userDraft: ''})}>Keep {this.loadedUser}</Button>}
            </div>
        </section>
    }

    renderProjectStep(projects: Project[]) {
        const {values, userProjectsLoading, projectQuery} = this.state, q = projectQuery.trim().toLowerCase()
        const shown = q ? projects.filter(p => `${p.title ?? ''} ${p.description ?? ''}`.toLowerCase().includes(q)) : projects
        return <section className="vd-step" ref={this.stepRef} aria-label="Project">
            <div className="vd-step__head">
                <h3 tabIndex={-1} data-step-heading="true">Project</h3>
                {values.project_id && <Button variant="inline-link" onClick={() => this.setState({editing: null})}>Keep current</Button>}
            </div>
            {userProjectsLoading ? this.renderSkeleton(3, 'Loading projects')
                : projects.length === 0 ? (!this.props.projectsLoadFailed && <div className="vd-launch__note">{this.projectsEmptyLabel()}</div>)
                : <>
                    {projects.length > 8 && <div onKeyDown={blockEnter}><Input type="search" value={projectQuery} ariaLabel="Find project" placeholder="Find project" onChange={({detail}) => this.setState({projectQuery: detail.value})}/></div>}
                    <ul className="vd-choice-list">
                        {shown.map(p => {
                            const tag = this.budgetTag(p)
                            return <li key={p.project_id}><button type="button" className={`vd-choice${p.project_id === values.project_id ? ' vd-choice--active' : ''}`}
                                aria-current={p.project_id === values.project_id ? 'true' : undefined} onClick={() => this.setProject(p.project_id!)}>
                                <span className="vd-choice__row">
                                    <span className="vd-choice__title">{p.title}</span>
                                    {tag && <>{' '}<span className="vd-choice__tag" style={tag.warn ? {color: 'var(--warn)'} : undefined}>{tag.text}</span></>}
                                </span>
                                {p.description && <>{' '}<span className="vd-choice__desc">{p.description}</span></>}
                            </button></li>
                        })}
                    </ul>
                </>}
        </section>
    }

    needMeta(need: WorkNeed): string {
        const {prices, sharedSize, x64DiffPct, x64DiffRate} = this.state.needComparison
        const p = prices[need]
        if (!p) return ''
        const sizeNote = !sharedSize || p.vcpus !== sharedSize.vcpus || p.gib !== sharedSize.gib ? `${p.vcpus} vCPU · ${p.gib} GiB` : ''
        if (need === 'arm') {
            const otherRates = (['x64', 'gpu'] as WorkNeed[]).map(k => prices[k]?.rate).filter((r): r is number => r !== undefined)
            const cheapest = otherRates.length > 0 && otherRates.every(r => p.rate <= r)
            return [cheapest ? 'Lowest price' : '', sizeNote].filter(Boolean).join(' · ')
        }
        if (need === 'x64') {
            let diff = ''
            if (x64DiffPct !== undefined && x64DiffRate !== undefined) {
                if (x64DiffPct > 0) diff = `${x64DiffPct}% more than ARM (+${this.money(x64DiffRate)}/h)`
                else if (x64DiffPct < 0) diff = `${-x64DiffPct}% less than ARM`
                else diff = 'Same price as ARM'
            }
            return [diff, sizeNote].filter(Boolean).join(' · ')
        }
        return [p.gpuLabel ?? '', sizeNote].filter(Boolean).join(' · ')
    }

    renderNeedsStep() {
        const {stacks, stacksLoaded, workNeed, needComparison} = this.state
        const needs = availableNeeds(stacks)
        const {prices, sharedSize} = needComparison
        // the comparison reads a Linux stack for every answer that has one
        const linuxPrices = stacks.some(s => isWindows(s.base_os ?? '')) && needs.every(need => stacks.some(s => stackNeed(s) === need && !isWindows(s.base_os ?? '')))
        return <section className="vd-step" ref={this.stepRef} aria-label="What does your work need?">
            <div className="vd-step__head">
                <h3 tabIndex={-1} data-step-heading="true">What does your work need?</h3>
                {workNeed && <Button variant="inline-link" onClick={() => this.setState({editing: null})}>Keep current</Button>}
            </div>
            {!stacksLoaded ? this.renderSkeleton(3, 'Loading software')
                : <>
                    <ul className="vd-choice-list">
                        {needs.map(need => {
                            const copy = NEED_COPY[need]
                            const price = prices[need]
                            const meta = this.needMeta(need)
                            const active = workNeed === need
                            return <li key={need}>
                                <button type="button" className={`vd-choice${active ? ' vd-choice--active' : ''}`}
                                    aria-current={active ? 'true' : undefined} onClick={() => this.setNeed(need)}>
                                    <span className="vd-choice__row">
                                        <span className="vd-choice__title">{copy.title}</span>
                                        {price !== undefined && <>{' '}<Mono className="vd-size__rate">{this.money(price.rate)}/h</Mono></>}
                                    </span>
                                    <span className="vd-choice__desc">{copy.help}</span>
                                    {meta && <span className="vd-choice__meta">{meta}</span>}
                                </button>
                            </li>
                        })}
                    </ul>
                    {sharedSize && <div className="vd-launch__note">{linuxPrices ? 'Linux prices for' : 'Prices compare'} {sharedSize.vcpus} vCPU · {sharedSize.gib} GiB.{linuxPrices ? ' Windows costs more.' : ''}</div>}
                    {needs.includes('arm') && needs.includes('x64') && <div className="vd-launch__note">Not sure? Pick x64. Software built for Intel or AMD will not run on ARM.</div>}
                </>}
        </section>
    }

    renderSoftwareStep() {
        const {values, stacksLoaded, osFilter, stackQuery} = this.state
        const choices = this.softwareChoices()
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
        return <section className="vd-step" ref={this.stepRef} aria-label="Software">
            <div className="vd-step__head">
                <h3 tabIndex={-1} data-step-heading="true">Software</h3>
                {values.software_stack && <Button variant="inline-link" onClick={() => this.setState({editing: null})}>Keep current</Button>}
            </div>
            {!stacksLoaded ? this.renderSkeleton(4, 'Loading software')
                : choices.length === 0 ? <div className="vd-launch__note">No software is set up for this project. Ask your administrator.</div>
                : <>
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
                </>}
        </section>
    }

    renderSizeTile(type: any, opts: {detail?: boolean, label?: string} = {}) {
        const {detail = false, label} = opts
        const rate = this.rateOf(type.InstanceType), level = levelOf(type)
        const lead = detail ? <Mono>{type.InstanceType}</Mono> : (label || (hasGpu(type) ? gpuLead(type) : cpuMemFacts(type)))
        const showSpecs = !detail && (!!label || hasGpu(type))
        return {
            value: type.InstanceType,
            label: <span className="vd-size__head">
                <span className="vd-size__name">{lead}</span>
                {rate !== undefined && <Mono className="vd-size__rate">{this.money(rate)}/h</Mono>}
            </span>,
            description: <span className="vd-size__line">
                {detail ? <span className="vd-size__facts">{sizeFacts(type)}</span>
                    : <>
                        {showSpecs && <span className="vd-size__facts">{cpuMemFacts(type)}</span>}
                        <Mono className="vd-size__type">{type.InstanceType}</Mono>
                    </>}
                {warning(level) && <span className="vd-inline vd-size__level" style={{color: availabilityColor(level!)}}><AvailabilityBars level={level!}/>{AVAILABILITY_TEXT[level!]}</span>}
            </span>
        }
    }

    renderMachineStep(offered: any[]) {
        const {values, sizesLoading, showAll, family, typeQuery, minVcpus, minGib, errors, showOptions} = this.state
        const stack = this.getSoftwareStack(values.software_stack), selected = this.instanceTypesInfo[values.instance_type]
        const swap = selected && levelOf(selected) === 'unavailable' ? likeForLike(selected, offered) : undefined
        const hibernationAllowed = !!values.software_stack && HIBERNATION_OS.includes(values.base_os)
        const minStorage = this.getMinRootVolumeSizeInGB(stack, values.hibernate_instance, values.instance_type).value
        const sessionRule = this.sessionTypeRule(values), priced = offered.some(t => this.rateOf(t.InstanceType) !== undefined)
        const gpus = gpuNames(offered), need = this.need(offered), matches = need ? this.matches(offered, need) : []
        const few = this.state.allMatches || matches.findIndex(t => t.InstanceType === values.instance_type) >= MATCHES_SHOWN ? matches : matches.slice(0, MATCHES_SHOWN)
        const suggested = !need ? this.plainSizes(offered) : []
        const guidedItems = need
            ? few.map(t => this.renderSizeTile(t))
            : (() => {
                const items = [...suggested]
                if (selected && !items.some(s => s.type.InstanceType === selected.InstanceType)) {
                    const label = hasGpu(selected) ? gpuLead(selected) : cpuSizeLabel(selected, items.map(i => i.type))
                    items.unshift({type: selected, label, rate: this.rateOf(selected.InstanceType), level: levelOf(selected)})
                }
                return items.map(s => this.renderSizeTile(s.type, {label: s.label}))
            })()
        const gpuOptions: SelectProps.Option[] = [{value: '', label: 'Any GPU'}, ...gpus.map(g => ({value: g.name, label: g.label}))]
        const presentFamilies = FAMILIES.filter(f => offered.some(t => familyOf(t) === f.id))
        const q = typeQuery.trim().toLowerCase()
        const allFiltered = cheapestFirst(offered.filter(t => q ? `${t.InstanceType} ${sizeFacts(t)}`.toLowerCase().includes(q) : !family || familyOf(t) === family), t => this.rateOf(t))
        const set = (key: keyof Values) => ({detail}: {detail: {value: string}}) => this.update({[key]: detail.value} as Partial<Values>)

        return <section className="vd-step" ref={this.stepRef} aria-label="Machine">
            <div className="vd-step__head">
                <h3 tabIndex={-1} data-step-heading="true">{values.allow_custom_instance_type ? 'Custom machine' : showAll ? `All ${offered.length} types` : 'Machine'}</h3>
                {values.allow_custom_instance_type
                    ? <Button variant="inline-link" onClick={() => this.update({allow_custom_instance_type: false, instance_type: ''}, {}, () => this.loadSizes())}>Use stack sizes</Button>
                    : !sizesLoading && offered.length > 1 && <Button variant="inline-link" onClick={() => this.setState(s => ({showAll: !s.showAll, typeQuery: '', family: ''}))}>
                        {showAll ? 'Back to suggestions' : `All ${offered.length} types`}
                    </Button>}
            </div>
            {values.allow_custom_instance_type ? <FormField label="EC2 instance type" description="Enter any valid EC2 instance type" errorText={errors.instance_type}>
                <Input value={values.instance_type} placeholder="e.g. m8i.4xlarge" onChange={({detail}) => this.update({instance_type: detail.value})}/>
            </FormField>
            : sizesLoading ? this.renderSkeleton(3, 'Loading desktop sizes')
            : offered.length === 0 ? <div className="vd-launch__note">No sizes are allowed for this stack. Choose another software stack, or ask your administrator.</div>
            : showAll ? <div className="vd-launch__all">
                <div onKeyDown={blockEnter}><Input type="search" value={typeQuery} ariaLabel="Filter instance types" placeholder="Filter by type, e.g. r8i or g6" onChange={({detail}) => this.setState({typeQuery: detail.value})}/></div>
                {!q && presentFamilies.length > 1 && <div className="vd-filter-group" role="group" aria-label="Size family">
                    <button type="button" className="vd-chip-btn" aria-pressed={family === ''} onClick={() => this.setState({family: ''})}>All</button>
                    {presentFamilies.map(f => <button key={f.id} type="button" className="vd-chip-btn" aria-pressed={family === f.id} onClick={() => this.setState({family: f.id})}>{f.text}</button>)}
                </div>}
                {allFiltered.length === 0
                    ? <div className="vd-launch__note" role="status">No instance type matches "{typeQuery}". <Button variant="inline-link" onClick={() => this.setState({typeQuery: ''})}>Clear</Button></div>
                    : <div className="vd-size-list"><Tiles columns={1} value={values.instance_type || null} ariaLabel="Instance type"
                        onChange={({detail}) => this.update({instance_type: detail.value})} items={allFiltered.map(t => this.renderSizeTile(t, {detail: true}))}/></div>}
                <div className="vd-launch__note"><Mono>{offered.length}</Mono> {offered.length === 1 ? 'type' : 'types'} allowed for this stack{isWindows(values.base_os) ? ' · ARM types are hidden on Windows' : ''}</div>
            </div>
            : <>
                {offered.length > 1 && <div className="vd-launch__need" onKeyDown={blockEnter}>
                    <FormField label="Min vCPU"><Input value={minVcpus} inputMode="numeric" autoComplete={false} placeholder="Any" onChange={({detail}) => this.ask(offered, {minVcpus: detail.value})}/></FormField>
                    <FormField label="Min memory"><Input value={minGib} inputMode="decimal" autoComplete={false} placeholder="Any" suffix="GiB" onChange={({detail}) => this.ask(offered, {minGib: detail.value})}/></FormField>
                    {gpus.length > 1 && <FormField label="GPU"><Select selectedOption={gpuOptions.find(o => o.value === (need?.gpu ?? '')) ?? gpuOptions[0]}
                        options={gpuOptions} onChange={({detail}) => this.ask(offered, {gpu: detail.selectedOption.value ?? ''})}/></FormField>}
                </div>}
                {need && <div className="vd-launch__status" role="status">
                    <span>{matches.length === 0 ? 'No size for this stack has all of that.' : <><Mono>{matches.length}</Mono> {matches.length === 1 ? 'size matches' : 'sizes match'}, cheapest first</>}</span>
                    <Button variant="inline-link" onClick={() => this.ask(offered, {minVcpus: '', minGib: '', gpu: ''})}>Clear</Button>
                </div>}
                {guidedItems.length > 0 && <div className="vd-size-list"><Tiles columns={1} value={values.instance_type || null} ariaLabel="Desktop size"
                    onChange={({detail}) => this.update({instance_type: detail.value})} items={guidedItems}/></div>}
                {few.length < matches.length && <Button variant="inline-link" onClick={() => this.setState({allMatches: true})}>{`Show ${matches.length - few.length} more`}</Button>}
                {!priced && <div className="vd-launch__note">Hourly prices aren't available on this cluster yet.</div>}
            </>}
            {errors.instance_type && <div className="ui-field__error" role="alert">{errors.instance_type}</div>}
            {selected && levelOf(selected) === 'unavailable' && <div className="vd-launch__warn" role="status">
                {selected.InstanceType} is unavailable right now and will probably not start.
                {swap && <> <Button variant="inline-link" onClick={() => { this.setState({family: ''}); this.update({instance_type: swap.InstanceType}) }}>Switch to {swap.InstanceType}</Button>, same CPU and memory or more, available now.</>}
            </div>}
            <div className="vd-launch__section">
                <FormField label="Desktop name" errorText={errors.session_name}
                    description={this.state.nameEdited ? DESKTOP_NAME_RULE : `Auto-filled from ${this.props.isAdminView ? 'username' : 'your name'}, system and size. Type to replace.`}>
                    <Input value={values.session_name} placeholder="username-system-size" onChange={({detail}) => this.update({session_name: detail.value}, {nameEdited: true})}/>
                </FormField>
            </div>
            <div className="vd-launch__section">
                <div className="vd-opt-summary">
                    <span className="vd-opt-summary__text">
                        Storage <Mono>{values.root_storage_size || '0'} GiB</Mono> <span className="vd-quiet">(min {minStorage} GiB)</span>
                        {hibernationAllowed && <span className="vd-quiet">{values.hibernate_instance ? ' · Hibernate on' : ' · Hibernate off'}</span>}
                    </span>
                    <Button variant="inline-link" ariaExpanded={showOptions} onClick={() => this.setState(s => ({showOptions: !s.showOptions}))}>{showOptions ? 'Hide' : 'Adjust'}</Button>
                </div>
                {showOptions && <div className="vd-opt-body">
                    <div onKeyDown={blockEnter}><FormField label="Storage (GiB)" description={`At least ${minStorage} GiB${values.hibernate_instance ? ' with hibernation' : ' for this stack'}.`} errorText={errors.root_storage_size}>
                        <Input value={values.root_storage_size} inputMode="numeric" onChange={({detail}) => this.update({root_storage_size: detail.value}, {storageEdited: true}, () => {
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
                                onChange={({detail}) => this.update({allow_custom_instance_type: detail.checked, instance_type: ''}, {}, () => this.loadSizes())}>Use any EC2 instance type</Toggle>}
                            {sessionRule.locked
                                ? <div className="vd-launch__note">Session type: <strong>{values.dcv_session_type === 'CONSOLE' ? 'Console' : 'Virtual'}</strong> ({sessionRule.reason})</div>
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
                </div>}
            </div>
        </section>
    }

    renderFooter() {
        const {values, submitting, editing} = this.state, blocker = this.blocker(values)
        const typeName = !editing ? values.instance_type.trim() : '', selected = typeName ? this.instanceTypesInfo[typeName] : undefined
        const level = selected ? levelOf(selected) : undefined, rate = typeName ? this.rateOf(typeName) : undefined
        return <div className="vd-launch__foot">
            {typeName && <div className="vd-launch__receipt">
                <div className="vd-launch__machine">
                    <Mono className="vd-launch__machine-type">{typeName}</Mono>
                    {selected && <span className="vd-quiet vd-launch__machine-specs">{sizeFacts(selected, false)}</span>}
                    {warning(level) && <span className="vd-inline vd-size__level" style={{color: availabilityColor(level!)}}><AvailabilityBars level={level!}/>{AVAILABILITY_TEXT[level!]}</span>}
                    {!warning(level) && values.hibernate_instance && <span className="vd-quiet">Hibernation on · size can't change later</span>}
                </div>
                {rate !== undefined && <div className="vd-launch__cost">
                    <span className="vd-launch__total-line">
                        <Mono className="vd-launch__total">{this.money(rate * WORKDAY_HOURS)}</Mono>
                        <span className="vd-launch__cost-unit">{WORKDAY_HOURS}-hour day</span>
                    </span>
                    <span className="vd-launch__cost-sub"><Mono>{this.money(rate)}/h</Mono></span>
                </div>}
            </div>}
            {blocker && !submitting && <div className="vd-launch__missing" id="vd-launch-missing" role="status">{blocker}</div>}
            <Button variant="primary" formAction="submit" fullWidth disabled={!!blocker && !submitting} loading={submitting}
                loadingText="Requesting your desktop. This can take up to a minute.">Launch desktop</Button>
        </div>
    }

    render() {
        if (!this.state.open) return null
        const {values, submitting, announcement} = this.state, projects = this.availableProjects()
        const offered = offeredSizes(this.state.sizes, values.base_os, this.props.deniedInstanceTypes), step = this.activeStep()
        return <>
            <div className="vd-launch__scrim" aria-hidden="true" onClick={() => !submitting && this.hideForm()}/>
            <aside className="vd-launch" aria-label="New desktop" onKeyDown={event => { if (event.key === 'Escape' && !submitting) this.hideForm() }}>
                <form onSubmit={this.handleSubmit} noValidate>
                    <Form errorText={this.state.error || undefined}
                        header={<div className="vd-launch__head"><h2>New desktop</h2><Button variant="icon" iconName="close" ariaLabel="Close new desktop" onClick={() => this.hideForm()}/></div>}
                        actions={this.renderFooter()}>
                        <div className="vd-launch__body">
                            {this.renderLedger(step, projects)}
                            {step === 'user' && this.renderUserStep()}
                            {step === 'project' && this.renderProjectStep(projects)}
                            {step === 'needs' && this.renderNeedsStep()}
                            {step === 'software' && this.renderSoftwareStep()}
                            {step === 'machine' && this.renderMachineStep(offered)}
                            <div className="ui-sr-only" role="status" aria-live="polite">{announcement}</div>
                        </div>
                    </Form>
                </form>
            </aside>
        </>
    }
}

export default VirtualDesktopCreateSessionForm
