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

// The docked launch panel ("New desktop"): stack, then a few plain sizes (Small to X-Large) with
// price and availability, one of them preselected, the project budget and a
// workday estimate. Every allowed instance type stays one disclosure away. Sizes come only from
// VirtualDesktopUtils.ListAllowedInstanceTypes; the cluster deny list is applied again here. Rates
// are the list rates MyCosts.GetInstanceTypeRates prices a desktop hour with, else this person's
// recorded rate for the size.
import React, {Component} from "react";
import {DESKTOP_NAME_PATTERN, DESKTOP_NAME_RULE} from "../../../common/form-patterns";
import {Project, SocaMemory, SocaUserInputChoice, User, VirtualDesktopArchitecture, VirtualDesktopBaseOS, VirtualDesktopGPU, VirtualDesktopSessionType, VirtualDesktopSoftwareStack} from "../../../client/data-model";
import Utils from "../../../common/utils";
import {AppContext} from "../../../common";
import {Constants} from "../../../common/constants";
import {listAllUsersInGroups} from "../../../common/paging";
import {AvailabilityBars, availabilityColor, levelOf, likeForLike} from "../../../components/availability/availability";
import {Autosuggest, Button, ExpandableSection, Form, FormField, Input, Link, Mono, SegmentedControl, Select, SelectProps, SpaceBetween, Spinner, Tiles, Toggle} from "../../../ui";
import {DesktopCosts, formatMoney, rateKey} from "../desktop-costs";
import {cheapestFirst, gpuNames, hasGpu, PlainSize, plainSizes, SizeNeed, sizesFor} from "../desktop-sizes";
import {AvailabilityLevel} from "../../../components/availability/levels";

export interface VirtualDesktopCreateSessionFormProps {
    projects?: Project[]
    // the names this person's desktops already have: the automatic name adds a number rather than repeat one
    takenNames?: string[]
    maxRootVolumeMemory: number
    isAdminView?: boolean
    // the page could not load this person's projects, which is not the same as them having none
    projectsLoadFailed?: boolean
    // cluster deny list (dcv_session.instance_types.deny): names with a dot, families without
    deniedInstanceTypes?: string[]
    // $/h by size from recorded sessions; no rate means no price is shown
    costs?: DesktopCosts
    onSubmit: (session_name: string, username: string, project_id: string, base_os: VirtualDesktopBaseOS, software_stack_id: string, session_type: VirtualDesktopSessionType, instance_type: string, storage_size: number, hibernation_enabled: boolean, vpc_subnet_id: string, admin_custom_instance_type?: boolean) => Promise<boolean>
    onDismiss: () => void
}

type Family = 'gpu' | 'compute' | 'memory'
const FAMILIES: { id: Family, text: string }[] = [{id: 'gpu', text: 'GPU'}, {id: 'compute', text: 'Compute'}, {id: 'memory', text: 'Memory'}]
const HIBERNATION_OS = ['windows2019', 'windows2022', 'windows2025', 'amazonlinux2023', 'rhel8', 'rhel9', 'rocky8', 'rocky9', 'ubuntu2204']
const G4AD_OS = ['windows2019', 'windows2022', 'rocky8', 'rocky9']
const WORKDAY_HOURS = 8
// the longest name DESKTOP_NAME_PATTERN allows
const MAX_NAME = 64
// matching sizes listed before "Show more"
const MATCHES_SHOWN = 4
// the most sizes MyCosts.GetInstanceTypeRates prices in one call
const RATES_PER_CALL = 200
const isWindows = (baseOs: string) => baseOs.startsWith('windows')
const AVAILABILITY_TEXT = {available: 'available', limited: 'scarce, may wait', unavailable: 'unavailable'}
// availability shows only when it is a warning: most sizes have no reading, so a lone "available" reads as the odd one out
const warning = (level?: string) => level === 'limited' || level === 'unavailable'

interface Values {
    session_name: string
    user_name: string
    project_id: string
    base_os: string
    software_stack: string
    instance_type: string
    root_storage_size: string
    hibernate_instance: boolean
    advanced_options: boolean
    allow_custom_instance_type: boolean
    dcv_session_type: VirtualDesktopSessionType
    vpc_subnet_id: string
}

export interface VirtualDesktopCreateSessionFormState {
    open: boolean
    submitting: boolean
    error: string
    values: Values
    // the person typed in the name field: from then on the name is theirs, even when they clear it
    nameEdited: boolean
    errors: { [k: string]: string }
    users: User[]
    // projects for the chosen user (admin); undefined means props.projects
    userProjects?: Project[]
    budgetProject?: Project
    osChoices: SocaUserInputChoice[]
    // a project was chosen and what it offers has been read: an empty list now means it offers nothing
    osChoicesLoaded: boolean
    softwareStacksByOS: { [os: string]: VirtualDesktopSoftwareStack[] }
    sizes: any[]
    sizesLoading: boolean
    family: Family
    // list $/h by size from the cost service; empty when it could not price them
    rates: Map<string, number | undefined>
    // every allowed instance type, not just the plain sizes
    showAll: boolean
    // what the desktop needs, as typed; gpu is '' for any the stack offers
    minVcpus: string
    minGib: string
    gpu: string
    // every size that has it, not just the first few
    allMatches: boolean
}

const isGraviton = (t: any) => {
    const archs: string[] = t?.ProcessorInfo?.SupportedArchitectures ?? []
    return archs.includes('arm64') && !archs.includes('x86_64')
}
// memory-optimised sizes carry 8 GiB or more per vCPU (r, x, z); the ratio decides, not the family name
const familyOf = (t: any): Family => hasGpu(t) ? 'gpu'
    : (t?.MemoryInfo?.SizeInMiB ?? 0) / Math.max(1, t?.VCpuInfo?.DefaultVCpus ?? 1) >= 8192 ? 'memory' : 'compute'

/** A size is denied by its exact name or by its family. Deny beats every allow, user exceptions included. */
export function isDenied(instanceType: string, deny: string[] | undefined): boolean {
    return !!deny?.length && (deny.includes(instanceType) || deny.includes(instanceType.split('.')[0]))
}

/** The sizes the panel offers: the allowed listing, less denied sizes, less Graviton on Windows. */
export function offeredSizes(listing: any[], baseOs: string, deny?: string[]): any[] {
    const windows = baseOs.includes('windows')
    return listing.filter(t => !isDenied(t.InstanceType, deny) && !(windows && isGraviton(t)))
}

const gib = (mib: number) => `${Utils.asNumber(mib / 1024)} GiB`

function sizeFacts(t: any, detail = true): string {
    const gpus: any[] = t?.GpuInfo?.Gpus ?? []
    const gpu = gpus.map(g => `${g.Count > 1 ? `${g.Count}× ` : ''}${g.Name ?? g.Manufacturer}${g.MemoryInfo?.SizeInMiB ? ` ${Math.round(g.MemoryInfo.SizeInMiB / 1024)} GB` : ''}`)
    return [`${t?.VCpuInfo?.DefaultVCpus} vCPU`, gib(t?.MemoryInfo?.SizeInMiB ?? 0), ...gpu,
        ...(detail && isGraviton(t) ? ['Graviton'] : []), ...(detail && t?.CurrentGeneration === false ? ['previous generation'] : [])].join(' · ')
}

class VirtualDesktopCreateSessionForm extends Component<VirtualDesktopCreateSessionFormProps, VirtualDesktopCreateSessionFormState> {
    // the size listing as returned, by type, for RAM, architecture and GPU lookups
    instanceTypesInfo: { [k: string]: any } = {}
    sizeRequest = 0
    // size listings by stack and hibernation, asked for before the stack is picked so the sizes are there when it is
    listings = new Map<string, Promise<any[]>>()
    // list $/h read so far, per OS family; a size without a price is kept as undefined so it is not asked for again
    prices: { [family: string]: Promise<Map<string, number | undefined>> } = {}
    mounted = false
    // the user whose projects are listed (admin)
    loadedUser?: string

    constructor(props: VirtualDesktopCreateSessionFormProps) {
        super(props)
        this.state = {
            open: false,
            submitting: false,
            error: '',
            values: this.initialValues(),
            nameEdited: false,
            errors: {},
            users: [],
            osChoices: [],
            osChoicesLoaded: false,
            softwareStacksByOS: {},
            sizes: [],
            sizesLoading: false,
            family: 'compute',
            rates: new Map(),
            showAll: false,
            minVcpus: '',
            minGib: '',
            gpu: '',
            allMatches: false
        }
    }

    initialValues(): Values {
        return {
            session_name: '', user_name: '', project_id: '', base_os: '', software_stack: '', instance_type: '',
            root_storage_size: '10', hibernate_instance: false, advanced_options: false, allow_custom_instance_type: false,
            dcv_session_type: 'VIRTUAL', vpc_subnet_id: ''
        }
    }

    clients() {
        return AppContext.get().client()
    }

    componentDidMount() {
        this.mounted = true
        if (!this.props.isAdminView) {
            return
        }
        const groups: string[] = [Utils.getUserGroupName(Utils.getModuleId(Constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER)), Utils.getAdministratorGroup(Utils.getModuleId(Constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER))]
        listAllUsersInGroups(request => this.clients().auth().listUsersInGroup(request), groups)
            .then(users => this.mounted && this.setState({users}))
            .catch(this.loadFailed('The list of users'))
    }

    componentWillUnmount() {
        this.mounted = false
    }

    // --- the API the pages use ------------------------------------------------------------------
    showModal() {
        this.setState({open: true, error: this.props.projectsLoadFailed ? this.projectsEmptyLabel() : ''}, () => {
            // one project means no choice to make, and the operating systems load from it
            if (this.props.projects?.length === 1) {
                this.setProject(this.props.projects[0].project_id!)
            }
        })
    }

    hideForm() {
        this.setState({open: false}, () => this.props.onDismiss())
    }

    setError(_errorCode: string, message: string) {
        this.setState({error: message})
    }

    // an empty list after a failed request would read as nothing being available
    loadFailed = (what: string) => () => {
        if (this.mounted) this.setState({error: `${what} could not be loaded. Close this form and try again.`, sizesLoading: false})
    }

    projectsEmptyLabel(): string {
        if (this.props.projectsLoadFailed) {
            return 'Your projects could not be loaded. Close this form and try again.'
        }
        if (this.props.isAdminView) {
            return 'Choose a user who is in a project.'
        }
        return "You aren't in a project yet. Ask your administrator to add you."
    }

    // --- software ---------------------------------------------------------------------------------
    compare_software_stacks = (a: VirtualDesktopSoftwareStack, b: VirtualDesktopSoftwareStack): number => {
        if (a === undefined && b === undefined) return 0
        if (a === undefined || a.architecture === undefined) return -1
        if (b === undefined || b.architecture === undefined) return 1
        if (a.architecture === b.architecture) {
            if (a.gpu === b.gpu) {
                if (a.name === undefined) return 1
                if (b.name === undefined) return -1
                return a.name.toLowerCase().localeCompare(b.name.toLowerCase(), undefined, {numeric: true})
            }
            for (const gpu of ['NO_GPU', 'NVIDIA', 'AMD']) {
                if (a.gpu === gpu) return -1
                if (b.gpu === gpu) return 1
            }
            return 1
        }
        for (const arch of ['x86_64', 'arm64']) {
            if (a.architecture === arch) return -1
            if (b.architecture === arch) return 1
        }
        return 1
    }

    generateSoftwareStackListing(softwareStacks: VirtualDesktopSoftwareStack[] | undefined): SocaUserInputChoice[] {
        const enabled = softwareStacks?.filter(stack => stack.enabled === true) ?? []
        enabled.sort(this.compare_software_stacks)
        return enabled.map(stack => ({
            title: stack.description,
            description: [stack.gpu && stack.gpu !== 'NO_GPU' ? `${stack.name} · ${stack.gpu} GPU` : stack.name, stack.expiry_warning].filter(Boolean).join(' – '),
            value: stack.stack_id
        }))
    }

    getSoftwareStack(stack_id: string, base_os = this.state.values.base_os): VirtualDesktopSoftwareStack | undefined {
        const stack = this.state.softwareStacksByOS[base_os]?.find(s => s.stack_id === stack_id)
        if (!stack) return undefined
        // only the fields the size filter reads
        return {
            stack_id: stack.stack_id, base_os: stack.base_os, name: stack.name, description: stack.description, ami_id: stack.ami_id,
            architecture: stack.architecture, gpu: stack.gpu, min_storage: stack.min_storage, min_ram: stack.min_ram,
            allowed_instance_types: stack.allowed_instance_types,
        }
    }

    // --- size facts -------------------------------------------------------------------------------
    getInstanceArch(instance_type: string): VirtualDesktopArchitecture | undefined {
        const archs: string[] = this.instanceTypesInfo[instance_type]?.ProcessorInfo?.SupportedArchitectures ?? []
        return archs.includes('x86_64') ? 'x86_64' : archs.includes('arm64') ? 'arm64' : undefined
    }

    getInstanceGPU(instance_type: string): VirtualDesktopGPU {
        const makers = (this.instanceTypesInfo[instance_type]?.GpuInfo?.Gpus ?? []).map((g: any) => g.Manufacturer)
        return makers.includes('AMD') ? 'AMD' : makers.includes('NVIDIA') ? 'NVIDIA' : 'NO_GPU'
    }

    getMinRootVolumeSizeInGB(softwareStack: VirtualDesktopSoftwareStack | undefined, isHibernationEnabled: boolean, instanceTypeName: string): SocaMemory {
        const min: SocaMemory = {unit: softwareStack?.min_storage?.unit ?? 'gb', value: softwareStack?.min_storage?.value ?? 0}
        const mib = this.instanceTypesInfo[instanceTypeName]?.MemoryInfo?.SizeInMiB
        if (isHibernationEnabled && instanceTypeName && mib) {
            min.value = Math.ceil(min.value + (mib / 1024) * 1.3)
        }
        return min
    }

    /** Session types for the chosen OS and size: arm64 or Wayland is Virtual only; Windows or an AMD GPU is Console only. */
    sessionTypeRule(values: Values): { choices: VirtualDesktopSessionType[], locked: boolean } {
        if (!values.base_os || !values.instance_type) return {choices: ['VIRTUAL', 'CONSOLE'], locked: false}
        if (this.getInstanceArch(values.instance_type) === 'arm64' || Utils.isWaylandDesktop(values.base_os)) return {choices: ['VIRTUAL'], locked: true}
        // https://docs.aws.amazon.com/dcv/latest/adminguide/servers.html - AMD GPU, Windows support Console sessions only
        if (values.base_os.includes('windows') || this.getInstanceGPU(values.instance_type) === 'AMD') return {choices: ['CONSOLE'], locked: true}
        return {choices: ['CONSOLE', 'VIRTUAL'], locked: false}
    }

    /** The name a desktop gets when nobody types one: owner, system and size, as far as they are chosen. */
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

    // --- cascades ---------------------------------------------------------------------------------
    /** Applies a change, then the follow-ups: storage raised to the minimum, session type re-derived. */
    update(change: Partial<Values>, extra: Partial<VirtualDesktopCreateSessionFormState> = {}, after?: () => void) {
        this.setState(state => {
            const values = {...state.values, ...change}
            const rule = this.sessionTypeRule(values)
            if (!rule.choices.includes(values.dcv_session_type) || ('base_os' in change || 'instance_type' in change)) {
                values.dcv_session_type = rule.choices.includes('VIRTUAL') ? 'VIRTUAL' : rule.choices[0]
            }
            // raised to the minimum when what sets it changes; typing below it shows an error instead
            if ('software_stack' in change || 'instance_type' in change || 'hibernate_instance' in change) {
                const stack = state.softwareStacksByOS[values.base_os]?.find(s => s.stack_id === values.software_stack)
                const min = this.getMinRootVolumeSizeInGB(stack, values.hibernate_instance, values.instance_type).value
                if (Utils.asNumber(values.root_storage_size, 0) < min) {
                    values.root_storage_size = String(min)
                }
            }
            if (!(extra.nameEdited ?? state.nameEdited)) values.session_name = this.automaticName(values)
            const errors = {...state.errors}
            Object.keys(change).forEach(key => delete errors[key])
            delete errors.root_storage_size
            return {...state, ...extra, values, errors}
        }, after)
    }

    setUser(user_name: string) {
        if (user_name === this.loadedUser) return
        this.loadedUser = user_name
        this.update({user_name, project_id: '', base_os: '', software_stack: '', instance_type: '', hibernate_instance: false},
            {userProjects: [], budgetProject: undefined, osChoices: [], osChoicesLoaded: false, sizes: []})
        this.clients().projects().getUserProjects({username: user_name || AppContext.get().auth().getUsername()})
            .then(result => this.mounted && this.state.values.user_name === user_name && this.setState({userProjects: result.projects ?? []}))
            .catch(this.loadFailed("This person's projects"))
    }

    setProject(project_id: string) {
        this.update({project_id, base_os: '', software_stack: '', instance_type: '', hibernate_instance: false},
            {osChoices: [], osChoicesLoaded: false, sizes: [], budgetProject: undefined})
        this.loadOsChoices(project_id)
        // the budget is extra: a project the caller can't read, or one without a budget, shows no line
        this.clients().projects().getProject({project_id})
            .then(result => this.mounted && this.state.values.project_id === project_id && this.setState({budgetProject: result.project}))
            .catch(() => undefined)
    }

    setOs(base_os: string) {
        this.update({base_os, software_stack: '', instance_type: '', hibernate_instance: false}, {sizes: []}, () => this.prefetchSizes(base_os))
    }

    setStack(software_stack: string) {
        this.update({software_stack, instance_type: ''}, {sizes: []}, () => this.loadSizes())
    }

    setHibernate(hibernate_instance: boolean) {
        this.update({hibernate_instance, instance_type: ''}, {}, () => this.loadSizes())
    }

    /** OSes with an enabled stack for the project, with the stacks cached per OS. */
    loadOsChoices(project_id: string) {
        const vdc = this.clients().virtualDesktop()
        this.clients().virtualDesktopUtils().listSupportedOS({}).then(osResult =>
            vdc.listSoftwareStacks({disabled_also: false, project_id, paginator: {page_size: 100}}).then(stackResult => {
                const byOs: { [os: string]: VirtualDesktopSoftwareStack[] } = {}
                stackResult.listing?.filter(stack => stack.enabled === true && stack.base_os).forEach(stack => {
                    (byOs[stack.base_os!] ??= []).push(stack)
                })
                const osChoices = (osResult.listing ?? []).filter(os => byOs[os]).map(os => ({title: Utils.getOsTitle(os), value: os}))
                if (this.mounted && this.state.values.project_id === project_id) {
                    this.setState({osChoices, softwareStacksByOS: byOs, osChoicesLoaded: true}, () => {
                        // every Linux shares one price list and Windows has its own: one of each reads most prices early
                        const offered = osChoices.map(choice => String(choice.value))
                        const early = [offered.find(os => !isWindows(os)), offered.find(isWindows)]
                        early.forEach(os => os && this.prefetchSizes(os, 1))
                    })
                }
            })
        ).catch(this.loadFailed('The operating systems'))
    }

    /** The allowed sizes for a stack, asked for once while the panel is open; a failed request is asked again. */
    listSizes(stack: VirtualDesktopSoftwareStack, hibernation_support: boolean): Promise<any[]> {
        const key = `${stack.stack_id}|${hibernation_support}`
        let listing = this.listings.get(key)
        if (!listing) {
            listing = this.clients().virtualDesktopUtils().listAllowedInstanceTypes({hibernation_support, software_stack: stack}).then(result => result.listing ?? [])
            this.listings.set(key, listing)
            listing.catch(() => this.listings.delete(key))
        }
        return listing
    }

    /** List prices for these sizes. One request at a time per OS family, and only for sizes not read yet. Never fails: prices are extra. */
    readPrices(base_os: string, types: string[]): Promise<Map<string, number | undefined>> {
        const family = isWindows(base_os) ? 'windows' : 'linux'
        const read = async (known: Map<string, number | undefined>) => {
            const missing = types.filter(type => !known.has(type))
            for (let i = 0; i < missing.length; i += RATES_PER_CALL) {
                const instance_types = missing.slice(i, i + RATES_PER_CALL)
                try {
                    const rates = (await this.clients().myCosts().getInstanceTypeRates({instance_types, base_os})).rates ?? {}
                    instance_types.forEach(type => known.set(type, Number.isFinite(rates[type]) && rates[type] > 0 ? rates[type] : undefined))
                } catch {
                    // sizes still show, and launch, without a price; the next read asks again
                }
            }
            return known
        }
        return this.prices[family] = (this.prices[family] ?? Promise.resolve(new Map<string, number | undefined>())).then(read)
    }

    /** Reads an OS's sizes and prices before a stack is picked. A failure here is silent: picking the stack asks again and says so. */
    prefetchSizes(base_os: string, stacks?: number) {
        const enabled = (this.state.softwareStacksByOS[base_os] ?? []).slice(0, stacks)
        enabled.forEach(({stack_id}) => {
            this.listSizes(this.getSoftwareStack(stack_id!, base_os)!, false)
                .then(listing => this.mounted ? this.readPrices(base_os, listing.map(t => t.InstanceType)) : undefined)
                .catch(() => undefined)
        })
    }

    /** Sizes from ListAllowedInstanceTypes for the chosen stack and hibernation, exactly as the server allows them. */
    loadSizes() {
        const {base_os, software_stack, hibernate_instance, allow_custom_instance_type} = this.state.values
        const stack = this.getSoftwareStack(software_stack)
        if (!stack || !base_os || allow_custom_instance_type) {
            return
        }
        const request = ++this.sizeRequest
        this.setState({sizesLoading: true})
        this.listSizes(stack, hibernate_instance).then(listing =>
            this.readPrices(base_os, listing.map(t => t.InstanceType)).then(rates => ({listing, rates}))
        ).then(({listing, rates}) => {
            if (!this.mounted || request !== this.sizeRequest) return
            this.instanceTypesInfo = Object.fromEntries(listing.map(t => [t.InstanceType, t]))
            // g4ad sizes run only on these operating systems
            const sizes = listing.filter(t => t.InstanceType.split('.')[0] !== 'g4ad' || G4AD_OS.includes(base_os))
            const offered = offeredSizes(sizes, base_os, this.props.deniedInstanceTypes)
            const wanted: Family = this.wantsGpu() ? 'gpu' : 'compute'
            const present = FAMILIES.map(f => f.id).filter(id => offered.some(t => familyOf(t) === id))
            this.setState({sizes, rates, sizesLoading: false, family: present.includes(wanted) ? wanted : present[0] ?? wanted}, () => {
                if (!this.state.values.instance_type) this.selectSuggested(offered)
            })
        }).catch(this.loadFailed('The desktop sizes'))
    }

    // --- validation and submit --------------------------------------------------------------------
    validate(values: Values): { [k: string]: string } {
        const errors: { [k: string]: string } = {}
        const required = (key: keyof Values, title: string) => {
            if (Utils.isEmpty(String(values[key] ?? '').trim())) errors[key] = `${title} is required.`
        }
        required('session_name', 'Desktop name')
        if (!errors.session_name && !new RegExp(DESKTOP_NAME_PATTERN).test(values.session_name)) {
            errors.session_name = DESKTOP_NAME_RULE
        }
        if (this.props.isAdminView) required('user_name', 'User')
        required('project_id', 'Project')
        required('base_os', 'Operating system')
        required('software_stack', 'Software')
        if (values.base_os && values.software_stack) required('instance_type', 'Desktop size')
        const storage = this.storageError(values)
        if (storage) errors.root_storage_size = storage
        return errors
    }

    /** What still stops a launch, as the footer says it: the first gap, or undefined when it can go. The name comes late: it fills itself in from the rest. */
    blocker(values: Values): string | undefined {
        const errors = this.validate(values)
        const ask: [keyof Values, string][] = [['user_name', 'Choose a user'], ['project_id', 'Choose a project'], ['base_os', 'Choose an operating system'],
            ['software_stack', 'Choose a software stack'], ['instance_type', 'Choose a size'], ['session_name', 'Name the desktop'], ['root_storage_size', '']]
        for (const [key, missing] of ask) {
            const error = errors[key]
            // an empty field asks for it; a filled one that breaks a rule says the rule
            if (error) return error.endsWith(' is required.') && missing ? missing : error
        }
        return undefined
    }

    storageError(values: Values): string | undefined {
        const text = values.root_storage_size.trim()
        if (!text) return 'Storage (GB) is required.'
        const value = Number(text)
        if (!Number.isInteger(value)) return 'Storage (GB) must be a whole number.'
        const max = this.props.maxRootVolumeMemory
        if (max && value > max) return `Storage (GB) must be less than or equal to ${max}.`
        const stack = this.getSoftwareStack(values.software_stack)
        const min = this.getMinRootVolumeSizeInGB(stack, values.hibernate_instance, values.instance_type)
        if (value < min.value) return `Storage size must be greater than or equal to: ${Utils.getFormattedMemory(min)}`
        return undefined
    }

    handleSubmit = (event?: React.FormEvent) => {
        event?.preventDefault()
        if (this.state.submitting) return
        const values = this.state.values
        const errors = this.validate(values)
        this.setState({errors, error: ''})
        if (Object.keys(errors).length > 0) return
        this.setState({submitting: true})
        // pass the admin custom-type flag only when an admin turned it on
        const custom = !!this.props.isAdminView && values.allow_custom_instance_type
        return Promise.resolve()
            .then(() => this.props.onSubmit(values.session_name, values.user_name, values.project_id, values.base_os as VirtualDesktopBaseOS, values.software_stack,
                values.dcv_session_type, values.instance_type.trim(), Utils.asNumber(values.root_storage_size, 10), values.hibernate_instance, values.vpc_subnet_id, custom))
            .catch(error => {
                this.setError(error?.errorCode, error?.message ?? 'The desktop could not be launched.')
                return false
            })
            .finally(() => this.mounted && this.setState({submitting: false}))
    }

    // --- render -----------------------------------------------------------------------------------
    renderSelect(key: keyof Values, label: string, choices: SocaUserInputChoice[], empty: string, onChange: (value: string) => void, description?: string) {
        const options: SelectProps.Option[] = choices.map(c => ({value: String(c.value), label: c.title, description: c.description}))
        const selected = options.find(o => o.value === this.state.values[key]) ?? null
        return <FormField label={label} description={description} errorText={this.state.errors[key]}>
            <Select selectedOption={selected} options={options} empty={empty} placeholder="Choose" onChange={({detail}) => onChange(detail.selectedOption.value ?? '')}/>
        </FormField>
    }

    rateOf(instanceType: string): number | undefined {
        return this.state.rates.get(instanceType) ?? this.props.costs?.rates.get(rateKey(instanceType, this.state.values.base_os))
    }

    wantsGpu(): boolean {
        const gpu = this.getSoftwareStack(this.state.values.software_stack)?.gpu
        return !!gpu && gpu !== 'NO_GPU'
    }

    /** What the desktop needs, or undefined when nothing was asked for and the plain sizes show. */
    need(offered: any[]): SizeNeed | undefined {
        const {minVcpus, minGib, gpu} = this.state
        const atLeast = (typed: string) => Math.max(0, Number(typed) || 0)
        // a GPU chosen for another stack counts only where this one offers it
        const need = {vcpus: atLeast(minVcpus), gib: atLeast(minGib), gpu: gpuNames(offered).some(({name}) => name === gpu) ? gpu : ''}
        return need.vcpus > 0 || need.gib > 0 || need.gpu ? need : undefined
    }

    matches(offered: any[], need: SizeNeed): any[] {
        return sizesFor(offered, need, type => this.rateOf(type))
    }

    /** Picks the cheapest size that has what was asked for, or without a request the plain size to start on. */
    selectSuggested(offered: any[]) {
        const need = this.need(offered)
        const type = need ? this.matches(offered, need).find(t => levelOf(t) !== 'unavailable')
            : this.plainSizes(offered).find(size => size.preselected)?.type
        this.update({instance_type: type?.InstanceType ?? ''})
    }

    ask(offered: any[], change: Partial<Pick<VirtualDesktopCreateSessionFormState, 'minVcpus' | 'minGib' | 'gpu'>>) {
        this.setState(state => ({...state, ...change, allMatches: false}), () => this.selectSuggested(offered))
    }

    plainSizes(offered: any[]): PlainSize[] {
        return plainSizes(offered, type => this.rateOf(type), this.wantsGpu())
    }

    money(amount: number): string {
        return formatMoney(amount, this.props.costs?.currency ?? 'USD')
    }

    renderBudget() {
        const project = this.state.budgetProject
        const budget = project?.budget
        if (!project?.enable_budgets || !budget?.budget_limit || budget.is_missing) return null
        const limit = budget.budget_limit.amount
        const left = limit - (budget.actual_spend?.amount ?? 0)
        const amount = (value: number) => Utils.getFormattedAmount({amount: value, unit: budget.budget_limit?.unit})
        // figures in mono, the words around them in the sans
        return <div className="vd-launch__note" data-testid="launch-budget">
            {left < 0
                ? <span style={{color: 'var(--warn)'}}>Over budget by <Mono>{amount(-left)}</Mono> of <Mono>{amount(limit)}</Mono></span>
                : <><Mono>{amount(left)}</Mono> of <Mono>{amount(limit)}</Mono> left</>}
        </div>
    }

    renderSizes(offered: any[]) {
        const {values, sizesLoading} = this.state
        if (values.allow_custom_instance_type) {
            return <FormField label="Desktop size" description="Enter any valid EC2 instance type" errorText={this.state.errors.instance_type}>
                <Input value={values.instance_type} onChange={({detail}) => this.update({instance_type: detail.value})}/>
            </FormField>
        }
        if (sizesLoading) {
            return <Spinner ariaLabel="Loading desktop sizes"/>
        }
        const need = this.need(offered)
        const matches = need ? this.matches(offered, need) : []
        // the first few matches, or all of them once asked for or once a later one is the choice
        const few = this.state.allMatches || matches.findIndex(t => t.InstanceType === values.instance_type) >= MATCHES_SHOWN ? matches : matches.slice(0, MATCHES_SHOWN)
        const plain: {name: string, type: any, rate?: number, level?: AvailabilityLevel}[] = need
            ? few.map(type => ({name: sizeFacts(type, false), type, rate: this.rateOf(type.InstanceType), level: levelOf(type)}))
            : this.plainSizes(offered)
        const selected = this.instanceTypesInfo[values.instance_type]
        const swap = selected && levelOf(selected) === 'unavailable' ? likeForLike(selected, offered) : undefined
        // a type picked from the full list that is not one of the plain sizes keeps the list open, so the choice stays in view
        const showAll = this.state.showAll || (!!values.instance_type && !plain.some(size => size.type.InstanceType === values.instance_type))
        const priced = offered.some(t => this.rateOf(t.InstanceType) !== undefined)
        return <fieldset className="vd-launch__sizes">
            <legend className="ui-field__label">Desktop size</legend>
            {offered.length === 0
                ? <div className="vd-launch__note">No sizes to show. Choose your software first, or ask your administrator.</div>
                : <>
                    {this.renderNeed(offered)}
                    {need && <div className="vd-launch__note" role="status">{matches.length === 0
                        ? 'No size for this stack has all of that. Ask for less, or choose another software stack.'
                        : <><Mono>{matches.length}</Mono> {matches.length === 1 ? 'size has' : 'sizes have'} what you need, cheapest first</>}</div>}
                    {plain.length > 0 && <div className="vd-size-list"><Tiles columns={1} value={plain.some(size => size.type.InstanceType === values.instance_type) ? values.instance_type : null} ariaLabel="Desktop size"
                        onChange={({detail}) => this.update({instance_type: detail.value})}
                        items={plain.map(size => ({
                            value: size.type.InstanceType,
                            label: <span className="vd-size__head">
                                <span className="vd-size__name">{size.name}</span>
                                {size.rate !== undefined && <Mono className="vd-size__rate">{this.money(size.rate)}/h</Mono>}
                            </span>,
                            // the instance type is not hidden: it is what the size runs on, set as data beside the facts
                            description: <span className="vd-size__line">
                                {!need && <span className="vd-size__facts">{sizeFacts(size.type, false)}</span>}
                                <Mono className="vd-size__type">{size.type.InstanceType}</Mono>
                                {warning(size.level) && <span className="vd-inline vd-size__level" style={{color: availabilityColor(size.level!)}}><AvailabilityBars level={size.level!}/>{AVAILABILITY_TEXT[size.level!]}</span>}
                            </span>
                        }))}/></div>}
                    {few.length < matches.length && <Button variant="inline-link" onClick={() => this.setState({allMatches: true})}>{`Show ${matches.length - few.length} more`}</Button>}
                    {!priced && <div className="vd-launch__note">Hourly prices aren't available on this cluster yet.</div>}
                </>}
            {this.state.errors.instance_type && <div className="ui-field__error" role="alert">{this.state.errors.instance_type}</div>}
            {selected && levelOf(selected) === 'unavailable' && <div className="vd-launch__note" role="status">
                {swap ? <>{selected.InstanceType} is unavailable right now and will probably not start. <Link variant="primary" onFollow={() => {
                    this.setState({family: familyOf(swap)})
                    this.update({instance_type: swap.InstanceType})
                }}>Switch to {swap.InstanceType}</Link>, the same CPU and memory or more, available now.</> : `${selected.InstanceType} is unavailable right now and will probably not start.`}
            </div>}
            {offered.length > 0 && <ExpandableSection headerText={`Show all instance types (${offered.length})`} expanded={showAll}
                onChange={({detail}) => this.setState({showAll: detail.expanded})}>
                {this.renderAllTypes(offered)}
            </ExpandableSection>}
        </fieldset>
    }

    /** The question the size list answers: how much CPU and memory, and which GPU where the stack has them. */
    renderNeed(offered: any[]) {
        const {minVcpus, minGib} = this.state
        const gpus = gpuNames(offered)
        const options: SelectProps.Option[] = [{value: '', label: 'Any GPU'}, ...gpus.map(gpu => ({value: gpu.name, label: gpu.label}))]
        const chosen = this.need(offered)?.gpu ?? ''
        // Enter in the two inputs must not submit the form: that would launch the desktop
        return <div className="vd-launch__need" onKeyDown={event => event.key === 'Enter' && (event.target as HTMLElement).tagName === 'INPUT' && event.preventDefault()}>
            <FormField label="Min vCPU"><Input value={minVcpus} inputMode="numeric" autoComplete={false} placeholder="Any" onChange={({detail}) => this.ask(offered, {minVcpus: detail.value})}/></FormField>
            <FormField label="Min memory"><Input value={minGib} inputMode="decimal" autoComplete={false} placeholder="Any" suffix="GiB" onChange={({detail}) => this.ask(offered, {minGib: detail.value})}/></FormField>
            {gpus.length > 0 && <FormField label="GPU"><Select selectedOption={options.find(o => o.value === chosen) ?? null} options={options}
                onChange={({detail}) => this.ask(offered, {gpu: detail.selectedOption.value ?? ''})}/></FormField>}
        </div>
    }

    /** Every allowed instance type by family, cheapest first, for someone who knows which one they want. */
    renderAllTypes(offered: any[]) {
        const {values, family} = this.state
        const present = FAMILIES.filter(f => offered.some(t => familyOf(t) === f.id))
        const shown = cheapestFirst(offered.filter(t => familyOf(t) === family), type => this.rateOf(type))
        return <div className="vd-launch__all">
            {present.length > 1 && <SegmentedControl label="Size family" selectedId={family} options={present} onChange={({detail}) => this.setState({family: detail.selectedId as Family})}/>}
            <Tiles columns={1} value={values.instance_type || null} ariaLabel="Instance type" onChange={({detail}) => this.update({instance_type: detail.value})}
                items={shown.map(t => {
                    const level = levelOf(t)
                    const rate = this.rateOf(t.InstanceType)
                    return {
                        value: t.InstanceType,
                        label: <Mono className="vd-launch__type">{t.InstanceType}</Mono>,
                        description: <>
                            <span className="vd-launch__facts">{sizeFacts(t)}</span>
                            {(rate !== undefined || warning(level)) && <span className="vd-launch__size-meta">
                                {rate !== undefined && <Mono className="vd-launch__rate">{this.money(rate)}/h</Mono>}
                                {warning(level) && level && <span className="vd-inline" style={{color: availabilityColor(level)}}><AvailabilityBars level={level}/>{AVAILABILITY_TEXT[level]}</span>}
                            </span>}
                        </>
                    }
                })}/>
            <div className="vd-launch__note"><Mono>{offered.length}</Mono> {offered.length === 1 ? 'type' : 'types'} allowed for this stack{(values.base_os ?? '').startsWith('windows') ? ' · Graviton types are hidden on Windows' : ''}</div>
        </div>
    }

    render() {
        if (!this.state.open) return null
        const {values, errors, submitting} = this.state
        const projects = this.state.userProjects ?? this.props.projects ?? []
        const stacks = this.generateSoftwareStackListing(this.state.softwareStacksByOS[values.base_os])
        const offered = offeredSizes(this.state.sizes, values.base_os, this.props.deniedInstanceTypes)
        const hibernationAllowed = !!values.software_stack && HIBERNATION_OS.includes(values.base_os)
        const sessionRule = this.sessionTypeRule(values)
        const rate = values.instance_type ? this.rateOf(values.instance_type.trim()) : undefined
        // Launch stays off until the form can succeed, and the footer says what is missing
        const blocker = this.blocker(values)
        const set = (key: keyof Values) => ({detail}: { detail: { value: string } }) => this.update({[key]: detail.value} as Partial<Values>)
        return <>
        {/* under 1200px the panel is a sheet over the page: the scrim dims the page and closes the sheet */}
        <div className="vd-launch__scrim" aria-hidden="true" onClick={() => !submitting && this.hideForm()}/>
        <aside className="vd-launch" aria-label="New desktop" onKeyDown={event => {
            if (event.key === 'Escape' && !submitting) this.hideForm()
        }}>
            <form onSubmit={this.handleSubmit} noValidate>
                <Form errorText={this.state.error || undefined}
                    header={<div className="vd-launch__head"><h2>New desktop</h2><Button variant="icon" iconName="close" ariaLabel="Close new desktop" onClick={() => this.hideForm()}/></div>}
                    actions={<div className="vd-launch__foot">
                        {/* without a rate the size list already says prices are not known; no second line here */}
                        {rate !== undefined && <div className="vd-launch__estimate">
                            <span>About a workday, {WORKDAY_HOURS}h</span>
                            <Mono className="vd-launch__total">{this.money(rate * WORKDAY_HOURS)}</Mono>
                        </div>}
                        {blocker && !submitting && <div className="vd-launch__missing" id="vd-launch-missing" role="status">{blocker}</div>}
                        <Button variant="primary" formAction="submit" fullWidth disabled={!!blocker && !submitting} loading={submitting} loadingText="Requesting your desktop. This can take up to a minute.">
                            {`Launch ${values.session_name.trim() || 'desktop'}`}
                        </Button>
                    </div>}>
                    <div className="vd-launch__body"><SpaceBetween size="m">
                        <FormField label="Desktop name" errorText={errors.session_name}
                            description={this.state.nameEdited ? DESKTOP_NAME_RULE : `Filled in from ${this.props.isAdminView ? 'the' : 'your'} username, system and size. Type to use your own.`}>
                            <Input value={values.session_name} autoFocus placeholder="username-system-size"
                                onChange={({detail}) => this.update({session_name: detail.value}, {nameEdited: true})}/>
                        </FormField>
                        {this.props.isAdminView && <FormField label="User" description="Select the user to create the session for" errorText={errors.user_name}>
                            <Autosuggest value={values.user_name} options={this.state.users.map(u => ({value: u.username!, description: u.email}))}
                                onChange={({detail}) => this.update({user_name: detail.value})} onBlur={() => this.setUser(this.state.values.user_name)}/>
                        </FormField>}
                        <div>
                            {this.renderSelect('project_id', 'Project', projects.map(p => ({title: p.title, value: p.project_id, description: p.description})),
                                this.projectsEmptyLabel(), value => this.setProject(value), 'The project this desktop belongs to')}
                            {this.renderBudget()}
                        </div>
                        {this.renderSelect('base_os', 'Operating system', this.state.osChoices,
                            this.state.osChoicesLoaded ? 'No software is set up for this project. Ask your administrator.' : 'Choose a project first.', value => this.setOs(value))}
                        {this.renderSelect('software_stack', 'Software stack', stacks, 'Choose an operating system first.', value => this.setStack(value))}
                        {values.software_stack && this.renderSizes(offered)}
                        {/* only where it works: most operating systems here cannot hibernate, and a dead switch explains nothing */}
                        {hibernationAllowed && <Toggle checked={values.hibernate_instance} onChange={({detail}) => this.setHibernate(detail.checked)}
                            description="Save your open work when the desktop stops. The size can't be changed later.">Hibernate</Toggle>}
                        <FormField label="Storage (GB)" errorText={errors.root_storage_size}>
                            <Input value={values.root_storage_size} inputMode="numeric" onChange={({detail}) => {
                                this.update({root_storage_size: detail.value}, {}, () => {
                                    const error = this.storageError(this.state.values)
                                    if (error) this.setState(state => ({errors: {...state.errors, root_storage_size: error}}))
                                })
                            }}/>
                        </FormField>
                        <Toggle checked={values.advanced_options} onChange={({detail}) => this.update({advanced_options: detail.checked})}>Show advanced options</Toggle>
                        {values.advanced_options && <>
                            {this.props.isAdminView && <Toggle checked={values.allow_custom_instance_type} description="Allow entering any valid EC2 instance type"
                                onChange={({detail}) => this.update({allow_custom_instance_type: detail.checked, instance_type: ''}, {}, () => this.loadSizes())}>Enable Custom Instance Types</Toggle>}
                            <FormField label="Session type" description="Leave this as it is unless your administrator says otherwise.">
                                <Select selectedOption={{value: values.dcv_session_type, label: values.dcv_session_type === 'CONSOLE' ? 'Console' : 'Virtual'}}
                                    disabled={sessionRule.locked} options={sessionRule.choices.map(c => ({value: c, label: c === 'CONSOLE' ? 'Console' : 'Virtual'}))}
                                    onChange={({detail}) => this.update({dcv_session_type: detail.selectedOption.value as VirtualDesktopSessionType})}/>
                            </FormField>
                            <FormField label="Network subnet" description="Leave this empty unless your administrator gave you a subnet to use.">
                                <Input value={values.vpc_subnet_id} onChange={set('vpc_subnet_id')}/>
                            </FormField>
                        </>}
                    </SpaceBetween></div>
                </Form>
            </form>
        </aside>
        </>
    }
}

export default VirtualDesktopCreateSessionForm
