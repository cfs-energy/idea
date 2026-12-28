import {useEffect, useMemo, useRef, useState} from "react";
import {Alert, Box, Button, Icon, Modal, ProgressBar, SpaceBetween} from "../../ui";
import {AppContext} from "../../common";
import {formatFileSize} from "./file-browser-table";
import {
    describeUploadFailure,
    describeUploadOutcome,
    fileActivityStore,
    isUploadBatchActive,
    sendUpload,
    uploadBody,
    UploadItem,
    uploadName,
    UploadResult,
    useFileActivity
} from "../../service/file-activity-store";

export type {UploadItem, UploadResult};
export {describeUploadFailure, describeUploadOutcome, sendUpload, uploadBody, uploadName};

const MAX_SHOWN_PENDING_FILES = 50
const SUMMARY_PREVIEW_FILES = 5
const MAX_SHOWN_UPLOAD_FAILURES = 50
const MAX_SHOWN_UPLOAD_NOTES = 20

interface FileWithRelativePath extends File {
    webkitRelativePath: string
}

/** Every file under a dropped entry, named by its path from the drop. */
async function entryItems(entry: FileSystemEntry | null | undefined): Promise<UploadItem[]> {
    if (entry == null) {
        return []
    }
    if (entry.isFile) {
        const fileEntry = entry as FileSystemFileEntry
        const file: File = await new Promise((resolve, reject) => fileEntry.file(resolve, reject))
        return [{file, name: uploadName(file.name, entry.fullPath)}]
    }
    if (!entry.isDirectory) {
        return []
    }
    const dirEntry = entry as FileSystemDirectoryEntry
    const reader = dirEntry.createReader()
    const children: FileSystemEntry[] = []
    // readEntries hands back a directory in batches until it returns an empty one.
    for (;;) {
        const batch: FileSystemEntry[] = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
        if (batch.length === 0) {
            break
        }
        children.push(...batch)
    }
    return (await Promise.all(children.map(entryItems))).flat()
}

async function droppedItems(transfer: DataTransfer): Promise<UploadItem[]> {
    const entries = Array.from(transfer.items ?? [])
        .map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
        .filter((entry): entry is FileSystemEntry => entry != null)
    if (entries.length > 0) {
        return (await Promise.all(entries.map(entryItems))).flat()
    }
    return Array.from(transfer.files).map((file) => ({file, name: file.name}))
}

const uploadKey = ({file, name}: UploadItem) => `${name}\u0000${file.size}\u0000${file.lastModified}`

/** Adds files to the list, skipping one already in it (same name, size and modified time) or repeated in the batch. */
export function addUploadItems(current: UploadItem[], more: UploadItem[]): UploadItem[] {
    const seen = new Set(current.map(uploadKey))
    return [...current, ...more.filter((item) => !seen.has(uploadKey(item)) && Boolean(seen.add(uploadKey(item))))]
}

const pickedItems = (files: FileList | null): UploadItem[] =>
    Array.from(files ?? []).map((file) => ({
        file,
        name: uploadName(file.name, (file as FileWithRelativePath).webkitRelativePath || undefined)
    }))

export interface UploadDialogProps {
    visible: boolean
    /** The folder the files go to. */
    cwd: string
    endpoint: (cwd: string) => string
    onClose: () => void
    /** Called when an upload finishes, so the listing shows what arrived. */
    onUploaded: () => void
}

/**
 * Pick or drop files and folders, then send them one file per request via the portal-wide Activity store.
 * Uploads continue if the user closes this dialog or navigates around the portal while this tab stays open.
 */
export default function UploadDialog({visible, cwd, endpoint, onClose, onUploaded}: UploadDialogProps) {
    const [items, setItems] = useState<UploadItem[]>([])
    const [dragging, setDragging] = useState(false)
    const [batchId, setBatchId] = useState<string | null>(null)
    const filesInput = useRef<HTMLInputElement>(null)
    const folderInput = useRef<HTMLInputElement>(null)
    const activity = useFileActivity()
    const lastNotifiedVersion = useRef(activity.finishedVersion)

    // Notify parent when any upload batch completes while this dialog is mounted.
    useEffect(() => {
        if (activity.finishedVersion > lastNotifiedVersion.current) {
            lastNotifiedVersion.current = activity.finishedVersion
            if (activity.lastFinished?.kind === "upload") {
                onUploaded()
            }
        }
    }, [activity.finishedVersion, activity.lastFinished, onUploaded])

    // Browser Back closes the dialog instead of leaving the page.
    useEffect(() => {
        if (!visible) {
            return
        }
        const currentState = window.history.state != null && typeof window.history.state === "object"
            ? (window.history.state as Record<string, unknown>)
            : {}
        window.history.pushState({...currentState, ideaUpload: true}, "")
        const onPop = () => onClose()
        window.addEventListener("popstate", onPop)
        return () => {
            window.removeEventListener("popstate", onPop)
            const latestState = window.history.state != null && typeof window.history.state === "object"
                ? (window.history.state as {ideaUpload?: boolean})
                : null
            if (latestState?.ideaUpload) {
                window.history.back()
            }
        }
    }, [visible]) // eslint-disable-line react-hooks/exhaustive-deps

    // webkitdirectory is not a standard React prop.
    useEffect(() => {
        folderInput.current?.setAttribute("webkitdirectory", "")
    }, [visible])

    const currentBatch = batchId != null
        ? activity.uploads.find((candidate) => candidate.id === batchId) ?? null
        : null
    const busy = currentBatch != null && isUploadBatchActive(currentBatch)

    const add = (more: UploadItem[]) => {
        setBatchId(null)
        setItems((current) => addUploadItems(current, more))
    }

    const start = () => {
        if (items.length === 0) {
            return
        }
        const sending = items
        const startedId = fileActivityStore.startUpload(
            cwd,
            endpoint(cwd),
            sending,
            () => AppContext.get().auth().getAccessToken()
        )
        setBatchId(startedId)
        setItems([])
    }

    const total = useMemo(() => items.reduce((sum, item) => sum + item.file.size, 0), [items])
    const batchDoneCount = currentBatch?.doneCount ?? 0
    const batchTotalFiles = currentBatch?.totalFiles ?? 0
    const batchFailedCount = currentBatch?.failedCount ?? 0
    const batchShownFailures = currentBatch ? currentBatch.failures.slice(0, MAX_SHOWN_UPLOAD_FAILURES) : []
    const batchExtraFailures = Math.max(0, batchFailedCount - batchShownFailures.length)
    const batchNotes = currentBatch ? currentBatch.notes.slice(0, MAX_SHOWN_UPLOAD_NOTES) : []
    const batchExtraNotes = currentBatch ? Math.max(0, currentBatch.notes.length - batchNotes.length) : 0
    const batchTotalBytes = currentBatch?.totalBytes ?? 0
    const batchSentBytes = currentBatch?.sentBytes ?? 0
    const batchPercent = batchTotalBytes > 0
        ? Math.min(100, Math.round((batchSentBytes / batchTotalBytes) * 100))
        : batchTotalFiles > 0
            ? Math.round((batchDoneCount / batchTotalFiles) * 100)
            : 0

    return (
        <Modal
            visible={visible}
            size="medium"
            header="Upload files"
            // A stray click beside the dialog must not drop a list of chosen files.
            onDismiss={(event) => {
                if (event.detail.reason !== "overlay") {
                    onClose()
                }
            }}
            footer={
                <Box float="right">
                    <SpaceBetween size="xs" direction="horizontal">
                        {busy && currentBatch != null && (
                            <Button onClick={() => fileActivityStore.cancelUpload(currentBatch.id)}>
                                Cancel upload
                            </Button>
                        )}
                        <Button onClick={onClose}>
                            {busy ? "Hide" : "Close"}
                        </Button>
                        <Button
                            variant="primary"
                            disabled={items.length === 0 || busy}
                            onClick={start}
                        >
                            {items.length > 1 ? `Upload ${items.length.toLocaleString()} files` : "Upload"}
                        </Button>
                    </SpaceBetween>
                </Box>
            }
        >
            <SpaceBetween size="m">
                <div
                    className={`idea-drop${dragging ? " idea-drop--over" : ""}`}
                    onDragOver={(event) => {
                        event.preventDefault()
                        setDragging(true)
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={(event) => {
                        event.preventDefault()
                        setDragging(false)
                        if (!busy) {
                            void droppedItems(event.dataTransfer).then(add)
                        }
                    }}
                >
                    <Icon name="upload"/>
                    <span>Drop files or folders here, or</span>
                    <SpaceBetween size="xs" direction="horizontal">
                        <Button disabled={busy} onClick={() => filesInput.current?.click()}>Choose files</Button>
                        <Button disabled={busy} onClick={() => folderInput.current?.click()}>Choose a folder</Button>
                    </SpaceBetween>
                    <input
                        ref={filesInput}
                        type="file"
                        multiple
                        hidden
                        aria-label="Choose files"
                        onChange={(event) => {
                            add(pickedItems(event.target.files))
                            event.target.value = ""
                        }}
                    />
                    <input
                        ref={folderInput}
                        type="file"
                        multiple
                        hidden
                        aria-label="Choose a folder"
                        onChange={(event) => {
                            add(pickedItems(event.target.files))
                            event.target.value = ""
                        }}
                    />
                </div>
                <Box color="text-body-secondary" fontSize="body-s">
                    {"To "}
                    <span className="mono">{cwd}</span>
                    {". Files send one at a time and continue in Activity while this tab stays open."}
                </Box>
                {items.length > 0 && items.length <= MAX_SHOWN_PENDING_FILES && (
                    <ul className="idea-upload-list" aria-label="Files to upload">
                        {items.map((item, index) => (
                            <li key={`${item.name}-${index}`}>
                                <span className="mono idea-upload-list__name">{item.name}</span>
                                <span className="mono idea-upload-list__size">{formatFileSize(item.file.size)}</span>
                                <Button
                                    variant="icon"
                                    iconName="close"
                                    ariaLabel={`Remove ${item.name}`}
                                    disabled={busy}
                                    onClick={() => setItems((current) => current.filter((_, at) => at !== index))}
                                />
                            </li>
                        ))}
                    </ul>
                )}
                {items.length > MAX_SHOWN_PENDING_FILES && (
                    <div className="idea-upload-summary" aria-label="Selected files summary">
                        <div className="idea-upload-summary__head">
                            <span className="mono">
                                {`${items.length.toLocaleString()} files selected \u00b7 ${formatFileSize(total)}`}
                            </span>
                            <Button disabled={busy} onClick={() => setItems([])}>Clear</Button>
                        </div>
                        <ul className="idea-upload-summary__sample">
                            {items.slice(0, SUMMARY_PREVIEW_FILES).map((item, index) => (
                                <li key={`${item.name}-${index}`} className="mono">{item.name}</li>
                            ))}
                            <li className="idea-upload-summary__more">
                                {`and ${(items.length - SUMMARY_PREVIEW_FILES).toLocaleString()} more`}
                            </li>
                        </ul>
                    </div>
                )}
                {items.length > 1 && items.length <= MAX_SHOWN_PENDING_FILES && (
                    <Box fontSize="body-s" color="text-body-secondary">
                        {`${items.length.toLocaleString()} files, ${formatFileSize(total)}`}
                    </Box>
                )}
                {currentBatch != null && busy && (
                    <ProgressBar
                        value={batchPercent}
                        label={`Uploading ${batchDoneCount.toLocaleString()} of ${batchTotalFiles.toLocaleString()} ${batchTotalFiles === 1 ? "file" : "files"}`}
                        additionalInfo={batchTotalBytes > 0 ? `${formatFileSize(batchSentBytes)} of ${formatFileSize(batchTotalBytes)}` : undefined}
                    />
                )}
                {currentBatch != null && !busy && batchFailedCount === 0 && batchDoneCount > 0 && batchNotes.length === 0 && (
                    <Alert type="success">
                        {`Uploaded ${batchDoneCount.toLocaleString()} ${batchDoneCount === 1 ? "file" : "files"}.`}
                    </Alert>
                )}
                {batchNotes.length > 0 && (
                    <Alert type="warning">
                        {batchNotes.map((file) => file.message).filter(Boolean).join(" ")}
                        {batchExtraNotes > 0 ? ` and ${batchExtraNotes.toLocaleString()} more.` : ""}
                    </Alert>
                )}
                {batchFailedCount > 0 && currentBatch != null && (
                    <Alert type="error" header={`${batchFailedCount.toLocaleString()} ${batchFailedCount === 1 ? "file" : "files"} failed`}>
                        <ul className="idea-upload-failures">
                            {batchShownFailures.map((file) => (
                                <li key={file.id}>
                                    <div>
                                        <span className="mono">{file.name}</span>
                                        {": "}
                                        {file.message}
                                    </div>
                                    <Button
                                        onClick={() => fileActivityStore.retryUploadFile(
                                            currentBatch.id,
                                            file.id,
                                            () => AppContext.get().auth().getAccessToken()
                                        )}
                                    >
                                        Retry
                                    </Button>
                                </li>
                            ))}
                            {batchExtraFailures > 0 && (
                                <li className="idea-upload-summary__more">
                                    {`and ${batchExtraFailures.toLocaleString()} more failed`}
                                </li>
                            )}
                        </ul>
                    </Alert>
                )}
            </SpaceBetween>
        </Modal>
    )
}
