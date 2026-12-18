import {useEffect, useState} from "react";
import {AppContext} from "../../common";
import {SharedStorageFileSystem} from "../../common/shared-storage-utils";
import {GetMyCostsResult} from "../../client/data-model";
import {StorageUsageResult} from "../../client/file-browser-client";
import {personalCostsCache} from "../../client/personal-costs-cache";
import {storageSize} from "./storage-usage";
import {sentenceCase} from "../../ui";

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

type Quota = NonNullable<StorageUsageResult['quotas']>[number]

/**
 * One tile per shared file system mounted for the whole cluster, or one the person has a quota or cost share on.
 * Quotas are keyed by the shared-storage entry name; cost shares by file system id, which several entries can share.
 * shortcut: a share on a file system that backs several entries is shown on the entry the person has a quota on (else
 * the first), not split; split it when the cost report attributes per volume.
 */
export function buildTiles(sharedStorage: any, homeDir: string, quotas: Quota[] = [], costs?: GetMyCostsResult): FilesystemTile[] {
    const systems = Object.keys(sharedStorage ?? {})
        .filter(key => sharedStorage[key] && typeof sharedStorage[key] === 'object' && sharedStorage[key].provider)
        .map(key => new SharedStorageFileSystem(key, sharedStorage[key]))
        .filter(fs => !!fs.getMountDirectory())
    const shares = new Map<string, number>()
    for (const share of costs?.current?.storage ?? []) {
        const amount = share.amount ?? share.cost
        if (amount != null) shares.set(share.filesystem, (shares.get(share.filesystem) ?? 0) + amount)
    }
    const quotaFor = (name: string) => {
        const rows = quotas.filter(quota => quota.target === name)
        // a qtree's row repeats bytes its volume's row already counts
        const volumes = rows.filter(quota => !quota.qtree)
        const counted = volumes.length > 0 ? volumes : rows
        if (counted.length === 0) return {}
        const limits = counted.map(quota => quota.limit_bytes).filter((limit): limit is number => limit != null)
        return {
            usedBytes: counted.reduce((sum, quota) => sum + quota.used_bytes, 0),
            limitBytes: limits.length > 0 ? Math.max(...limits) : undefined
        }
    }
    const shareOwner = new Map<string, string>()
    for (const fs of systems) {
        const id = fs.getFileSystemId()
        if (!id || !shares.has(id)) continue
        const current = shareOwner.get(id)
        if (current == null || (quotaFor(fs.getName()).usedBytes != null && quotaFor(current).usedBytes == null)) shareOwner.set(id, fs.getName())
    }
    const titleOf = (name: string) => tileTitle(systems.find(fs => fs.getName() === name)!.getTitle())
    return systems.map(fs => {
        const mount = fs.getMountDirectory()
        const id = fs.getFileSystemId()
        const quota = quotaFor(fs.getName())
        const owner = id ? shareOwner.get(id) : undefined
        const monthly = owner === fs.getName() ? shares.get(id!) : undefined
        return {
            name: fs.getName(),
            title: tileTitle(fs.getTitle()),
            path: homeDir && (homeDir === mount || homeDir.startsWith(`${mount}/`)) ? homeDir : mount,
            ...quota,
            monthly,
            costNote: monthly != null || costs == null ? undefined
                : owner != null ? `Cost shown on ${titleOf(owner)}`
                : fs.getScope().includes('project') ? 'Billed to projects'
                : 'No cost share reported'
        }
    }).filter(tile => {
        const fs = systems.find(item => item.getName() === tile.name)!
        return fs.getScope().includes('cluster') || tile.usedBytes != null || tile.monthly != null
    })
}

const money = (amount: number, currency: string) => new Intl.NumberFormat(undefined, {style: 'currency', currency}).format(amount)

export interface FilesystemTilesProps {
    homeDir: string
    cwd: string
    onOpen: (path: string) => void
}

/** The file systems you can browse, with what they hold of yours and what that costs. */
export default function FilesystemTiles({homeDir, cwd, onOpen}: FilesystemTilesProps) {
    const [settings, setSettings] = useState<any>(null)
    const [quotas, setQuotas] = useState<Quota[]>([])
    const [costs, setCosts] = useState<GetMyCostsResult>()

    useEffect(() => {
        let active = true
        const context = AppContext.get()
        context.getClusterSettingsService().getSharedStorageSettings()
            .then(value => active && setSettings(value)).catch(() => undefined)
        // one read: quotas come back with the first answer, even while the folder sizes are still computing
        context.client().fileBrowser().getStorageUsage({})
            .then(usage => active && setQuotas(usage.quotas ?? [])).catch(() => undefined)
        const unsubscribe = personalCostsCache().subscribe(value => active && setCosts(value), () => undefined)
        return () => {
            active = false
            unsubscribe()
        }
    }, [])

    const tiles = buildTiles(settings, homeDir, quotas, costs)
    if (tiles.length === 0) return null
    const currency = costs?.currency || 'USD'
    return <div className="idea-fs-tiles" role="group" aria-label="File systems">
        {tiles.map(tile => {
            const here = cwd === tile.path || cwd.startsWith(`${tile.path}/`)
            const percent = tile.usedBytes != null && tile.limitBytes ? Math.min(100, tile.usedBytes / tile.limitBytes * 100) : null
            return <button key={tile.name} type="button" className="idea-fs-tile" aria-current={here ? 'true' : undefined}
                           onClick={() => onOpen(tile.path)}>
                <span className="idea-fs-tile__name">{tile.title}</span>
                <span className="idea-fs-tile__path mono">{tile.path}</span>
                {tile.monthly != null
                    ? <span className="idea-fs-tile__cost">
                        <span className="idea-fs-tile__money mono">{'\u2248 '}{money(tile.monthly, currency)}</span> est. share<span className="idea-fs-tile__when"> this month</span>
                    </span>
                    : tile.costNote && <span className="idea-fs-tile__cost">{tile.costNote}</span>}
                <span className={tile.usedBytes == null ? 'idea-fs-tile__usage' : 'idea-fs-tile__usage mono'}>
                    {tile.usedBytes == null ? 'Quota not reported'
                        : tile.limitBytes ? `${storageSize(tile.usedBytes)} of ${storageSize(tile.limitBytes)} quota`
                        : `${storageSize(tile.usedBytes)} used, no limit`}
                    {/* near full is a status, so it is said in words as well as by the bar's colour */}
                    {percent != null && percent >= 90 && <span className={percent >= 100 ? 'idea-fs-tile__full' : 'idea-fs-tile__near'}>{` · ${Math.floor(percent)}% used`}</span>}
                </span>
                {percent != null && <span className="idea-fs-tile__bar" aria-hidden="true">
                    <span style={{width: `${percent}%`}} data-high={percent >= 100 ? 'full' : percent >= 90 ? 'true' : undefined}/>
                </span>}
            </button>
        })}
    </div>
}
