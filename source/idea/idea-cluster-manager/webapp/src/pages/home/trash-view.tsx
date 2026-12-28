import React, {useMemo, useState} from "react";
import {Alert, Box, Button, Header, Icon, Modal, SpaceBetween, Table} from "../../ui";
import type {TableProps} from "../../ui";
import type {TrashEntry} from "../../client/file-browser-client";
import {storageSize} from "./storage-usage";
import {summarizeTrashSize} from "./free-space-view";

const SHORT_DATE = new Intl.DateTimeFormat(undefined, {month: "short", day: "numeric"})

/** Capitalizes the first character of a phrase when starting a sentence. */
function sentenceStart(text: string): string {
    return text.length > 0 ? `${text[0].toUpperCase()}${text.slice(1)}` : text
}

/**
 * Formats when a trash entry empties automatically, in plain relative terms plus its date.
 */
export function formatEmptiesAt(emptiesAtSeconds: number, nowMs: number = Date.now()): string {
    const emptiesMs = emptiesAtSeconds * 1000
    const diffDays = Math.ceil((emptiesMs - nowMs) / 86_400_000)
    const dateText = SHORT_DATE.format(new Date(emptiesMs))
    if (diffDays <= 0) {
        return `Soon (${dateText})`
    }
    if (diffDays === 1) {
        return `Tomorrow (${dateText})`
    }
    return `In ${diffDays} days (${dateText})`
}

/** Parent directory of an absolute path, or "/" for top-level entries. */
function parentDirectory(path: string): string {
    const slash = path.lastIndexOf("/")
    if (slash <= 0) {
        return "/"
    }
    return path.slice(0, slash)
}

export interface EmptyTrashModalProps {
    visible: boolean
    /** Entries to delete permanently; when subset is false, represents the entire trash. */
    entries: TrashEntry[]
    subset?: boolean
    busy?: boolean
    error?: string | null
    onCancel: () => void
    onConfirm: () => void
}

/**
 * Confirmation dialog for emptying trash (or permanently deleting selected trash items).
 * Shows exact item count and known size, states that deletion is permanent and runs in the background.
 */
export function EmptyTrashModal({
    visible,
    entries,
    subset = false,
    busy = false,
    error = null,
    onCancel,
    onConfirm
}: EmptyTrashModalProps) {
    const summary = useMemo(() => summarizeTrashSize(entries), [entries])
    const itemWord = summary.count === 1 ? "item" : "items"
    const header = subset ? "Delete permanently from trash" : "Empty trash"
    const confirmLabel = subset ? "Delete permanently" : "Empty trash"

    return (
        <Modal
            visible={visible}
            size="small"
            header={header}
            onDismiss={() => {
                if (!busy) {
                    onCancel()
                }
            }}
            footer={
                <Box float="right">
                    <SpaceBetween direction="horizontal" size="xs">
                        <Button disabled={busy} onClick={onCancel}>Cancel</Button>
                        <Button
                            variant="primary"
                            className="ui-btn--danger"
                            loading={busy}
                            disabled={summary.count === 0}
                            onClick={onConfirm}
                        >
                            {confirmLabel}
                        </Button>
                    </SpaceBetween>
                </Box>
            }
        >
            <SpaceBetween size="m">
                <Box>
                    {`Permanently delete ${summary.count.toLocaleString()} ${itemWord} (${summary.text}) from trash? This can't be undone and runs in the background.`}
                </Box>
                {error && <Alert type="error">{error}</Alert>}
            </SpaceBetween>
        </Modal>
    )
}

export interface TrashViewProps {
    entries: TrashEntry[]
    retentionDays: number
    loading: boolean
    error: string | null
    onRefresh: () => void
    onRestore: (ids: string[]) => Promise<void>
    onEmptyAll: () => void
    onDeleteSelected: (entries: TrashEntry[]) => void
}

/**
 * Trash view inside Files: what was moved, where it came from, size, when it empties,
 * Restore, and Empty now.
 */
export default function TrashView({
    entries,
    retentionDays,
    loading,
    error,
    onRefresh,
    onRestore,
    onEmptyAll,
    onDeleteSelected
}: TrashViewProps) {
    const [selectedIds, setSelectedIds] = useState<string[]>([])
    const [restoringIds, setRestoringIds] = useState<ReadonlySet<string>>(new Set())

    const selectedEntries = useMemo(
        () => entries.filter((entry) => selectedIds.includes(entry.id)),
        [entries, selectedIds]
    )
    const summary = useMemo(() => summarizeTrashSize(entries), [entries])

    const handleRestore = async (ids: string[]) => {
        if (ids.length === 0) {
            return
        }
        setRestoringIds(new Set(ids))
        try {
            await onRestore(ids)
            setSelectedIds((current) => current.filter((id) => !ids.includes(id)))
        } finally {
            setRestoringIds(new Set())
        }
    }

    const columns: TableProps.ColumnDefinition<TrashEntry>[] = [
        {
            id: "name",
            header: "Name",
            isRowHeader: true,
            cell: (entry) => (
                <span className="soca-file-browser-name idea-trash__name" title={entry.original_path}>
                    <Icon name={entry.is_dir ? "folder" : "file"}/>
                    <span className="soca-file-browser-name-text">{entry.name}</span>
                </span>
            )
        },
        {
            id: "origin",
            header: "From",
            hideBelow: 960,
            cell: (entry) => (
                <span className="mono idea-trash__origin" title={entry.original_path}>
                    {parentDirectory(entry.original_path)}
                </span>
            )
        },
        {
            id: "size",
            header: "Size",
            align: "end",
            nowrap: true,
            cell: (entry) => (
                <span
                    className="mono"
                    title={entry.files != null ? `${entry.files.toLocaleString()} files` : undefined}
                >
                    {entry.bytes == null ? "Not measured" : storageSize(entry.bytes)}
                </span>
            )
        },
        {
            id: "empties",
            header: "Empties",
            nowrap: true,
            cell: (entry) => <span className="mono">{formatEmptiesAt(entry.empties_at)}</span>
        },
        {
            id: "restore",
            header: "Action",
            align: "end",
            nowrap: true,
            cell: (entry) => (
                <Button
                    iconName="undo"
                    disabled={restoringIds.has(entry.id)}
                    loading={restoringIds.has(entry.id)}
                    onClick={() => { void handleRestore([entry.id]) }}
                >
                    Restore
                </Button>
            )
        }
    ]

    const headerActions = selectedEntries.length > 0 ? (
        <div className="idea-selection-bar" role="toolbar" aria-label="Trash selection actions">
            <span className="idea-selection-bar__count" aria-live="polite">
                {`${selectedEntries.length.toLocaleString()} selected`}
            </span>
            <Button
                iconName="undo"
                disabled={restoringIds.size > 0}
                onClick={() => { void handleRestore(selectedEntries.map((entry) => entry.id)) }}
            >
                Restore
            </Button>
            <Button
                iconName="trash"
                onClick={() => onDeleteSelected(selectedEntries)}
            >
                Delete permanently
            </Button>
            <Button variant="icon" iconName="close" ariaLabel="Clear selection" onClick={() => setSelectedIds([])}/>
        </div>
    ) : (
        <div className="idea-files-toolbar">
            <Button variant="icon" iconName="refresh" ariaLabel="Refresh trash" onClick={onRefresh}/>
            {entries.length > 0 && (
                <Button iconName="trash" onClick={onEmptyAll}>Empty now</Button>
            )}
        </div>
    )

    return (
        <SpaceBetween size="m">
            {error && (
                <Alert type="error" action={<Button onClick={onRefresh}>Try again</Button>}>
                    {error}
                </Alert>
            )}
            <Table
                variant="container"
                loading={loading}
                loadingText="Loading trash"
                items={entries}
                trackBy="id"
                sortingDisabled
                selectionType="multi"
                phoneSelectionBar
                selectedItems={selectedEntries}
                onSelectionChange={(event) => setSelectedIds(event.detail.selectedItems.map((entry) => entry.id))}
                columnDefinitions={columns}
                empty={
                    <Box textAlign="center" color="inherit">
                        <Box padding={{bottom: "xs"}} color="inherit">Trash is empty.</Box>
                        <Box color="text-body-secondary" fontSize="body-s">
                            {`Items moved to trash stay here for ${retentionDays} days before they are emptied.`}
                        </Box>
                    </Box>
                }
                ariaLabels={{
                    tableLabel: "Trash",
                    selectionGroupLabel: "Trash selection",
                    allItemsSelectionLabel: () => "Select all items in trash",
                    itemSelectionLabel: (_data, entry) => `Select ${entry.name}`
                }}
                header={
                    <Header
                        counter={`(${entries.length.toLocaleString()})`}
                        description={entries.length > 0
                            ? `${sentenceStart(summary.text)}. Emptied automatically after ${retentionDays} days. Items in trash still count toward your quota.`
                            : undefined}
                        actions={headerActions}
                    >
                        Trash
                    </Header>
                }
            />
        </SpaceBetween>
    )
}
