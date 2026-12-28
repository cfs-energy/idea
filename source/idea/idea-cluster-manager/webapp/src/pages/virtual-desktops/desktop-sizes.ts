// Desktop sizing and work-need classification for the launch panel: buckets software stacks by
// what the work needs (ARM, x64, GPU), computes live apples-to-apples price comparisons, surfaces
// up to four honest suggested sizes without preselection, and answers vCPU / memory / GPU minimums.
import {VirtualDesktopSoftwareStack} from '../../client/data-model'
import Utils from '../../common/utils'
import {AvailabilityLevel, levelOf} from '../../components/availability/levels'

export type WorkNeed = 'arm' | 'x64' | 'gpu'

export interface SoftwareChoice {
    stack: VirtualDesktopSoftwareStack
    title: string
    description: string
    tag: string
    expiry?: string
}

export interface NeedPrice {
    rate: number
    vcpus: number
    gib: number
    instanceType: string
    gpuLabel?: string
}

export interface NeedComparison {
    prices: Partial<Record<WorkNeed, NeedPrice>>
    sharedSize?: {vcpus: number, gib: number}
    x64DiffPct?: number
    x64DiffRate?: number
}

const ARCH_WORDS = '(?:x86[_-]?64|arm64|aarch64|amd64|x64|x86|aws\\s+graviton|graviton)'
const TRAILING_ARCH_RE = new RegExp(`(?:\\s*(?:[-–—:,/]\\s*)?\\(\\s*${ARCH_WORDS}\\s*\\)|(?:\\s*[-–—:,/]\\s*|\\s+)${ARCH_WORDS})\\s*$`, 'i')

/** Removes a trailing architecture or processor suffix ("- arm64", "(x86_64)", "Graviton") without emptying the name. */
export function stripTrailingArch(name: string): string {
    const trimmed = name.trim()
    const stripped = trimmed.replace(TRAILING_ARCH_RE, '').trim()
    return stripped || trimmed
}

export const hasStackGpu = (stack?: VirtualDesktopSoftwareStack): boolean => !!stack?.gpu && stack.gpu !== 'NO_GPU'

/** Classifies a stack by what the work needs: GPU stacks (including ARM GPU) under gpu, else arm or x64. */
export function stackNeed(stack: VirtualDesktopSoftwareStack): WorkNeed {
    if (hasStackGpu(stack)) return 'gpu'
    if (stack.architecture === 'arm64') return 'arm'
    return 'x64'
}

/** Available work-need answers for a project's stacks, ordered ARM first (lowest cost), then x64, then GPU. */
export function availableNeeds(stacks: VirtualDesktopSoftwareStack[]): WorkNeed[] {
    const present = new Set(stacks.map(stackNeed))
    return (['arm', 'x64', 'gpu'] as WorkNeed[]).filter(n => present.has(n))
}

/**
 * Software rows for one chosen work need: strips trailing processor words when unambiguous,
 * keeps full names when two same-architecture stacks would collide, marks ARM GPU stacks,
 * and orders numerically by title.
 */
export function softwareChoicesForNeed(stacks: VirtualDesktopSoftwareStack[], need: WorkNeed): SoftwareChoice[] {
    const matching = stacks.filter(s => stackNeed(s) === need)
    const counts = new Map<string, number>()
    for (const s of matching) {
        const raw = (s.name || s.description || s.stack_id || '').trim()
        const key = `${s.architecture ?? 'x86_64'}|${stripTrailingArch(raw).toLowerCase()}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return matching.map(stack => {
        const raw = (stack.name || stack.description || stack.stack_id || '').trim()
        const clean = stripTrailingArch(raw)
        const key = `${stack.architecture ?? 'x86_64'}|${clean.toLowerCase()}`
        const title = (counts.get(key) ?? 0) > 1 ? raw : clean
        const rawDesc = (stack.description ?? '').trim()
        const description = rawDesc && rawDesc !== raw && stripTrailingArch(rawDesc).toLowerCase() !== title.toLowerCase() ? rawDesc : ''
        const tag = need === 'gpu'
            ? [stack.architecture === 'arm64' ? 'ARM' : '', hasStackGpu(stack) ? `${stack.gpu} GPU` : ''].filter(Boolean).join(' · ')
            : ''
        return {stack, title, description, tag, expiry: stack.expiry_warning}
    }).sort((a, b) => a.title.localeCompare(b.title, undefined, {numeric: true, sensitivity: 'base'})
        || (a.stack.stack_id ?? '').localeCompare(b.stack.stack_id ?? ''))
}

/**
 * Finds the equivalent system in another work-need bucket when the person changes their answer:
 * prefers an exact base_os + stripped-title match, falling back to a unique base_os match.
 */
export function findMatchingStack(current: VirtualDesktopSoftwareStack | undefined, stacks: VirtualDesktopSoftwareStack[], nextNeed: WorkNeed): VirtualDesktopSoftwareStack | undefined {
    if (!current) return undefined
    const candidates = stacks.filter(s => stackNeed(s) === nextNeed)
    if (!candidates.length) return undefined
    const currentClean = stripTrailingArch((current.name || current.description || '').trim()).toLowerCase()
    const exact = candidates.filter(s => s.base_os === current.base_os
        && stripTrailingArch((s.name || s.description || '').trim()).toLowerCase() === currentClean)
    if (exact.length === 1) return exact[0]
    const sameOs = candidates.filter(s => s.base_os === current.base_os)
    return sameOs.length === 1 ? sameOs[0] : undefined
}

export type SizeFamily = 'gpu' | 'compute' | 'memory'

export interface PlainSize {
    type: any
    label: string
    rate?: number
    level?: AvailabilityLevel
}

export interface SizeNeed {
    vcpus: number
    gib: number
    gpu: string
}

const MAX_GUIDED = 4
const BALANCED_MIB_PER_VCPU = 4096
// one vCPU runs a remote desktop's session, compositor and browser badly: it stays in the full list
const MIN_VCPUS = 2
// anchors the 4-step CPU ladder around 4-32 vCPU without preselecting any step
const ANCHOR_VCPUS = 16

const vcpus = (t: any): number => t?.VCpuInfo?.DefaultVCpus ?? 0
const mib = (t: any): number => t?.MemoryInfo?.SizeInMiB ?? 0
export const hasGpu = (t: any): boolean => (t?.GpuInfo?.Gpus?.length ?? 0) > 0
const generation = (t: any): number => Number(/^[a-z]+(\d+)/.exec(t?.InstanceType ?? '')?.[1] ?? 0)
// unknown sits between a reading of available and one of limited: most sizes have no reading
const LEVEL_RANK = (t: any): number => ({available: 0, limited: 2, unavailable: 3} as Record<string, number>)[levelOf(t) ?? ''] ?? 1
const desktopShaped = (t: any): boolean => t?.CurrentGeneration !== false && !t?.BareMetal && !/metal/.test(t?.InstanceType ?? '')
    && !t?.BurstablePerformanceSupported

export const isArmInstance = (t: any): boolean => {
    const archs: string[] = t?.ProcessorInfo?.SupportedArchitectures ?? []
    return archs.includes('arm64') && !archs.includes('x86_64')
}

// memory-optimised sizes carry 8 GiB or more per vCPU (r, x, z); the ratio decides, not the family name
export const familyOf = (t: any): SizeFamily => hasGpu(t) ? 'gpu'
    : mib(t) / Math.max(1, vcpus(t)) >= 8192 ? 'memory' : 'compute'

/** A size is denied by its exact name or by its family. Deny beats every allow, user exceptions included. */
export function isDenied(instanceType: string, deny: string[] | undefined): boolean {
    return !!deny?.length && (deny.includes(instanceType) || deny.includes(instanceType.split('.')[0]))
}

/** The sizes the panel offers: the allowed listing, less denied sizes, less ARM on Windows. */
export function offeredSizes(listing: any[], baseOs: string, deny?: string[]): any[] {
    const windows = baseOs.includes('windows')
    return listing.filter(t => !isDenied(t.InstanceType, deny) && !(windows && isArmInstance(t)))
}

export function cpuMemFacts(t: any): string {
    return `${vcpus(t)} vCPU · ${Utils.asNumber(mib(t) / 1024)} GiB`
}

export function gpuLead(t: any): string {
    const gpus: any[] = t?.GpuInfo?.Gpus ?? []
    return gpus.map(g => {
        const count = g.Count > 1 ? `${g.Count}× ` : ''
        const card = g.Name && g.Manufacturer && g.Name.toLowerCase().startsWith(g.Manufacturer.toLowerCase())
            ? g.Name : [g.Manufacturer, g.Name].filter(Boolean).join(' ')
        const mem = g.MemoryInfo?.SizeInMiB ? ` · ${Math.round(g.MemoryInfo.SizeInMiB / 1024)} GB` : ''
        return `${count}${card}${mem}`
    }).join(' + ')
}

export function sizeFacts(t: any, detail = true): string {
    const gpus: any[] = t?.GpuInfo?.Gpus ?? []
    const gpu = gpus.map(g => `${g.Count > 1 ? `${g.Count}× ` : ''}${g.Name ?? g.Manufacturer}${g.MemoryInfo?.SizeInMiB ? ` ${Math.round(g.MemoryInfo.SizeInMiB / 1024)} GB` : ''}`)
    return [`${vcpus(t)} vCPU`, `${Utils.asNumber(mib(t) / 1024)} GiB`, ...gpu,
        ...(detail && t?.CurrentGeneration === false ? ['previous generation'] : [])].join(' · ')
}

/** Plain, honest use-case label for a suggested CPU size based on its real vCPU and memory. */
export function cpuSizeLabel(t: any, siblings: any[] = []): string {
    const c = vcpus(t), g = mib(t) / 1024
    const hasSmall = siblings.some(s => vcpus(s) <= 2)
    if (c <= 2 && g <= 8) return 'Light: editing, scripts'
    if (c <= 4 && g <= 16) return hasSmall ? 'Everyday' : 'Light: editing, scripts'
    if (g / Math.max(1, c) >= 8 && c <= 8) return 'High memory: large datasets'
    if (c <= 8 && g <= 32) return hasSmall ? 'Heavy: builds, analysis' : 'Everyday'
    if (c <= 16 && g <= 64) return hasSmall ? 'Large models' : 'Heavy: builds, simulations'
    if (c > 16 && g / c < 4) return 'Many cores: parallel jobs'
    if (c >= 64 || g >= 256) return 'Extra large models'
    return 'Large models'
}

/**
 * Compares live hourly prices across available work needs using the smallest offered size
 * with equal vCPU and at least equal memory on each side. Omits prices and percentages when
 * live rates are missing.
 */
export function compareNeedPrices(
    buckets: Partial<Record<WorkNeed, {offered: any[], rateOf: (type: string) => number | undefined}>>
): NeedComparison {
    const pools: Partial<Record<WorkNeed, {type: any, rate: number}[]>> = {}
    for (const key of ['arm', 'x64', 'gpu'] as WorkNeed[]) {
        const entry = buckets[key]
        if (!entry) continue
        const priced = entry.offered
            .map(type => ({type, rate: entry.rateOf(type.InstanceType)}))
            .filter((item): item is {type: any, rate: number} => Number.isFinite(item.rate) && (item.rate ?? 0) > 0)
        if (!priced.length) continue
        const startable = priced.filter(item => levelOf(item.type) !== 'unavailable')
        const alive = startable.length ? startable : priced
        const shaped = alive.filter(item => desktopShaped(item.type))
        const desk = shaped.length ? shaped : alive
        const roomy = desk.filter(item => vcpus(item.type) >= MIN_VCPUS)
        pools[key] = roomy.length ? roomy : desk
    }

    const toPrice = (item: {type: any, rate: number}): NeedPrice => ({
        rate: item.rate,
        vcpus: vcpus(item.type),
        gib: Utils.asNumber(mib(item.type) / 1024),
        instanceType: item.type.InstanceType,
        gpuLabel: hasGpu(item.type) ? gpuLead(item.type) : undefined,
    })

    const cheapestAt = (list: {type: any, rate: number}[], targetVcpu: number, targetMiB: number) =>
        list.filter(item => vcpus(item.type) === targetVcpu && mib(item.type) >= targetMiB)
            .sort((a, b) => a.rate - b.rate || mib(a.type) - mib(b.type) || generation(b.type) - generation(a.type))[0]

    const smallestOf = (list: {type: any, rate: number}[]) =>
        [...list].sort((a, b) => vcpus(a.type) - vcpus(b.type) || mib(a.type) - mib(b.type) || a.rate - b.rate)[0]

    const commonMatch = (keys: WorkNeed[]) => {
        const commonVcpus = [...new Set(pools[keys[0]]!.map(i => vcpus(i.type)))]
            .filter(v => keys.every(k => pools[k]!.some(i => vcpus(i.type) === v)))
            .sort((a, b) => a - b)
        for (const v of commonVcpus) {
            const minMibs = keys.map(k => Math.min(...pools[k]!.filter(i => vcpus(i.type) === v).map(i => mib(i.type))))
            for (const targetMiB of [Math.max(...minMibs), Math.min(...minMibs)]) {
                const picked = keys.map(k => [k, cheapestAt(pools[k]!, v, targetMiB)] as const)
                if (picked.every(([, item]) => !!item)) {
                    return {vcpus: v, gib: Utils.asNumber(targetMiB / 1024), picked: picked.map(([k, item]) => [k, item!] as const)}
                }
            }
        }
        return undefined
    }

    const pricedKeys = (['arm', 'x64', 'gpu'] as WorkNeed[]).filter(k => (pools[k]?.length ?? 0) > 0)
    if (!pricedKeys.length) return {prices: {}}

    const prices: Partial<Record<WorkNeed, NeedPrice>> = {}
    let sharedSize: {vcpus: number, gib: number} | undefined
    const allMatch = pricedKeys.length > 1 ? commonMatch(pricedKeys) : undefined
    if (allMatch) {
        sharedSize = {vcpus: allMatch.vcpus, gib: allMatch.gib}
        for (const [k, item] of allMatch.picked) prices[k] = toPrice(item)
    } else if (pricedKeys.includes('arm') && pricedKeys.includes('x64')) {
        const cpuMatch = commonMatch(['arm', 'x64'])
        if (cpuMatch) {
            sharedSize = {vcpus: cpuMatch.vcpus, gib: cpuMatch.gib}
            for (const [k, item] of cpuMatch.picked) prices[k] = toPrice(item)
        } else {
            prices.arm = toPrice(smallestOf(pools.arm!))
            prices.x64 = toPrice(smallestOf(pools.x64!))
        }
        if (pools.gpu?.length) prices.gpu = toPrice(smallestOf(pools.gpu))
    } else {
        for (const k of pricedKeys) prices[k] = toPrice(smallestOf(pools[k]!))
    }

    let x64DiffPct: number | undefined
    let x64DiffRate: number | undefined
    if (prices.arm && prices.x64 && prices.arm.vcpus === prices.x64.vcpus && prices.arm.rate > 0) {
        x64DiffRate = prices.x64.rate - prices.arm.rate
        x64DiffPct = Math.round((x64DiffRate / prices.arm.rate) * 100)
    }
    return {prices, sharedSize, x64DiffPct, x64DiffRate}
}

function countsToOffer(all: number[], wantGpu: boolean): number[] {
    const roomy = all.filter(count => count >= MIN_VCPUS)
    const usable = roomy.length ? roomy : all
    if (wantGpu) return usable.slice(0, MAX_GUIDED)
    const doubling = usable.filter(count => Number.isInteger(Math.log2(count)))
    const steps = doubling.length ? doubling : usable
    const above = steps.findIndex(count => count > ANCHOR_VCPUS)
    const end = Math.max(MAX_GUIDED, above < 0 ? steps.length : above + 1)
    return steps.slice(0, end).slice(-MAX_GUIDED)
}

function bestOf(group: any[], rateOf: (type: string) => number | undefined): any {
    const rate = (t: any) => rateOf(t.InstanceType) ?? Infinity
    return [...group].sort((a, b) => LEVEL_RANK(a) - LEVEL_RANK(b) || rate(a) - rate(b) || generation(b) - generation(a) || mib(a) - mib(b))[0]
}

/**
 * Up to four suggested sizes, never preselected. On a CPU stack: one balanced desktop-shaped
 * size per vCPU step (4-32) with an honest use-case label. On a multi-GPU stack: the cheapest
 * startable size per GPU model led by card and memory; on a single-GPU stack: up to four vCPU steps.
 */
export function plainSizes(offered: any[], rateOf: (type: string) => number | undefined, wantGpu: boolean): PlainSize[] {
    const matching = offered.filter(t => hasGpu(t) === wantGpu)
    const kind = matching.length ? matching : offered
    const pool = kind.filter(desktopShaped)
    const candidates = pool.length ? pool : kind
    const gpus = wantGpu ? gpuNames(candidates) : []
    let picked: any[]
    if (wantGpu && gpus.length > 1) {
        picked = cheapestFirst(gpus.map(({name}) => {
            const group = candidates.filter(t => (t?.GpuInfo?.Gpus ?? []).some((g: any) => (g.Name ?? g.Manufacturer) === name))
            return bestOf(group, rateOf)
        }), rateOf).slice(0, MAX_GUIDED)
    } else {
        const counts = countsToOffer([...new Set(candidates.map(vcpus))].sort((a, b) => a - b), wantGpu)
        picked = counts.map(count => {
            const same = candidates.filter(t => vcpus(t) === count)
            const balanced = same.filter(t => mib(t) / Math.max(1, count) >= BALANCED_MIB_PER_VCPU)
            return bestOf(balanced.length ? balanced : same, rateOf)
        })
    }
    return picked.map(type => ({
        type,
        label: wantGpu && hasGpu(type) ? gpuLead(type) : cpuSizeLabel(type, picked),
        rate: rateOf(type.InstanceType),
        level: levelOf(type),
    }))
}

/** The GPUs the offered sizes carry, by name. */
export function gpuNames(offered: any[]): {name: string, label: string}[] {
    const labels = new Map<string, string>()
    for (const gpu of offered.flatMap(t => t?.GpuInfo?.Gpus ?? [])) {
        const name = gpu.Name ?? gpu.Manufacturer
        if (name) labels.set(name, [gpu.Manufacturer, gpu.Name].filter(Boolean).join(' '))
    }
    return [...labels].map(([name, label]) => ({name, label})).sort((a, b) => a.label.localeCompare(b.label))
}

/** Cheapest first; sizes without a price come after them, and unavailable sizes last. */
export function cheapestFirst(sizes: any[], rateOf: (type: string) => number | undefined): any[] {
    const last = (t: any) => levelOf(t) === 'unavailable' ? 1 : 0
    const rate = (t: any) => rateOf(t.InstanceType) ?? Number.MAX_VALUE
    return [...sizes].sort((a, b) => last(a) - last(b) || rate(a) - rate(b) || vcpus(a) - vcpus(b) || mib(a) - mib(b))
}

/** Every offered size that has what was asked for, cheapest first. */
export function sizesFor(offered: any[], need: SizeNeed, rateOf: (type: string) => number | undefined): any[] {
    const card = (t: any) => !need.gpu || (t?.GpuInfo?.Gpus ?? []).some((gpu: any) => (gpu.Name ?? gpu.Manufacturer) === need.gpu)
    return cheapestFirst(offered.filter(t => vcpus(t) >= need.vcpus && mib(t) >= need.gib * 1024 && card(t)), rateOf)
}
