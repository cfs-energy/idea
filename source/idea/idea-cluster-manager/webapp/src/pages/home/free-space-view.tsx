import React, {useMemo, useState} from "react";
import {Alert, Box, Button, Checkbox, Container, Header, Link, ProgressBar, SpaceBetween, Table} from "../../ui";
import type {TableProps} from "../../ui";
import type {StorageFolderUsage, StorageStudyProgress, StorageUsageResult, TrashEntry} from "../../client/file-browser-client";
import type {FilesystemTile} from "./filesystem-tiles";
import {storageScanSentence, storageSize} from "./storage-usage";

const FULL_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric"
})

/**
 * Formats a unix timestamp in seconds as "Today", "Yesterday", or "N days ago",
 * with the full calendar date returned for a tooltip.
 */
export function formatRelativeDay(timestamp: number | null, nowMs: number = Date.now()): {text: string; title?: string} {
    if (timestamp == null) {
        return {text: "No files"}
    }
    const date = new Date(timestamp * 1000)
    if (Number.isNaN(date.getTime())) {
        return {text: "\u2013"}
    }
    const now = new Date(nowMs)
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
    const diffDays = Math.max(0, Math.round((startOfToday - startOfDate) / 86_400_000))
    const title = FULL_DATE_FORMAT.format(date)
    if (diffDays === 0) {
        return {text: "Today", title}
    }
    if (diffDays === 1) {
        return {text: "Yesterday", title}
    }
    return {text: `${diffDays.toLocaleString()} days ago`, title}
}

/** Summarizes total known bytes across trash entries, noting when any entry is unmeasured. */
export function summarizeTrashSize(entries: ReadonlyArray<TrashEntry>): {
    count: number
    knownBytes: number
    hasUnknown: boolean
    text: string
} {
    const count = entries.length
    if (count === 0) {
        return {count: 0, knownBytes: 0, hasUnknown: false, text: "0 B"}
    }
    let knownBytes = 0
    let hasUnknown = false
    for (const entry of entries) {
        if (entry.bytes == null) {
            hasUnknown = true
        } else {
            knownBytes += entry.bytes
        }
    }
    if (knownBytes === 0 && hasUnknown) {
        return {count, knownBytes: 0, hasUnknown: true, text: "size not measured yet"}
    }
    const formatted = storageSize(knownBytes)
    return {
        count,
        knownBytes,
        hasUnknown,
        text: hasUnknown ? `at least ${formatted}` : formatted
    }
}

function formatFolderSize(item: StorageFolderUsage, fromAnalytics: boolean): string {
    if (item.unreadable) {
        return "No access"
    }
    if (item.measured === false) {
        return "Not measured yet"
    }
    const value = storageSize(item.bytes)
    if (item.partial) {
        return `At least ${value}`
    }
    return fromAnalytics ? `~${value}` : value
}

/**
 * Returns a quiet secondary path line only when it adds location context beyond the folder's name
 * directly under home. Direct children of `home` return null so rows stay single-line.
 */
export function folderPathHint(item: StorageFolderUsage, home?: string): string | null {
    const normalizedPath = item.path.replace(/\/+$/, "")
    if (!normalizedPath || normalizedPath === item.name) {
        return null
    }
    const normalizedHome = home ? home.replace(/\/+$/, "") : ""
    if (normalizedHome && normalizedPath === `${normalizedHome}/${item.name}`) {
        return null
    }
    if (normalizedHome && normalizedPath.startsWith(`${normalizedHome}/`)) {
        const relative = normalizedPath.slice(normalizedHome.length + 1)
        const slash = relative.lastIndexOf("/")
        return slash > 0 ? relative.slice(0, slash) : null
    }
    const slash = normalizedPath.lastIndexOf("/")
    return slash > 0 ? normalizedPath.slice(0, slash) : normalizedPath
}

type QuotaRow = NonNullable<StorageUsageResult["quotas"]>[number]

/** Picks the single quota and display title for the file system being cleaned (home). */
function pickCleanedQuota(
    usage: StorageUsageResult | null,
    tiles: ReadonlyArray<FilesystemTile>
): {quota: QuotaRow | null; title: string} {
    const home = usage?.home ? usage.home.replace(/\/+$/, "") : ""
    let matchedTile: FilesystemTile | null = null
    if (home) {
        for (const tile of tiles) {
            const tilePath = tile.path.replace(/\/+$/, "")
            if (home === tilePath || home.startsWith(`${tilePath}/`)) {
                if (matchedTile == null || tilePath.length > matchedTile.path.length) {
                    matchedTile = tile
                }
            }
        }
    }
    const quotas = usage?.quotas ?? []
    const volumes = quotas.filter((quota) => !quota.qtree)
    const pool = volumes.length > 0 ? volumes : quotas
    let selected: QuotaRow | null = null
    if (matchedTile != null) {
        selected = pool.find((quota) => quota.target === matchedTile.name)
            ?? quotas.find((quota) => quota.target === matchedTile.name)
            ?? null
    }
    if (selected == null && pool.length > 0) {
        selected = pool[0]
    }
    return {
        quota: selected,
        title: matchedTile?.title ?? "Quota"
    }
}

function StudyProgress({progress}: {progress: StorageStudyProgress}) {
    const seconds = Math.max(0, Math.round(Date.now() / 1000 - progress.started_at))
    return (
        <div role="status" aria-label="Storage study progress">
            <SpaceBetween size="xs">
                <ProgressBar
                    value={progress.total > 0 ? Math.min(100, (progress.done / progress.total) * 100) : 0}
                    label={progress.step}
                    additionalInfo={`${progress.done.toLocaleString()} of ${progress.total.toLocaleString()} folders checked \u00b7 ${seconds} s so far`}
                />
            </SpaceBetween>
        </div>
    )
}

export interface FreeSpaceViewProps {
    usage: StorageUsageResult | null
    usageLoading: boolean
    usageError: string | null
    trashEntries: TrashEntry[]
    trashLoading: boolean
    tiles?: FilesystemTile[]
    onRefresh: () => void
    onOpenFolder: (path: string) => void
    onTrashPaths: (paths: string[]) => Promise<string[] | void>
    onEmptyTrash: () => void
}

/**
 * "Free up space" view inside Files: one quota line for the file system being cleaned,
 * one trash total with Empty now, and one biggest-first folder list with a quiet
 * "Unchanged for 90 days" filter, multi-select running total, and Move to trash.
 */
export default function FreeSpaceView({
    usage,
    usageLoading,
    usageError,
    trashEntries,
    trashLoading,
    tiles = [],
    onRefresh,
    onOpenFolder,
    onTrashPaths,
    onEmptyTrash
}: FreeSpaceViewProps) {
    const [selectedPaths, setSelectedPaths] = useState<string[]>([])
    const [onlyUnchanged, setOnlyUnchanged] = useState(false)
    const [trashing, setTrashing] = useState(false)

    const fromAnalytics = usage?.source === "analytics"

    // Deduplicate across `largest` and top-level `folders`, sorted biggest first.
    const allFolders = useMemo<StorageFolderUsage[]>(() => {
        const byPath = new Map<string, StorageFolderUsage>()
        for (const item of usage?.largest ?? []) {
            byPath.set(item.path, item)
        }
        for (const item of usage?.folders ?? []) {
            if (!byPath.has(item.path)) {
                byPath.set(item.path, item)
            }
        }
        return [...byPath.values()]
            .filter((item) => !item.unreadable)
            .sort((a, b) => b.bytes - a.bytes)
    }, [usage])

    const visibleFolders = useMemo(
        () => (onlyUnchanged ? allFolders.filter((item) => item.unchanged_90_days_bytes > 0) : allFolders),
        [allFolders, onlyUnchanged]
    )

    const visibleByPath = useMemo(() => {
        const map = new Map<string, StorageFolderUsage>()
        for (const item of visibleFolders) {
            map.set(item.path, item)
        }
        return map
    }, [visibleFolders])

    const selectedVisibleItems = useMemo(
        () => visibleFolders.filter((item) => selectedPaths.includes(item.path)),
        [visibleFolders, selectedPaths]
    )

    const selectedSummary = useMemo(() => {
        let bytes = 0
        let partial = false
        for (const folder of selectedVisibleItems) {
            bytes += folder.bytes
            if (folder.partial) {
                partial = true
            }
        }
        return {count: selectedVisibleItems.length, bytes, partial}
    }, [selectedVisibleItems])

    const {quota: homeQuota, title: quotaTitle} = useMemo(
        () => pickCleanedQuota(usage, tiles),
        [usage, tiles]
    )
    const quotaPercent = homeQuota != null && homeQuota.limit_bytes != null && homeQuota.limit_bytes > 0
        ? Math.min(100, (homeQuota.used_bytes / homeQuota.limit_bytes) * 100)
        : null

    const trashSummary = useMemo(() => summarizeTrashSize(trashEntries), [trashEntries])
    const scanSentence = usage != null ? storageScanSentence(usage) : null
    const sizesUnavailable = usage?.state === "unavailable"

    const runTrash = async (paths: string[]) => {
        if (paths.length === 0 || trashing) {
            return
        }
        setTrashing(true)
        try {
            const trashed = await onTrashPaths(paths)
            const removed = new Set(Array.isArray(trashed) ? trashed : paths)
            if (removed.size > 0) {
                setSelectedPaths((current) => current.filter((path) => !removed.has(path)))
            }
        } catch {
            // Keep the selection intact when the server refuses the request.
        } finally {
            setTrashing(false)
        }
    }

    const columns: TableProps.ColumnDefinition<StorageFolderUsage>[] = [
        {
            id: "folder",
            header: "Folder",
            isRowHeader: true,
            cell: (item) => {
                const hint = folderPathHint(item, usage?.home)
                return (
                    <div className="idea-cleanup__folder">
                        <Link
                            href={`#/home/file-browser?cwd=${encodeURIComponent(item.path)}`}
                            onFollow={(event) => {
                                event.preventDefault()
                                onOpenFolder(item.path)
                            }}
                        >
                            <span className="mono">{item.name}</span>
                        </Link>
                        {hint != null && (
                            <span className="idea-cleanup__path mono">{hint}</span>
                        )}
                    </div>
                )
            }
        },
        {
            id: "size",
            header: "Size",
            align: "end",
            nowrap: true,
            cell: (item) => <span className="mono">{formatFolderSize(item, fromAnalytics)}</span>
        },
        {
            id: "unchanged",
            header: "Unchanged for 90 days",
            align: "end",
            nowrap: true,
            cell: (item) => {
                if (item.measured === false || item.unchanged_90_days_bytes <= 0) {
                    return <span className="mono">{"\u2013"}</span>
                }
                return (
                    <span className="mono">
                        {`${item.partial ? "At least " : ""}${storageSize(item.unchanged_90_days_bytes)}`}
                    </span>
                )
            }
        },
        {
            id: "newest",
            header: "Last changed",
            nowrap: true,
            hideBelow: 560,
            cell: (item) => {
                if (item.measured === false) {
                    return <span>{"\u2013"}</span>
                }
                const age = formatRelativeDay(item.newest_mtime)
                return <span title={age.title}>{age.text}</span>
            }
        }
    ]

    const tableHeaderActions = selectedSummary.count > 0 ? (
        <div className="idea-selection-bar" role="toolbar" aria-label="Selected folders to free up">
            <span className="idea-selection-bar__count" aria-live="polite">
                {`${selectedSummary.count.toLocaleString()} selected \u00b7 ${selectedSummary.partial ? "At least " : ""}${storageSize(selectedSummary.bytes)}`}
            </span>
            <Button
                variant="primary"
                iconName="trash"
                disabled={trashing}
                loading={trashing}
                onClick={() => { void runTrash(selectedVisibleItems.map((item) => item.path)) }}
            >
                Move to trash
            </Button>
            <Button
                variant="icon"
                iconName="close"
                ariaLabel="Clear selection"
                disabled={trashing}
                onClick={() => setSelectedPaths([])}
            />
        </div>
    ) : (
        <Button
            variant="icon"
            iconName="refresh"
            ariaLabel="Refresh folder sizes"
            disabled={usage?.progress?.running}
            onClick={onRefresh}
        />
    )

    return (
        <SpaceBetween size="m">
            <Container>
                <SpaceBetween size="m">
                    <div className="idea-cleanup__summary">
                        <div className="idea-cleanup__quota">
                            <div className="idea-cleanup__label">{quotaTitle}</div>
                            {homeQuota != null ? (
                                <div className="idea-cleanup__quota-row">
                                    <div className="mono">
                                        {storageSize(homeQuota.used_bytes)}
                                        {homeQuota.limit_bytes != null ? ` of ${storageSize(homeQuota.limit_bytes)} quota` : " used, no limit"}
                                        {quotaPercent != null && (
                                            <span className={quotaPercent >= 100 ? "idea-fs-tile__full" : quotaPercent >= 90 ? "idea-fs-tile__near" : undefined}>
                                                {quotaPercent >= 100 ? " \u00b7 100% full" : ` \u00b7 ${Math.floor(quotaPercent)}%`}
                                            </span>
                                        )}
                                    </div>
                                    {quotaPercent != null && (
                                        <span className="idea-fs-tile__bar" aria-hidden="true">
                                            <span
                                                style={{width: `${quotaPercent}%`}}
                                                data-high={quotaPercent >= 100 ? "full" : quotaPercent >= 90 ? "true" : undefined}
                                            />
                                        </span>
                                    )}
                                </div>
                            ) : (
                                <Box color="text-body-secondary">
                                    {usageLoading ? "Reading quota..." : "Storage quota is not available right now."}
                                </Box>
                            )}
                        </div>

                        <div className="idea-cleanup__trash">
                            <div className="idea-cleanup__label">Trash</div>
                            <div className="idea-cleanup__trash-row">
                                {trashLoading && trashSummary.count === 0 ? (
                                    <Box color="text-body-secondary">Checking trash...</Box>
                                ) : trashSummary.count === 0 ? (
                                    <Box color="text-body-secondary">Trash is empty.</Box>
                                ) : (
                                    <>
                                        <div>
                                            <span className="mono">
                                                {`${trashSummary.count.toLocaleString()} ${trashSummary.count === 1 ? "item" : "items"} \u00b7 ${trashSummary.text}`}
                                            </span>
                                            <div className="idea-cleanup__hint">
                                                Space comes back once the trash is emptied.
                                            </div>
                                        </div>
                                        <Button onClick={onEmptyTrash}>Empty now</Button>
                                    </>
                                )}
                            </div>
                        </div>
                    </div>

                    {usageError && (
                        <Alert type="error" action={<Button onClick={onRefresh}>Try again</Button>}>
                            {usageError}
                        </Alert>
                    )}
                    {usage?.progress?.running && <StudyProgress progress={usage.progress}/>}
                    {sizesUnavailable && (
                        <Alert type="info">
                            {usage.message ?? "Folder sizes are not available right now."}
                        </Alert>
                    )}
                    {scanSentence && <Box color="text-body-secondary" fontSize="body-s">{scanSentence}</Box>}
                </SpaceBetween>
            </Container>

            {!sizesUnavailable && (
                <Table
                    variant="container"
                    loading={usageLoading && usage == null}
                    loadingText="Loading folder sizes"
                    items={visibleFolders}
                    trackBy="path"
                    sortingDisabled
                    selectionType="multi"
                    phoneSelectionBar
                    selectedItems={selectedVisibleItems}
                    onSelectionChange={(event) => {
                        const nextPaths = event.detail.selectedItems
                            .map((item) => item.path)
                            .filter((path) => visibleByPath.has(path))
                        setSelectedPaths(nextPaths)
                    }}
                    columnDefinitions={columns}
                    filter={
                        <div className="idea-cleanup__filter">
                            <Checkbox
                                checked={onlyUnchanged}
                                onChange={(event) => setOnlyUnchanged(event.detail.checked)}
                            >
                                Unchanged for 90 days
                            </Checkbox>
                        </div>
                    }
                    empty={
                        <Box textAlign="center" color="inherit">
                            {usage?.state === "computing"
                                ? "Measuring folder sizes..."
                                : onlyUnchanged
                                    ? "No folders unchanged for 90 days."
                                    : "No folders to clean up here."}
                        </Box>
                    }
                    ariaLabels={{
                        tableLabel: "Folders by size",
                        selectionGroupLabel: "Folders selection",
                        allItemsSelectionLabel: () => "Select all folders",
                        itemSelectionLabel: (_data, item) => `Select ${item.name}`
                    }}
                    header={
                        <Header
                            counter={visibleFolders.length > 0 ? `(${visibleFolders.length})` : undefined}
                            actions={tableHeaderActions}
                        >
                            Folders
                        </Header>
                    }
                />
            )}
        </SpaceBetween>
    )
}
