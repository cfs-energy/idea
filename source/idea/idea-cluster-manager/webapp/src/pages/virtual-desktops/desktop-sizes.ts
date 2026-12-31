// Desktop sizing, ordering, and non-silent gap explanations shared by New desktop and Rename or resize.
// One ordering rule everywhere: can start now, then newest generation (numeric), then lowest price,
// then smallest.
import {VirtualDesktopSoftwareStack} from "../../client/data-model"
import Utils from "../../common/utils"
import {AvailabilityLevel, levelOf} from "../../components/availability/levels"

export type WorkNeed = "arm" | "x64" | "gpu"
export type GpuMaker = "NO_GPU" | "NVIDIA" | "AMD"

export interface InstanceGpuInfo {
    Count?: number
    Name?: string
    Manufacturer?: string
    MemoryInfo?: { SizeInMiB?: number }
}

export interface InstanceAvailabilityInfo {
    level?: string
    confirmed?: boolean
    zones?: Record<string, string>
    desktop_zone?: string
}

export interface InstanceTypeRecord {
    InstanceType: string
    CurrentGeneration?: boolean
    BareMetal?: boolean
    BurstablePerformanceSupported?: boolean
    HibernationSupported?: boolean
    VCpuInfo?: { DefaultVCpus?: number }
    MemoryInfo?: { SizeInMiB?: number }
    ProcessorInfo?: { SupportedArchitectures?: string[] }
    GpuInfo?: { Gpus?: InstanceGpuInfo[] }
    IdeaAvailability?: InstanceAvailabilityInfo
}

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
}

export interface NeedComparison {
    prices: Partial<Record<WorkNeed, NeedPrice>>
    sharedSize?: { vcpus: number, gib: number }
    x64DiffPct?: number
    x64DiffRate?: number
}

export type SizeFamily = "gpu" | "compute" | "memory"

export interface PlainSize {
    type: InstanceTypeRecord
    label: string
    rate?: number
    level?: AvailabilityLevel
}

export interface SizeNeed {
    vcpus: number
    gib: number
    gpu: string
}

export interface SizeFamilyGroup {
    family: string
    sizes: InstanceTypeRecord[]
}

export interface DesktopConstraints {
    architecture: "x86_64" | "arm64"
    gpu: GpuMaker
    baseOs: string
    hibernationEnabled: boolean
    minRamMiB?: number
    stackAllowedTypes?: string[]
}

export interface ExcludedSizeReason {
    key: string
    text: string
    need?: WorkNeed
    actionLabel?: string
}

export interface MissingTypeExplanation {
    message: string
    need?: WorkNeed
    actionLabel?: string
    query?: string
}

const ARCH_WORDS = "(?:x86[_-]?64|arm64|aarch64|amd64|x64|x86|aws\\s+graviton|graviton)"
const TRAILING_ARCH_RE = new RegExp(`(?:\\s*(?:[-–—:,/]\\s*)?\\(\\s*${ARCH_WORDS}\\s*\\)|(?:\\s*[-–—:,/]\\s*|\\s+)${ARCH_WORDS})\\s*$`, "i")

/** Removes a trailing architecture or processor suffix ("- arm64", "(x86_64)", "Graviton") without emptying the name. */
export function stripTrailingArch(name: string): string {
    const trimmed = name.trim()
    const stripped = trimmed.replace(TRAILING_ARCH_RE, "").trim()
    return stripped || trimmed
}

export const hasStackGpu = (stack?: VirtualDesktopSoftwareStack): boolean => !!stack?.gpu && stack.gpu !== "NO_GPU"

/** Classifies a stack by what the work needs: GPU stacks (including ARM GPU) under gpu, else arm or x64. */
export function stackNeed(stack: VirtualDesktopSoftwareStack): WorkNeed {
    if (hasStackGpu(stack)) return "gpu"
    if (stack.architecture === "arm64") return "arm"
    return "x64"
}

/** Available work-need answers for a project's stacks, ordered ARM first (lowest cost), then x64, then GPU. */
export function availableNeeds(stacks: VirtualDesktopSoftwareStack[]): WorkNeed[] {
    const present = new Set(stacks.map(stackNeed))
    return (["arm", "x64", "gpu"] as WorkNeed[]).filter(n => present.has(n))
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
        const raw = (s.name || s.description || s.stack_id || "").trim()
        const key = `${s.architecture ?? "x86_64"}|${stripTrailingArch(raw).toLowerCase()}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return matching.map(stack => {
        const raw = (stack.name || stack.description || stack.stack_id || "").trim()
        const clean = stripTrailingArch(raw)
        const key = `${stack.architecture ?? "x86_64"}|${clean.toLowerCase()}`
        const title = (counts.get(key) ?? 0) > 1 ? raw : clean
        const rawDesc = (stack.description ?? "").trim()
        const description = rawDesc && rawDesc !== raw && stripTrailingArch(rawDesc).toLowerCase() !== title.toLowerCase() ? rawDesc : ""
        const tag = need === "gpu"
            ? [stack.architecture === "arm64" ? "ARM" : "", hasStackGpu(stack) ? `${stack.gpu} GPU` : ""].filter(Boolean).join(" · ")
            : ""
        return {stack, title, description, tag, expiry: stack.expiry_warning}
    }).sort((a, b) => a.title.localeCompare(b.title, undefined, {numeric: true, sensitivity: "base"})
        || (a.stack.stack_id ?? "").localeCompare(b.stack.stack_id ?? ""))
}

/**
 * Finds the equivalent system in another work-need bucket when the person changes their answer:
 * prefers an exact base_os + stripped-title match, falling back to a unique base_os match.
 */
export function findMatchingStack(current: VirtualDesktopSoftwareStack | undefined, stacks: VirtualDesktopSoftwareStack[], nextNeed: WorkNeed): VirtualDesktopSoftwareStack | undefined {
    if (!current) return undefined
    const candidates = stacks.filter(s => stackNeed(s) === nextNeed)
    if (!candidates.length) return undefined
    const currentClean = stripTrailingArch((current.name || current.description || "").trim()).toLowerCase()
    const exact = candidates.filter(s => s.base_os === current.base_os
        && stripTrailingArch((s.name || s.description || "").trim()).toLowerCase() === currentClean)
    if (exact.length === 1) return exact[0]
    const sameOs = candidates.filter(s => s.base_os === current.base_os)
    return sameOs.length === 1 ? sameOs[0] : undefined
}

const MAX_GUIDED = 4
const BALANCED_MIB_PER_VCPU = 4096
// one vCPU runs a remote desktop's session, compositor and browser badly: it stays in the full list
const MIN_VCPUS = 2
// anchors the 4-step CPU ladder around 4-32 vCPU without preselecting any step
const ANCHOR_VCPUS = 16

const vcpus = (t: InstanceTypeRecord | undefined): number => t?.VCpuInfo?.DefaultVCpus ?? 0
const mib = (t: InstanceTypeRecord | undefined): number => t?.MemoryInfo?.SizeInMiB ?? 0
export const hasGpu = (t: InstanceTypeRecord | undefined): boolean => (t?.GpuInfo?.Gpus?.length ?? 0) > 0

/** Returns the GPU maker for an instance type record, or NO_GPU when it has no GPU. */
export function gpuManufacturerOf(t: InstanceTypeRecord | undefined): GpuMaker {
    const first = t?.GpuInfo?.Gpus?.[0]
    if (!first) return "NO_GPU"
    const raw = (first.Manufacturer ?? first.Name ?? "").toUpperCase()
    if (raw.includes("AMD")) return "AMD"
    if (raw.includes("NVIDIA")) return "NVIDIA"
    return "NVIDIA"
}

/** Parses the numeric generation from an EC2 family or instance type (e.g. r10g -> 10, r9g -> 9, g6e -> 6). */
export function instanceGeneration(typeOrName: InstanceTypeRecord | string | undefined): number {
    const name = typeof typeOrName === "string" ? typeOrName : typeOrName?.InstanceType ?? ""
    const match = /^[a-z]+(\d+)/i.exec(name.trim())
    return match ? Number.parseInt(match[1], 10) : 0
}

/** Startability rank for a size: available or unread (0), limited (1), unavailable (2). */
export function startRank(t: InstanceTypeRecord, zone?: string): number {
    const level = levelOf(t, zone)
    if (level === "unavailable") return 2
    if (level === "limited") return 1
    return 0
}

const finiteRate = (rateOf: (type: string) => number | undefined, instanceType: string): number | undefined => {
    const value = rateOf(instanceType)
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

const compareRates = (a: number | undefined, b: number | undefined): number => {
    if (a === undefined && b === undefined) return 0
    if (a === undefined) return 1
    if (b === undefined) return -1
    return a - b
}

/**
 * Shared size comparator used everywhere:
 * 1. can start now (available/unknown before limited before unavailable)
 * 2. newest generation (numeric, so 10 sorts above 9)
 * 3. lowest price (unpriced after priced)
 * 4. smallest (vCPU, then memory, then type name)
 */
export function compareSizes(
    a: InstanceTypeRecord,
    b: InstanceTypeRecord,
    rateOf: (type: string) => number | undefined,
    zone?: string
): number {
    return startRank(a, zone) - startRank(b, zone)
        || instanceGeneration(b) - instanceGeneration(a)
        || compareRates(finiteRate(rateOf, a.InstanceType), finiteRate(rateOf, b.InstanceType))
        || vcpus(a) - vcpus(b)
        || mib(a) - mib(b)
        || a.InstanceType.localeCompare(b.InstanceType, "en", {numeric: true})
}

/** Sorts sizes using the shared rule (can start now, newest generation, lowest price, smallest). */
export function sortSizes(
    sizes: InstanceTypeRecord[],
    rateOf: (type: string) => number | undefined,
    zone?: string
): InstanceTypeRecord[] {
    return [...sizes].sort((a, b) => compareSizes(a, b, rateOf, zone))
}

/**
 * Groups sizes by EC2 family prefix (e.g. m8i, r9g, g6e).
 * Inside each family, sizes follow the shared rule; families are ordered by their leading size
 * so newest startable generations appear first and older generations stay reachable below.
 */
export function groupSizesByFamily(
    sizes: InstanceTypeRecord[],
    rateOf: (type: string) => number | undefined,
    zone?: string
): SizeFamilyGroup[] {
    const map = new Map<string, InstanceTypeRecord[]>()
    for (const item of sizes) {
        const family = item.InstanceType.split(".")[0]
        const list = map.get(family)
        if (list) list.push(item)
        else map.set(family, [item])
    }
    return [...map.entries()]
        .map(([family, items]) => ({family, sizes: sortSizes(items, rateOf, zone)}))
        .sort((a, b) => {
            const firstA = a.sizes[0]
            const firstB = b.sizes[0]
            if (!firstA || !firstB) return a.family.localeCompare(b.family, "en", {numeric: true})
            return compareSizes(firstA, firstB, rateOf, zone)
                || a.family.localeCompare(b.family, "en", {numeric: true})
        })
}

// Excludes bare metal and burstable instances from suggested desktop steps; keeps older generations
// eligible so compareSizes naturally falls back to them when newer generations cannot start.
const desktopShaped = (t: InstanceTypeRecord): boolean =>
    !t.BareMetal && !/metal/.test(t.InstanceType) && !t.BurstablePerformanceSupported

export const isArmInstance = (t: InstanceTypeRecord | undefined): boolean => {
    const archs = t?.ProcessorInfo?.SupportedArchitectures ?? []
    return archs.includes("arm64") && !archs.includes("x86_64")
}

// memory-optimised sizes carry 8 GiB or more per vCPU (r, x, z); the ratio decides, not the family name
export const familyOf = (t: InstanceTypeRecord): SizeFamily => hasGpu(t) ? "gpu"
    : mib(t) / Math.max(1, vcpus(t)) >= 8192 ? "memory" : "compute"

/** A size is denied by its exact name or by its family. Deny beats every allow, user exceptions included. */
export function isDenied(instanceType: string, deny: string[] | undefined): boolean {
    if (!deny?.length) return false
    const lower = instanceType.toLowerCase()
    const family = lower.split(".")[0]
    return deny.some(entry => {
        const normalized = entry.trim().toLowerCase()
        return normalized === lower || normalized === family
    })
}

/** Coerces a raw API listing array into typed InstanceTypeRecord entries with non-empty InstanceType names. */
export function asInstanceTypes(raw: unknown[] | undefined): InstanceTypeRecord[] {
    if (!Array.isArray(raw)) return []
    const out: InstanceTypeRecord[] = []
    for (const item of raw) {
        if (typeof item === "object" && item !== null) {
            const candidate = item as Partial<InstanceTypeRecord> & { instance_type?: string }
            const name = candidate.InstanceType ?? candidate.instance_type
            if (typeof name === "string" && name.length > 0) {
                out.push(candidate.InstanceType ? (candidate as InstanceTypeRecord) : {...candidate, InstanceType: name})
            }
        }
    }
    return out
}

/** The sizes the panel offers: the allowed listing, less denied sizes, less ARM on Windows. */
export function offeredSizes(listing: unknown[], baseOs: string, deny?: string[]): InstanceTypeRecord[] {
    const windows = baseOs.toLowerCase().includes("windows")
    return asInstanceTypes(listing).filter(t => !isDenied(t.InstanceType, deny) && !(windows && isArmInstance(t)))
}

export function cpuMemFacts(t: InstanceTypeRecord): string {
    return `${vcpus(t)} vCPU · ${Utils.asNumber(mib(t) / 1024)} GiB`
}

export function gpuLead(t: InstanceTypeRecord): string {
    const gpus = t.GpuInfo?.Gpus ?? []
    return gpus.map(g => {
        const count = (g.Count ?? 1) > 1 ? `${g.Count}× ` : ""
        const card = g.Name && g.Manufacturer && g.Name.toLowerCase().startsWith(g.Manufacturer.toLowerCase())
            ? g.Name : [g.Manufacturer, g.Name].filter(Boolean).join(" ")
        const mem = g.MemoryInfo?.SizeInMiB ? ` · ${Math.round(g.MemoryInfo.SizeInMiB / 1024)} GB` : ""
        return `${count}${card}${mem}`
    }).join(" + ")
}

export function sizeFacts(t: InstanceTypeRecord, detail = true): string {
    const gpus = t.GpuInfo?.Gpus ?? []
    const gpu = gpus.map(g => `${(g.Count ?? 1) > 1 ? `${g.Count}× ` : ""}${g.Name ?? g.Manufacturer ?? "GPU"}${g.MemoryInfo?.SizeInMiB ? ` ${Math.round(g.MemoryInfo.SizeInMiB / 1024)} GB` : ""}`)
    return [`${vcpus(t)} vCPU`, `${Utils.asNumber(mib(t) / 1024)} GiB`, ...gpu,
        ...(detail && t.CurrentGeneration === false ? ["previous generation"] : [])].join(" · ")
}

/** Plain, honest use-case label for a suggested CPU size based on its real vCPU and memory. */
export function cpuSizeLabel(t: InstanceTypeRecord, siblings: InstanceTypeRecord[] = []): string {
    const c = vcpus(t), g = mib(t) / 1024
    const hasSmall = siblings.some(s => vcpus(s) <= 2)
    if (c <= 2 && g <= 8) return "Light: editing, scripts"
    if (c <= 4 && g <= 16) return hasSmall ? "Everyday" : "Light: editing, scripts"
    if (g / Math.max(1, c) >= 8 && c <= 8) return "High memory: large datasets"
    if (c <= 8 && g <= 32) return hasSmall ? "Heavy: builds, analysis" : "Everyday"
    if (c <= 16 && g <= 64) return hasSmall ? "Large models" : "Heavy: builds, simulations"
    if (c > 16 && g / c < 4) return "Many cores: parallel jobs"
    if (c >= 64 || g >= 256) return "Extra large models"
    return "Large models"
}

/**
 * Compares live hourly prices across available work needs using equal vCPU and at least equal
 * memory on each side, preferring the newest startable generation at that size.
 * Omits prices and percentages when live rates are missing.
 */
export function compareNeedPrices(
    buckets: Partial<Record<WorkNeed, { offered: InstanceTypeRecord[], rateOf: (type: string) => number | undefined }>>
): NeedComparison {
    interface PricedItem { type: InstanceTypeRecord, rate: number }
    const allPriced: Partial<Record<WorkNeed, PricedItem[]>> = {}
    const pools: Partial<Record<WorkNeed, PricedItem[]>> = {}
    for (const key of ["arm", "x64", "gpu"] as WorkNeed[]) {
        const entry = buckets[key]
        if (!entry) continue
        const priced: PricedItem[] = []
        for (const type of entry.offered) {
            const rate = finiteRate(entry.rateOf, type.InstanceType)
            if (rate !== undefined && rate > 0) priced.push({type, rate})
        }
        if (!priced.length) continue
        allPriced[key] = priced
        const startable = priced.filter(item => levelOf(item.type) !== "unavailable")
        const alive = startable.length ? startable : priced
        const shaped = alive.filter(item => desktopShaped(item.type))
        const desk = shaped.length ? shaped : alive
        const roomy = desk.filter(item => vcpus(item.type) >= MIN_VCPUS)
        pools[key] = roomy.length ? roomy : desk
    }

    const toPrice = (item: PricedItem): NeedPrice => ({
        rate: item.rate,
        vcpus: vcpus(item.type),
        gib: Utils.asNumber(mib(item.type) / 1024),
        instanceType: item.type.InstanceType,
    })

    const cheapestOf = (list: PricedItem[]): PricedItem =>
        [...list].sort((a, b) =>
            a.rate - b.rate
            || startRank(a.type) - startRank(b.type)
            || vcpus(a.type) - vcpus(b.type)
            || mib(a.type) - mib(b.type)
            || instanceGeneration(b.type) - instanceGeneration(a.type)
            || a.type.InstanceType.localeCompare(b.type.InstanceType, "en", {numeric: true})
        )[0]

    const bestAtSize = (list: PricedItem[], targetVcpu: number, targetMiB: number): PricedItem | undefined =>
        list.filter(item => vcpus(item.type) === targetVcpu && mib(item.type) >= targetMiB)
            .sort((a, b) =>
                mib(a.type) - mib(b.type)
                || startRank(a.type) - startRank(b.type)
                || instanceGeneration(b.type) - instanceGeneration(a.type)
                || a.rate - b.rate
            )[0]

    const smallestOf = (list: PricedItem[]): PricedItem =>
        [...list].sort((a, b) =>
            vcpus(a.type) - vcpus(b.type)
            || mib(a.type) - mib(b.type)
            || startRank(a.type) - startRank(b.type)
            || instanceGeneration(b.type) - instanceGeneration(a.type)
            || a.rate - b.rate
        )[0]

    const commonMatch = (keys: WorkNeed[]) => {
        const firstPool = pools[keys[0]]
        if (!firstPool) return undefined
        const commonVcpus = [...new Set(firstPool.map(i => vcpus(i.type)))]
            .filter(v => keys.every(k => (pools[k] ?? []).some(i => vcpus(i.type) === v)))
            .sort((a, b) => a - b)
        for (const v of commonVcpus) {
            const minMibs = keys.map(k => Math.min(...(pools[k] ?? []).filter(i => vcpus(i.type) === v).map(i => mib(i.type))))
            for (const targetMiB of [Math.max(...minMibs), Math.min(...minMibs)]) {
                const picked: Array<readonly [WorkNeed, PricedItem]> = []
                let complete = true
                for (const k of keys) {
                    const pool = pools[k]
                    const candidate = pool ? bestAtSize(pool, v, targetMiB) : undefined
                    if (!candidate) {
                        complete = false
                        break
                    }
                    picked.push([k, candidate] as const)
                }
                if (complete) {
                    return {vcpus: v, gib: Utils.asNumber(targetMiB / 1024), picked}
                }
            }
        }
        return undefined
    }

    const pricedKeys = (["arm", "x64", "gpu"] as WorkNeed[]).filter(k => (pools[k]?.length ?? 0) > 0)
    if (!pricedKeys.length) return {prices: {}}

    const prices: Partial<Record<WorkNeed, NeedPrice>> = {}
    let sharedSize: { vcpus: number, gib: number } | undefined
    const allMatch = pricedKeys.length > 1 ? commonMatch(pricedKeys) : undefined
    if (allMatch) {
        sharedSize = {vcpus: allMatch.vcpus, gib: allMatch.gib}
        for (const [k, item] of allMatch.picked) prices[k] = toPrice(item)
    } else if (pricedKeys.includes("arm") && pricedKeys.includes("x64")) {
        const cpuMatch = commonMatch(["arm", "x64"])
        if (cpuMatch) {
            sharedSize = {vcpus: cpuMatch.vcpus, gib: cpuMatch.gib}
            for (const [k, item] of cpuMatch.picked) prices[k] = toPrice(item)
        } else {
            const armPool = pools.arm
            const x64Pool = pools.x64
            if (armPool?.length) prices.arm = toPrice(smallestOf(armPool))
            if (x64Pool?.length) prices.x64 = toPrice(smallestOf(x64Pool))
        }
        if (pools.gpu?.length) prices.gpu = toPrice(smallestOf(pools.gpu))
    } else {
        for (const k of pricedKeys) {
            const pool = pools[k]
            if (pool?.length) prices[k] = toPrice(smallestOf(pool))
        }
    }

    // GPU displays "from $X/h", so it always reflects the cheapest GPU size offered.
    if (allPriced.gpu?.length) {
        prices.gpu = toPrice(cheapestOf(allPriced.gpu))
        if (sharedSize && !(prices.arm && prices.x64)
            && (prices.gpu.vcpus !== sharedSize.vcpus || prices.gpu.gib !== sharedSize.gib)) {
            sharedSize = undefined
        }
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

function bestOf(group: InstanceTypeRecord[], rateOf: (type: string) => number | undefined, zone?: string): InstanceTypeRecord {
    return sortSizes(group, rateOf, zone)[0]
}

/**
 * Up to four suggested sizes, never preselected.
 * On a CPU stack: one balanced desktop-shaped size per vCPU step (4-32), newest startable generation first.
 * On a multi-GPU stack: the newest startable size per GPU model led by card and memory;
 * on a single-GPU stack: up to four vCPU steps.
 */
export function plainSizes(
    offered: InstanceTypeRecord[],
    rateOf: (type: string) => number | undefined,
    wantGpu: boolean,
    zone?: string
): PlainSize[] {
    const matching = offered.filter(t => hasGpu(t) === wantGpu)
    const kind = matching.length ? matching : offered
    const pool = kind.filter(desktopShaped)
    const candidates = pool.length ? pool : kind
    if (!candidates.length) return []
    const gpus = wantGpu ? gpuNames(candidates) : []
    let picked: InstanceTypeRecord[]
    if (wantGpu && gpus.length > 1) {
        picked = sortSizes(gpus.map(({name}) => {
            const group = candidates.filter(t => (t.GpuInfo?.Gpus ?? []).some(g => (g.Name ?? g.Manufacturer) === name))
            return bestOf(group, rateOf, zone)
        }), rateOf, zone).slice(0, MAX_GUIDED)
    } else {
        const counts = countsToOffer([...new Set(candidates.map(vcpus))].sort((a, b) => a - b), wantGpu)
        picked = counts.map(count => {
            const same = candidates.filter(t => vcpus(t) === count)
            const balanced = same.filter(t => mib(t) / Math.max(1, count) >= BALANCED_MIB_PER_VCPU)
            return bestOf(balanced.length ? balanced : same, rateOf, zone)
        })
    }
    return picked.map(type => ({
        type,
        label: wantGpu && hasGpu(type) ? gpuLead(type) : cpuSizeLabel(type, picked),
        rate: rateOf(type.InstanceType),
        level: levelOf(type, zone),
    }))
}

/** The GPUs the offered sizes carry, by name. */
export function gpuNames(offered: InstanceTypeRecord[]): { name: string, label: string }[] {
    const labels = new Map<string, string>()
    for (const gpu of offered.flatMap(t => t.GpuInfo?.Gpus ?? [])) {
        const name = gpu.Name ?? gpu.Manufacturer
        if (name) labels.set(name, [gpu.Manufacturer, gpu.Name].filter(Boolean).join(" "))
    }
    return [...labels].map(([name, label]) => ({name, label})).sort((a, b) => a.label.localeCompare(b.label))
}

/** Every offered size that has what was asked for, ordered by the shared rule (newest startable generation first). */
export function sizesFor(
    offered: InstanceTypeRecord[],
    need: SizeNeed,
    rateOf: (type: string) => number | undefined,
    zone?: string
): InstanceTypeRecord[] {
    const card = (t: InstanceTypeRecord) => !need.gpu || (t.GpuInfo?.Gpus ?? []).some(gpu => (gpu.Name ?? gpu.Manufacturer) === need.gpu)
    return sortSizes(offered.filter(t => vcpus(t) >= need.vcpus && mib(t) >= need.gib * 1024 && card(t)), rateOf, zone)
}

/** One-line scope note for resizing an existing desktop: what it can change to, and that its disk stays. */
export function desktopScopeNote(constraints: DesktopConstraints): string {
    const archLabel = constraints.architecture === "arm64" ? "ARM" : "x64"
    const gpuLabel = constraints.gpu === "NO_GPU" ? "without a GPU" : `with an ${constraints.gpu} GPU`
    const hibernation = constraints.hibernationEnabled ? " and hibernation on" : ""
    return `This desktop is ${archLabel} ${gpuLabel}${hibernation}. Its disk and everything on it stay when you resize.`
}

/** Truthful note about what happens to disk and home folder when starting a new desktop (verified from idea-bootstrap). */
export function newDesktopDiskNote(baseOs: string | undefined): string {
    if ((baseOs ?? "").toLowerCase().includes("windows")) {
        return "A new desktop starts with an empty disk; only shared storage drives come along."
    }
    return "A new desktop starts with an empty disk; your home folder and shared storage come along."
}

/**
 * Plain reason lines under an existing desktop's size list explaining why other kinds of sizes
 * (ARM, x64, GPU, CPU, administrator-blocked) are not shown, with actions to open New desktop.
 */
export function excludedSizeReasons(
    constraints: DesktopConstraints,
    clusterSizes: InstanceTypeRecord[],
    denied: string[] = []
): ExcludedSizeReason[] {
    const reasons: ExcludedSizeReason[] = []
    const isWindows = constraints.baseOs.toLowerCase().includes("windows")
    const hasClusterData = clusterSizes.length > 0
    const clusterHasArm = !hasClusterData || clusterSizes.some(isArmInstance)
    const clusterHasX64Cpu = !hasClusterData || clusterSizes.some(t => !isArmInstance(t) && !hasGpu(t))
    const clusterHasGpu = !hasClusterData || clusterSizes.some(hasGpu)
    const clusterHasCpu = !hasClusterData || clusterSizes.some(t => !hasGpu(t))
    const clusterHasOtherGpu = hasClusterData && constraints.gpu !== "NO_GPU"
        && clusterSizes.some(t => hasGpu(t) && gpuManufacturerOf(t) !== constraints.gpu)

    if (constraints.architecture === "x86_64" && clusterHasArm) {
        if (isWindows) {
            reasons.push({
                key: "arm-windows",
                text: "ARM sizes are not shown because Windows does not run on ARM.",
            })
        } else {
            reasons.push({
                key: "arm",
                text: "ARM sizes are not shown because this desktop is x64.",
                need: "arm",
                actionLabel: "New desktop on ARM",
            })
        }
    } else if (constraints.architecture === "arm64" && clusterHasX64Cpu) {
        reasons.push({
            key: "x64",
            text: "x64 sizes are not shown because this desktop is ARM.",
            need: "x64",
            actionLabel: "New desktop on x64",
        })
    }

    if (constraints.gpu === "NO_GPU" && clusterHasGpu) {
        reasons.push({
            key: "gpu",
            text: "GPU sizes are not shown because this desktop has no GPU.",
            need: "gpu",
            actionLabel: "New desktop with a GPU",
        })
    } else if (constraints.gpu !== "NO_GPU") {
        if (clusterHasCpu) {
            const targetNeed: WorkNeed = constraints.architecture === "arm64" ? "arm" : "x64"
            reasons.push({
                key: "cpu",
                text: `CPU-only sizes are not shown because this desktop has ${constraints.gpu} GPU drivers.`,
                need: targetNeed,
                actionLabel: "New desktop without a GPU",
            })
        }
        if (clusterHasOtherGpu) {
            reasons.push({
                key: "gpu-maker",
                text: `Other GPU makers are not shown because this desktop has ${constraints.gpu} drivers.`,
                need: "gpu",
                actionLabel: "New desktop with a GPU",
            })
        }
    }

    if (constraints.hibernationEnabled) {
        reasons.push({
            key: "hibernation",
            text: "Sizes that do not support hibernation are not shown while hibernation is on.",
        })
    }

    const uniqueDenied = [...new Set(denied.map(d => d.trim()).filter(Boolean))]
    if (uniqueDenied.length > 0) {
        const summary = uniqueDenied.length <= 4
            ? uniqueDenied.join(", ")
            : `${uniqueDenied.slice(0, 3).join(", ")} and ${uniqueDenied.length - 3} more`
        reasons.push({
            key: "blocked",
            text: `Blocked by an administrator on this cluster: ${summary}.`,
        })
    }

    return reasons
}

/**
 * Explains why a searched instance type is missing from the current list so searching for a type
 * the desktop cannot take, or a blocked type, gives the real answer instead of "no matches".
 */
export function explainMissingType(
    rawQuery: string,
    clusterSizes: InstanceTypeRecord[],
    denied: string[],
    constraints: DesktopConstraints | undefined,
    mode: "launch" | "resize",
    availableProjectNeeds?: WorkNeed[]
): MissingTypeExplanation {
    const query = rawQuery.trim()
    const lower = query.toLowerCase()
    const normalizedDenied = denied.map(d => d.trim().toLowerCase()).filter(Boolean)

    // 1. Check administrator deny rules first (exact type, family prefix, or denied entries under a searched family).
    if (isDenied(lower, normalizedDenied)) {
        return {message: `${query} is blocked by an administrator on this cluster.`}
    }
    const deniedUnderQuery = denied.filter(entry => {
        const norm = entry.trim().toLowerCase()
        return norm === lower || norm.startsWith(`${lower}.`)
    })
    if (deniedUnderQuery.length > 0 && !clusterSizes.some(t => t.InstanceType.toLowerCase().includes(lower))) {
        return {message: `${deniedUnderQuery.join(", ")} is blocked by an administrator on this cluster.`}
    }

    // 2. Check whether the type is offered on this cluster under different desktop constraints.
    const matches = clusterSizes.filter(t => t.InstanceType.toLowerCase().includes(lower))
    const canOfferNeed = (need: WorkNeed): boolean =>
        mode === "resize" || !availableProjectNeeds || availableProjectNeeds.includes(need)

    if (matches.length > 0 && constraints) {
        const isWindows = constraints.baseOs.toLowerCase().includes("windows")
        const allArm = matches.every(isArmInstance)
        const allX64 = matches.every(t => !isArmInstance(t))
        const allGpu = matches.every(hasGpu)
        const allCpu = matches.every(t => !hasGpu(t))

        if (isWindows && allArm) {
            return {message: `${query} uses an ARM processor. Windows does not run on ARM.`}
        }
        if (constraints.architecture === "x86_64" && allArm) {
            if (mode === "resize") {
                return {
                    message: `${query} uses an ARM processor. This desktop is x64 and cannot switch to ARM.`,
                    need: "arm",
                    actionLabel: "New desktop on ARM",
                    query,
                }
            }
            if (canOfferNeed("arm")) {
                return {
                    message: `${query} uses an ARM processor. Your current choice is x64.`,
                    need: "arm",
                    actionLabel: "Switch to ARM",
                    query,
                }
            }
            return {message: `${query} uses an ARM processor. This project has no ARM software stack.`}
        }
        if (constraints.architecture === "arm64" && allX64) {
            if (mode === "resize") {
                return {
                    message: `${query} uses an x64 processor. This desktop is ARM and cannot switch to x64.`,
                    need: "x64",
                    actionLabel: "New desktop on x64",
                    query,
                }
            }
            if (canOfferNeed("x64")) {
                return {
                    message: `${query} uses an x64 processor. Your current choice is ARM.`,
                    need: "x64",
                    actionLabel: "Switch to x64",
                    query,
                }
            }
            return {message: `${query} uses an x64 processor. This project has no x64 software stack.`}
        }
        if (constraints.gpu === "NO_GPU" && allGpu) {
            if (mode === "resize") {
                return {
                    message: `${query} has a GPU. This desktop was created without a GPU and cannot add one.`,
                    need: "gpu",
                    actionLabel: "New desktop with a GPU",
                    query,
                }
            }
            if (canOfferNeed("gpu")) {
                return {
                    message: `${query} has a GPU. Your current choice does not include GPU drivers.`,
                    need: "gpu",
                    actionLabel: "Switch to GPU",
                    query,
                }
            }
            return {message: `${query} has a GPU. This project has no GPU software stack.`}
        }
        if (constraints.gpu !== "NO_GPU" && allCpu) {
            const targetNeed: WorkNeed = constraints.architecture === "arm64" ? "arm" : "x64"
            if (mode === "resize") {
                return {
                    message: `${query} has no GPU. This desktop has ${constraints.gpu} GPU drivers and must stay on ${constraints.gpu} GPU sizes.`,
                    need: targetNeed,
                    actionLabel: "New desktop without a GPU",
                    query,
                }
            }
            if (canOfferNeed(targetNeed)) {
                return {
                    message: `${query} has no GPU. Your current choice is set to GPU.`,
                    need: targetNeed,
                    actionLabel: targetNeed === "arm" ? "Switch to ARM" : "Switch to x64",
                    query,
                }
            }
            return {message: `${query} has no GPU. This project has no CPU-only software stack.`}
        }
        if (constraints.gpu !== "NO_GPU" && allGpu && matches.every(t => gpuManufacturerOf(t) !== constraints.gpu)) {
            if (mode === "resize") {
                return {
                    message: `${query} uses a different GPU maker. This desktop has ${constraints.gpu} drivers and cannot switch GPU makers.`,
                    need: "gpu",
                    actionLabel: "New desktop with a GPU",
                    query,
                }
            }
            return {message: `${query} uses a different GPU maker than this software stack (${constraints.gpu}).`}
        }
        if (constraints.hibernationEnabled && matches.every(t => !t.HibernationSupported)) {
            return {
                message: mode === "resize"
                    ? `${query} does not support hibernation. This desktop has hibernation turned on.`
                    : `${query} does not support hibernation. Turn off hibernation to use it.`,
            }
        }
        const minRamMiB = constraints.minRamMiB
        if (minRamMiB && matches.every(t => mib(t) < minRamMiB)) {
            return {
                message: `${query} has less than the ${Utils.asNumber(minRamMiB / 1024)} GiB minimum memory for this software stack.`,
            }
        }
        if (constraints.stackAllowedTypes?.length) {
            return {message: `${query} is not in the allowed instance types for this software stack.`}
        }
        return {
            message: mode === "resize"
                ? `${query} cannot be used by this desktop.`
                : `${query} is not allowed for this software stack.`,
        }
    }

    if (clusterSizes.length > 0) {
        return {message: `${query} is not offered on this cluster.`}
    }
    return {message: `No size available here matches "${query}".`}
}
