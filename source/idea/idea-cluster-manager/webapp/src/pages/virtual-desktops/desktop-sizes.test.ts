import {describe, expect, it} from "vitest"
import {
    compareNeedPrices,
    compareSizes,
    DesktopConstraints,
    desktopScopeNote,
    excludedSizeReasons,
    explainMissingType,
    groupSizesByFamily,
    instanceGeneration,
    InstanceTypeRecord,
    newDesktopDiskNote,
    plainSizes,
    sizesFor,
    sortSizes,
} from "./desktop-sizes"

function mkSize(
    instanceType: string,
    vcpus: number,
    gib: number,
    opts: {
        arch?: "x86_64" | "arm64"
        gpu?: { name: string, maker?: string, count?: number, memMiB?: number }
        level?: string
        zoneLevels?: Record<string, string>
        currentGen?: boolean
        hibernation?: boolean
    } = {}
): InstanceTypeRecord {
    return {
        InstanceType: instanceType,
        CurrentGeneration: opts.currentGen ?? true,
        HibernationSupported: opts.hibernation ?? true,
        VCpuInfo: {DefaultVCpus: vcpus},
        MemoryInfo: {SizeInMiB: gib * 1024},
        ProcessorInfo: {SupportedArchitectures: [opts.arch ?? "x86_64"]},
        GpuInfo: opts.gpu ? {
            Gpus: [{
                Count: opts.gpu.count ?? 1,
                Name: opts.gpu.name,
                Manufacturer: opts.gpu.maker ?? "NVIDIA",
                MemoryInfo: {SizeInMiB: opts.gpu.memMiB ?? 16384},
            }],
        } : undefined,
        IdeaAvailability: opts.level || opts.zoneLevels
            ? {level: opts.level, zones: opts.zoneLevels}
            : undefined,
    }
}

describe("shared desktop size ordering", () => {
    it("parses generation numbers numerically so generation 10 beats 9 and 8", () => {
        expect(instanceGeneration("r10g.2xlarge")).toBe(10)
        expect(instanceGeneration("r9g.2xlarge")).toBe(9)
        expect(instanceGeneration("r8g.2xlarge")).toBe(8)
        const list = [
            mkSize("r8g.2xlarge", 8, 64, {arch: "arm64"}),
            mkSize("r9g.2xlarge", 8, 64, {arch: "arm64"}),
            mkSize("r10g.2xlarge", 8, 64, {arch: "arm64"}),
        ]
        const rates: Record<string, number> = {"r8g.2xlarge": 0.40, "r9g.2xlarge": 0.45, "r10g.2xlarge": 0.50}
        expect(sortSizes(list, t => rates[t]).map(t => t.InstanceType)).toEqual([
            "r10g.2xlarge",
            "r9g.2xlarge",
            "r8g.2xlarge",
        ])
    })

    it("puts startable older generations ahead of unavailable newest generations", () => {
        const list = [
            mkSize("r10g.2xlarge", 8, 64, {arch: "arm64", level: "unavailable"}),
            mkSize("r9g.2xlarge", 8, 64, {arch: "arm64", level: "limited"}),
            mkSize("r8g.2xlarge", 8, 64, {arch: "arm64", level: "available"}),
            mkSize("r7g.2xlarge", 8, 64, {arch: "arm64"}),
        ]
        const rates: Record<string, number> = {"r10g.2xlarge": 0.5, "r9g.2xlarge": 0.45, "r8g.2xlarge": 0.4, "r7g.2xlarge": 0.35}
        expect(sortSizes(list, t => rates[t]).map(t => t.InstanceType)).toEqual([
            "r8g.2xlarge",
            "r7g.2xlarge",
            "r9g.2xlarge",
            "r10g.2xlarge",
        ])
    })

    it("falls back to a previous-generation size in plainSizes when the newest generation is unavailable", () => {
        const list = [
            mkSize("m8i.2xlarge", 8, 32, {level: "unavailable"}),
            mkSize("m5.2xlarge", 8, 32, {currentGen: false, level: "available"}),
        ]
        const suggested = plainSizes(list, () => 0.4, false)
        expect(suggested.map(s => s.type.InstanceType)).toEqual(["m5.2xlarge"])
    })

    it("handles missing prices safely without breaking generation order", () => {
        const list = [
            mkSize("m8i.2xlarge", 8, 32),
            mkSize("m8a.2xlarge", 8, 32),
            mkSize("m8i.4xlarge", 16, 64),
            mkSize("m7i.2xlarge", 8, 32),
        ]
        const rates: Record<string, number | undefined> = {
            "m8i.2xlarge": undefined,
            "m8a.2xlarge": 0.41,
            "m8i.4xlarge": undefined,
            "m7i.2xlarge": 0.38,
        }
        // Within gen 8: priced m8a.2xlarge comes first, then unpriced smaller m8i.2xlarge, then unpriced m8i.4xlarge;
        // gen 7 stays after gen 8 even though it has a lower price.
        expect(sortSizes(list, t => rates[t]).map(t => t.InstanceType)).toEqual([
            "m8a.2xlarge",
            "m8i.2xlarge",
            "m8i.4xlarge",
            "m7i.2xlarge",
        ])
        // Reflexivity / NaN safety when both prices are missing
        expect(compareSizes(list[0], list[0], () => undefined)).toBe(0)
    })

    it("breaks ties by lowest price then smallest within the same generation", () => {
        const list = [
            mkSize("r8i.2xlarge", 8, 64),
            mkSize("m8i.2xlarge", 8, 32),
            mkSize("m8a.2xlarge", 8, 32),
            mkSize("m8a.xlarge", 4, 16),
        ]
        const rates: Record<string, number> = {
            "r8i.2xlarge": 0.50,
            "m8i.2xlarge": 0.42,
            "m8a.2xlarge": 0.42,
            "m8a.xlarge": 0.21,
        }
        expect(sortSizes(list, t => rates[t]).map(t => t.InstanceType)).toEqual([
            "m8a.xlarge",
            "m8a.2xlarge",
            "m8i.2xlarge",
            "r8i.2xlarge",
        ])
    })

    it("groups sizes by family with newest generation families first and older families below", () => {
        const list = [
            mkSize("r8g.2xlarge", 8, 64, {arch: "arm64"}),
            mkSize("r8g.xlarge", 4, 32, {arch: "arm64"}),
            mkSize("r10g.xlarge", 4, 32, {arch: "arm64"}),
            mkSize("r9g.2xlarge", 8, 64, {arch: "arm64"}),
            mkSize("r9g.xlarge", 4, 32, {arch: "arm64"}),
        ]
        const rates: Record<string, number> = {
            "r10g.xlarge": 0.30,
            "r9g.xlarge": 0.26,
            "r9g.2xlarge": 0.52,
            "r8g.xlarge": 0.24,
            "r8g.2xlarge": 0.48,
        }
        const groups = groupSizesByFamily(list, t => rates[t])
        expect(groups.map(g => g.family)).toEqual(["r10g", "r9g", "r8g"])
        expect(groups[1].sizes.map(s => s.InstanceType)).toEqual(["r9g.xlarge", "r9g.2xlarge"])
    })

    it("orders sizesFor newest startable generation first and respects desktop zone", () => {
        const list = [
            mkSize("m9i.4xlarge", 16, 64, {zoneLevels: {"us-east-1a": "unavailable", "us-east-1b": "available"}}),
            mkSize("m8i.4xlarge", 16, 64, {zoneLevels: {"us-east-1a": "available"}}),
            mkSize("m7i.4xlarge", 16, 64, {zoneLevels: {"us-east-1a": "available"}}),
        ]
        const ordered = sizesFor(list, {vcpus: 16, gib: 64, gpu: ""}, () => 0.9, "us-east-1a")
        expect(ordered.map(t => t.InstanceType)).toEqual(["m8i.4xlarge", "m7i.4xlarge", "m9i.4xlarge"])
    })

    it("compares ARM and x64 like for like using newest startable generation at the same size", () => {
        const arm = [mkSize("m7g.xlarge", 4, 16, {arch: "arm64"}), mkSize("m8g.xlarge", 4, 16, {arch: "arm64"})]
        const x64 = [mkSize("m7i.xlarge", 4, 16), mkSize("m8i.xlarge", 4, 16)]
        const rates: Record<string, number> = {"m7g.xlarge": 0.14, "m8g.xlarge": 0.16, "m7i.xlarge": 0.19, "m8i.xlarge": 0.20}
        const result = compareNeedPrices({
            arm: {offered: arm, rateOf: t => rates[t]},
            x64: {offered: x64, rateOf: t => rates[t]},
        })
        expect(result.prices.arm?.instanceType).toBe("m8g.xlarge")
        expect(result.prices.x64?.instanceType).toBe("m8i.xlarge")
        expect(result.x64DiffPct).toBe(25)
    })

    it("always picks the cheapest offered GPU size for the from price, even when a newer generation exists", () => {
        const arm = [mkSize("m8g.xlarge", 4, 16, {arch: "arm64"})]
        const x64 = [mkSize("m8i.xlarge", 4, 16)]
        const gpu = [
            mkSize("g6.xlarge", 4, 16, {gpu: {name: "L4", maker: "NVIDIA"}}),
            mkSize("g4dn.xlarge", 4, 16, {gpu: {name: "T4", maker: "NVIDIA"}}),
            mkSize("g6.2xlarge", 8, 32, {gpu: {name: "L4", maker: "NVIDIA"}}),
        ]
        const rates: Record<string, number> = {
            "m8g.xlarge": 0.16,
            "m8i.xlarge": 0.24,
            "g6.xlarge": 0.80,
            "g4dn.xlarge": 0.53,
            "g6.2xlarge": 0.98,
        }
        const result = compareNeedPrices({
            arm: {offered: arm, rateOf: t => rates[t]},
            x64: {offered: x64, rateOf: t => rates[t]},
            gpu: {offered: gpu, rateOf: t => rates[t]},
        })
        expect(result.prices.gpu).toMatchObject({instanceType: "g4dn.xlarge", rate: 0.53})
        expect(result.prices.arm).toMatchObject({instanceType: "m8g.xlarge", rate: 0.16})
        expect(result.prices.x64).toMatchObject({instanceType: "m8i.xlarge", rate: 0.24})
    })
})

describe("non-silent gap explanations", () => {
    const clusterSizes: InstanceTypeRecord[] = [
        mkSize("m8i.2xlarge", 8, 32),
        mkSize("r9g.2xlarge", 8, 64, {arch: "arm64"}),
        mkSize("g6.2xlarge", 8, 32, {gpu: {name: "L4", maker: "NVIDIA"}}),
        mkSize("g4ad.2xlarge", 8, 32, {gpu: {name: "Radeon Pro V520", maker: "AMD"}}),
        mkSize("m8i.large", 2, 8, {hibernation: false}),
    ]
    const x64Linux: DesktopConstraints = {
        architecture: "x86_64",
        gpu: "NO_GPU",
        baseOs: "rocky9",
        hibernationEnabled: false,
    }

    it("states scope and honest Linux vs Windows disk/home folder notes", () => {
        expect(desktopScopeNote(x64Linux)).toBe(
            "This desktop is x64 without a GPU. Its disk and everything on it stay when you resize."
        )
        expect(newDesktopDiskNote("rocky9")).toBe(
            "A new desktop starts with an empty disk; your home folder and shared storage come along."
        )
        expect(newDesktopDiskNote("windows2022")).toBe(
            "A new desktop starts with an empty disk; only shared storage drives come along."
        )
    })

    it("builds plain reason lines for ARM, GPU, and blocked types on an x64 desktop", () => {
        const reasons = excludedSizeReasons(x64Linux, clusterSizes, ["g5", "m5.large"])
        expect(reasons.map(r => r.text)).toEqual([
            "ARM sizes are not shown because this desktop is x64.",
            "GPU sizes are not shown because this desktop has no GPU.",
            "Blocked by an administrator on this cluster: g5, m5.large.",
        ])
        expect(reasons[0].actionLabel).toBe("New desktop on ARM")
        expect(reasons[1].actionLabel).toBe("New desktop with a GPU")
        expect(reasons[2].actionLabel).toBeUndefined()
    })

    it("explains searched types the desktop cannot take or that an administrator blocked", () => {
        const arm = explainMissingType("r9g", clusterSizes, ["g5"], x64Linux, "resize")
        expect(arm.message).toBe("r9g uses an ARM processor. This desktop is x64 and cannot switch to ARM.")
        expect(arm.need).toBe("arm")
        expect(arm.actionLabel).toBe("New desktop on ARM")

        const gpu = explainMissingType("g6.2xlarge", clusterSizes, ["g5"], x64Linux, "resize")
        expect(gpu.message).toBe("g6.2xlarge has a GPU. This desktop was created without a GPU and cannot add one.")
        expect(gpu.need).toBe("gpu")
        expect(gpu.actionLabel).toBe("New desktop with a GPU")

        const blocked = explainMissingType("g5.2xlarge", clusterSizes, ["g5"], x64Linux, "resize")
        expect(blocked.message).toBe("g5.2xlarge is blocked by an administrator on this cluster.")
        expect(blocked.need).toBeUndefined()

        const nvidiaDesktop: DesktopConstraints = {
            architecture: "x86_64",
            gpu: "NVIDIA",
            baseOs: "rocky9",
            hibernationEnabled: false,
        }
        const amdGpu = explainMissingType("g4ad", clusterSizes, [], nvidiaDesktop, "resize")
        expect(amdGpu.message).toBe("g4ad uses a different GPU maker. This desktop has NVIDIA drivers and cannot switch GPU makers.")

        const notOffered = explainMissingType("p5.48xlarge", clusterSizes, [], x64Linux, "resize")
        expect(notOffered.message).toBe("p5.48xlarge is not offered on this cluster.")
    })
})
