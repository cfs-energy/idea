import {useEffect, useMemo, useState} from "react";
import {AppContext} from "../../common";
import {SharedStorageFileSystem} from "../../common/shared-storage-utils";
import {GetMyCostsResult} from "../../client/data-model";
import {StorageUsageResult} from "../../client/file-browser-client";
import {personalCostsCache} from "../../client/personal-costs-cache";
import {storageSize} from "./storage-usage";
import {Select, sentenceCase, usePhone} from "../../ui";
import type {SelectProps} from "../../ui";

export interface FilesystemTile {
    name: string
    title: string
    /** where clicking the tile lists */
    path: string
    usedBytes?: number
    limitBytes?: number
    /** this month's share of the file system's cost, when the cost report has one */
    monthly?: number
    /** why a tile shows no share of its own: shown on another tile, or billed to projects */
    costNote?: string
}

/** "Shared Storage - Apps" reads "Shared apps", in line with titles such as "Scratch (Lustre)". */
export function tileTitle(title: string): string {
    const shared = /^shared storage\s*[-\u2013:]\s*(.+)$/i.exec(title.trim())
    return sentenceCase(shared ? `Shared ${shared[1]}` : title.trim())
}

type Quota = NonNullable<StorageUsageResult["quotas"]>[number]

/**
 * One tile per shared file system mounted for the whole cluster, or one the person has a quota or cost share on.
 * Quotas are keyed by the shared-storage entry name; cost shares by file system id, which several entries can share.
 * shortcut: a share on a file system that backs several entries is shown on the entry the person has a quota on (else
 * the first), not split; split it when the cost report attributes per volume.
 */
export function buildTiles(
    sharedStorage: Record<string, unknown> | null | undefined,
    homeDir: string,
    quotas: Quota[] = [],
    costs?: GetMyCostsResult
): FilesystemTile[] {
    if (sharedStorage == null) {
        return []
    }
    const systems = Object.keys(sharedStorage)
        .filter((key) => {
            const value = sharedStorage[key]
            return value != null && typeof value === "object" && "provider" in value && Boolean((value as {provider?: unknown}).provider)
        })
        .map((key) => new SharedStorageFileSystem(key, sharedStorage[key]))
        .filter((fs) => Boolean(fs.getMountDirectory()))
    const shares = new Map<string, number>()
    for (const share of costs?.current?.storage ?? []) {
        const amount = share.amount ?? share.cost
        if (amount != null) {
            shares.set(share.filesystem, (shares.get(share.filesystem) ?? 0) + amount)
        }
    }
    const quotaFor = (name: string) => {
        const rows = quotas.filter((quota) => quota.target === name)
        // a qtree's row repeats bytes its volume's row already counts
        const volumes = rows.filter((quota) => !quota.qtree)
        const counted = volumes.length > 0 ? volumes : rows
        if (counted.length === 0) {
            return {}
        }
        const limits = counted.map((quota) => quota.limit_bytes).filter((limit): limit is number => limit != null)
        return {
            usedBytes: counted.reduce((sum, quota) => sum + quota.used_bytes, 0),
            limitBytes: limits.length > 0 ? Math.max(...limits) : undefined
        }
    }
    const shareOwner = new Map<string, string>()
    for (const fs of systems) {
        const id = fs.getFileSystemId()
        if (!id || !shares.has(id)) {
            continue
        }
        const current = shareOwner.get(id)
        if (current == null || (quotaFor(fs.getName()).usedBytes != null && quotaFor(current).usedBytes == null)) {
            shareOwner.set(id, fs.getName())
        }
    }
    const titleOf = (name: string) => {
        const match = systems.find((fs) => fs.getName() === name)
        return match ? tileTitle(match.getTitle()) : name
    }
    return systems.map((fs) => {
        const mount = fs.getMountDirectory()
        const id = fs.getFileSystemId()
        const quota = quotaFor(fs.getName())
        const owner = id ? shareOwner.get(id) : undefined
        const monthly = owner === fs.getName() && id ? shares.get(id) : undefined
        return {
            name: fs.getName(),
            title: tileTitle(fs.getTitle()),
            path: homeDir && (homeDir === mount || homeDir.startsWith(`${mount}/`)) ? homeDir : mount,
            ...quota,
            monthly,
            costNote: monthly != null || costs == null ? undefined
                : owner != null ? `Cost shown on ${titleOf(owner)}`
                : fs.getScope().includes("project") ? "Billed to projects"
                : "No cost share reported"
        }
    }).filter((tile) => {
        const fs = systems.find((item) => item.getName() === tile.name)
        return Boolean(fs?.getScope().includes("cluster")) || tile.usedBytes != null || tile.monthly != null
    })
}

const money = (amount: number, currency: string) => new Intl.NumberFormat(undefined, {style: "currency", currency}).format(amount)

/** Short usage label shared between desktop tiles and the phone picker. */
function usageLabel(tile: FilesystemTile): string {
    if (tile.usedBytes == null) {
        return "Quota not reported"
    }
    if (tile.limitBytes) {
        const percent = Math.min(100, (tile.usedBytes / tile.limitBytes) * 100)
        const base = `${storageSize(tile.usedBytes)} of ${storageSize(tile.limitBytes)}`
        return percent >= 90 ? `${base} \u00b7 ${Math.floor(percent)}% used` : base
    }
    return `${storageSize(tile.usedBytes)} used, no limit`
}

export interface FilesystemTilesProps {
    homeDir: string
    cwd: string
    onOpen: (path: string) => void
    /** Optional externally loaded quotas so Files does not fetch GetStorageUsage twice. */
    quotas?: Quota[]
    /** Called when tiles change so dialogs (Move/Copy) can offer file systems as quick jumps. */
    onTilesChange?: (tiles: FilesystemTile[]) => void
}

/**
 * The file systems the caller can browse, with quota usage and monthly cost share.
 * On phones, collapses into one compact picker so the file listing sits on the first screen.
 */
export default function FilesystemTiles({homeDir, cwd, onOpen, quotas: externalQuotas, onTilesChange}: FilesystemTilesProps) {
    const phone = usePhone()
    const [settings, setSettings] = useState<Record<string, unknown> | null>(null)
    const [fetchedQuotas, setFetchedQuotas] = useState<Quota[]>([])
    const [costs, setCosts] = useState<GetMyCostsResult>()

    useEffect(() => {
        let active = true
        const context = AppContext.get()
        context.getClusterSettingsService().getSharedStorageSettings()
            .then((value) => {
                if (active && value != null && typeof value === "object") {
                    setSettings(value as Record<string, unknown>)
                }
            }).catch(() => undefined)
        if (externalQuotas == null) {
            // One read: quotas come back with the first answer, even while folder sizes are computing.
            context.client().fileBrowser().getStorageUsage({})
                .then((usage) => {
                    if (active) {
                        setFetchedQuotas(usage.quotas ?? [])
                    }
                }).catch(() => undefined)
        }
        const unsubscribe = personalCostsCache().subscribe(
            (value) => {
                if (active) {
                    setCosts(value)
                }
            },
            () => undefined
        )
        return () => {
            active = false
            unsubscribe()
        }
    }, [externalQuotas == null]) // eslint-disable-line react-hooks/exhaustive-deps

    const quotas = externalQuotas ?? fetchedQuotas
    const tiles = useMemo(() => buildTiles(settings, homeDir, quotas, costs), [settings, homeDir, quotas, costs])

    useEffect(() => {
        onTilesChange?.(tiles)
    }, [tiles, onTilesChange])

    if (tiles.length === 0) {
        return null
    }

    if (phone) {
        const currentTile = tiles.find((tile) => cwd === tile.path || cwd.startsWith(`${tile.path}/`)) ?? tiles[0]
        const options: SelectProps.Option[] = tiles.map((tile) => {
            const percent = tile.usedBytes != null && tile.limitBytes
                ? Math.min(100, (tile.usedBytes / tile.limitBytes) * 100)
                : null
            return {
                value: tile.path,
                label: percent != null && percent >= 90
                    ? `${tile.title} \u00b7 ${Math.floor(percent)}% full`
                    : tile.title,
                description: `${tile.path} \u00b7 ${usageLabel(tile)}`
            }
        })
        const selectedOption = options.find((option) => option.value === currentTile.path) ?? options[0]
        return (
            <div className="idea-fs-picker">
                <Select
                    ariaLabel="File system"
                    options={options}
                    selectedOption={selectedOption}
                    onChange={(event) => {
                        const nextPath = event.detail.selectedOption.value
                        if (nextPath) {
                            onOpen(nextPath)
                        }
                    }}
                />
            </div>
        )
    }

    const currency = costs?.currency || "USD"
    return (
        <div className="idea-fs-tiles" role="group" aria-label="File systems">
            {tiles.map((tile) => {
                const here = cwd === tile.path || cwd.startsWith(`${tile.path}/`)
                const percent = tile.usedBytes != null && tile.limitBytes
                    ? Math.min(100, (tile.usedBytes / tile.limitBytes) * 100)
                    : null
                return (
                    <button
                        key={tile.name}
                        type="button"
                        className="idea-fs-tile"
                        aria-current={here ? "true" : undefined}
                        onClick={() => onOpen(tile.path)}
                    >
                        <span className="idea-fs-tile__name">{tile.title}</span>
                        <span className="idea-fs-tile__path mono">{tile.path}</span>
                        {tile.monthly != null
                            ? (
                                <span className="idea-fs-tile__cost">
                                    <span className="idea-fs-tile__money mono">{"\u2248 "}{money(tile.monthly, currency)}</span>
                                    {" est. share"}
                                    <span className="idea-fs-tile__when">{" this month"}</span>
                                </span>
                            )
                            : tile.costNote && <span className="idea-fs-tile__cost">{tile.costNote}</span>}
                        <span className={tile.usedBytes == null ? "idea-fs-tile__usage" : "idea-fs-tile__usage mono"}>
                            {tile.usedBytes == null
                                ? "Quota not reported"
                                : tile.limitBytes
                                    ? `${storageSize(tile.usedBytes)} of ${storageSize(tile.limitBytes)} quota`
                                    : `${storageSize(tile.usedBytes)} used, no limit`}
                            {/* Near full is a status, so it is said in words as well as by the bar's colour. */}
                            {percent != null && percent >= 90 && (
                                <span className={percent >= 100 ? "idea-fs-tile__full" : "idea-fs-tile__near"}>
                                    {` \u00b7 ${Math.floor(percent)}% used`}
                                </span>
                            )}
                        </span>
                        {percent != null && (
                            <span className="idea-fs-tile__bar" aria-hidden="true">
                                <span
                                    style={{width: `${percent}%`}}
                                    data-high={percent >= 100 ? "full" : percent >= 90 ? "true" : undefined}
                                />
                            </span>
                        )}
                    </button>
                )
            })}
        </div>
    )
}
