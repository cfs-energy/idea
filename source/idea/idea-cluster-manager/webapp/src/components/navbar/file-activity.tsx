import React, {useCallback, useEffect, useId, useRef, useState} from "react";
import {Button, Icon, ProgressBar, SpaceBetween, toast} from "../../ui";
import type {IconName} from "../../ui";
import {AppContext} from "../../common";
import type {FileOperation} from "../../client/file-browser-client";
import {
    fileActivityStore,
    formatActivityBytes,
    formatOperationOutcome,
    formatOperationProgress,
    isOperationActive,
    isUploadBatchActive,
    operationPercent,
    UploadBatch,
    useFileActivity
} from "../../service/file-activity-store";
import {describeDownloadFailure, startBrowserDownload} from "../../pages/home/file-download";

const MAX_SHOWN_UPLOAD_FAILURES = 50
const MAX_SHOWN_UPLOAD_NOTES = 20

function operationIcon(op: FileOperation): IconName {
    if (isOperationActive(op)) {
        return "spinner"
    }
    if (op.state === "done") {
        return "status-positive"
    }
    if (op.state === "partial" || op.state === "cancelled") {
        return "status-warning"
    }
    return "status-negative"
}

function uploadBatchIcon(batch: UploadBatch): IconName {
    if (isUploadBatchActive(batch)) {
        return "spinner"
    }
    if (batch.failedCount > 0 && batch.doneCount === 0) {
        return "status-negative"
    }
    if (batch.failedCount > 0 || batch.cancelledCount > 0) {
        return "status-warning"
    }
    return "status-positive"
}

interface OperationItemProps {
    op: FileOperation
    onCancel: (id: string) => void
    onDismiss: (id: string) => void
    onDownload: (op: FileOperation) => void
    busyId: string | null
}

function OperationItem({op, onCancel, onDismiss, onDownload, busyId}: OperationItemProps) {
    const active = isOperationActive(op)
    const percent = active ? operationPercent(op) : null
    const canDownload = op.kind === "archive" && (op.state === "done" || op.state === "partial") && Boolean(op.download_path)
    const extraFailures = Math.max(0, (op.failures_count || 0) - op.failures.length)

    return (
        <li className={`idea-activity__item idea-activity__item--${op.state}`}>
            <div className="idea-activity__row">
                <span className="idea-activity__icon">
                    <Icon name={operationIcon(op)}/>
                </span>
                <div className="idea-activity__info">
                    <div className="idea-activity__title">{op.title}</div>
                    <div className="idea-activity__meta mono">
                        {active ? formatOperationProgress(op) : formatOperationOutcome(op)}
                    </div>
                </div>
                <div className="idea-activity__actions">
                    {active && (
                        <Button
                            disabled={op.state === "cancelling" || busyId === op.id}
                            onClick={() => onCancel(op.id)}
                        >
                            {op.state === "cancelling" ? "Stopping" : "Cancel"}
                        </Button>
                    )}
                    {canDownload && (
                        <Button
                            variant="primary"
                            iconName="download"
                            disabled={busyId === op.id}
                            onClick={() => onDownload(op)}
                        >
                            Download
                        </Button>
                    )}
                    {!active && (
                        <Button
                            variant="icon"
                            iconName="close"
                            ariaLabel={`Dismiss ${op.title}`}
                            disabled={busyId === op.id}
                            onClick={() => onDismiss(op.id)}
                        />
                    )}
                </div>
            </div>
            {percent != null && (
                <ProgressBar value={percent} ariaLabel={op.title}/>
            )}
            {op.failures.length > 0 && (
                <ul className="idea-activity__failures" aria-label={`Failures for ${op.title}`}>
                    {op.failures.map((failure, index) => (
                        <li key={`${failure.path}-${index}`}>
                            <span className="mono idea-activity__fail-path">{failure.path}</span>
                            <span className="idea-activity__fail-msg">{failure.message}</span>
                        </li>
                    ))}
                    {extraFailures > 0 && (
                        <li className="idea-activity__fail-more">
                            and {extraFailures.toLocaleString()} more
                        </li>
                    )}
                </ul>
            )}
        </li>
    )
}

interface UploadItemRowProps {
    batch: UploadBatch
    onRetryFile: (batchId: string, fileId: string) => void
    onCancel: (batchId: string) => void
    onDismiss: (batchId: string) => void
}

function UploadBatchItem({batch, onRetryFile, onCancel, onDismiss}: UploadItemRowProps) {
    const active = isUploadBatchActive(batch)
    const percent = batch.totalBytes > 0
        ? Math.min(100, Math.round((batch.sentBytes / batch.totalBytes) * 100))
        : batch.totalFiles > 0
            ? Math.round((batch.doneCount / batch.totalFiles) * 100)
            : 0
    const title = active
        ? `Uploading to ${batch.cwd}`
        : `Uploaded to ${batch.cwd}`
    const summaryParts = [
        `${batch.doneCount.toLocaleString()} of ${batch.totalFiles.toLocaleString()} ${batch.totalFiles === 1 ? "file" : "files"}`
    ]
    if (batch.totalBytes > 0) {
        summaryParts.push(`${formatActivityBytes(batch.sentBytes)} of ${formatActivityBytes(batch.totalBytes)}`)
    }
    if (!active && batch.failedCount > 0) {
        summaryParts.push(`${batch.failedCount.toLocaleString()} failed`)
    }
    const shownFailures = batch.failures.slice(0, MAX_SHOWN_UPLOAD_FAILURES)
    const extraFailures = Math.max(0, batch.failedCount - shownFailures.length)
    const shownNotes = batch.notes.slice(0, MAX_SHOWN_UPLOAD_NOTES)
    const extraNotes = Math.max(0, batch.notes.length - shownNotes.length)

    return (
        <li className="idea-activity__item">
            <div className="idea-activity__row">
                <span className="idea-activity__icon">
                    <Icon name={uploadBatchIcon(batch)}/>
                </span>
                <div className="idea-activity__info">
                    <div className="idea-activity__title">{title}</div>
                    <div className="idea-activity__meta mono">{summaryParts.join(" \u00b7 ")}</div>
                </div>
                <div className="idea-activity__actions">
                    {active ? (
                        <Button onClick={() => onCancel(batch.id)}>Cancel</Button>
                    ) : (
                        <Button
                            variant="icon"
                            iconName="close"
                            ariaLabel={`Dismiss ${title}`}
                            onClick={() => onDismiss(batch.id)}
                        />
                    )}
                </div>
            </div>
            {active && <ProgressBar value={percent} ariaLabel={title}/>}
            {(shownFailures.length > 0 || shownNotes.length > 0) && (
                <ul className="idea-activity__failures" aria-label={`Upload details for ${batch.cwd}`}>
                    {shownFailures.map((file) => (
                        <li key={file.id} className="idea-activity__upload-fail">
                            <div className="idea-activity__fail-text">
                                <span className="mono idea-activity__fail-path">{file.name}</span>
                                <span className="idea-activity__fail-msg">{file.message}</span>
                            </div>
                            <Button onClick={() => onRetryFile(batch.id, file.id)}>Retry</Button>
                        </li>
                    ))}
                    {extraFailures > 0 && (
                        <li className="idea-activity__fail-more">
                            {`and ${extraFailures.toLocaleString()} more failed`}
                        </li>
                    )}
                    {shownNotes.map((file) => (
                        <li key={file.id}>
                            <span className="mono idea-activity__fail-path">{file.name}</span>
                            <span className="idea-activity__fail-msg">{file.message}</span>
                        </li>
                    ))}
                    {extraNotes > 0 && (
                        <li className="idea-activity__fail-more">
                            {`and ${extraNotes.toLocaleString()} more`}
                        </li>
                    )}
                </ul>
            )}
        </li>
    )
}

export interface FileActivityProps {
    phone?: boolean
}

/**
 * Quiet header indicator and panel for background file operations and per-file uploads.
 * Hidden completely when nothing is running and nothing recently finished.
 */
export default function FileActivity({phone = false}: FileActivityProps) {
    const activity = useFileActivity()
    const [busyId, setBusyId] = useState<string | null>(null)
    const panelId = useId()
    const rootRef = useRef<HTMLSpanElement>(null)
    const triggerRef = useRef<HTMLButtonElement>(null)

    const close = useCallback((refocus = false) => {
        fileActivityStore.setPanelOpen(false)
        if (refocus) {
            triggerRef.current?.focus()
        }
    }, [])

    useEffect(() => {
        if (!activity.panelOpen) {
            return
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                close(true)
            }
        }
        const onPointerDown = (event: MouseEvent) => {
            if (rootRef.current != null && !rootRef.current.contains(event.target as Node)) {
                close(false)
            }
        }
        document.addEventListener("keydown", onKeyDown)
        document.addEventListener("mousedown", onPointerDown)
        return () => {
            document.removeEventListener("keydown", onKeyDown)
            document.removeEventListener("mousedown", onPointerDown)
        }
    }, [activity.panelOpen, close])

    const totalItems = activity.operations.length + activity.uploads.length
    if (totalItems === 0) {
        return null
    }

    const activeOps = activity.operations.filter(isOperationActive).length
    const activeUploads = activity.uploads.filter(isUploadBatchActive).length
    const runningCount = activeOps + activeUploads
    const hasFailure = activity.operations.some((op) => op.state === "failed")
        || activity.uploads.some((batch) => batch.failedCount > 0)
    const hasPartial = activity.operations.some((op) => op.state === "partial" || op.state === "cancelled")

    const indicatorIcon: IconName = runningCount > 0
        ? "spinner"
        : hasFailure
            ? "status-negative"
            : hasPartial
                ? "status-warning"
                : "status-positive"

    const shortLabel = runningCount > 0
        ? `${runningCount} running`
        : hasFailure
            ? "Activity: failed"
            : hasPartial
                ? "Activity: partial"
                : "Activity"

    const ariaLabel = runningCount > 0
        ? `File activity: ${runningCount} running`
        : `File activity: ${totalItems} ${totalItems === 1 ? "item" : "items"} finished`

    // Browser uploads stop if the tab closes; server operations continue after leaving the page.
    const runningNote = activeUploads > 0
        ? "Keep this tab open until uploads finish"
        : activeOps > 0
            ? "Safe to leave this page"
            : null

    const handleCancelOp = async (id: string) => {
        setBusyId(id)
        try {
            await fileActivityStore.cancelOperation(AppContext.get().client().fileBrowser(), id)
        } catch (error) {
            const msg = error instanceof Error ? error.message : "Could not cancel the operation."
            toast.error(msg, {toastId: `activity-cancel-${id}`})
        } finally {
            setBusyId(null)
        }
    }

    const handleDismissOp = async (id: string) => {
        setBusyId(id)
        try {
            await fileActivityStore.dismissOperation(AppContext.get().client().fileBrowser(), id)
        } catch (error) {
            const msg = error instanceof Error ? error.message : "Could not dismiss this item."
            toast.error(msg, {toastId: `activity-dismiss-${id}`})
        } finally {
            setBusyId(null)
        }
    }

    const handleDownloadArchive = async (op: FileOperation) => {
        if (!op.download_path) {
            return
        }
        setBusyId(op.id)
        try {
            await startBrowserDownload(op.download_path)
        } catch (error) {
            const failure = error != null && typeof error === "object"
                ? (error as {errorCode?: string; message?: string})
                : {message: "unknown error"}
            toast.error(describeDownloadFailure(op.title, failure), {toastId: `archive-download-${op.id}`})
        } finally {
            setBusyId(null)
        }
    }

    const handleRetryUploadFile = (batchId: string, fileId: string) => {
        fileActivityStore.retryUploadFile(batchId, fileId, () => AppContext.get().auth().getAccessToken())
    }

    return (
        <span ref={rootRef} className="idea-activity">
            <button
                ref={triggerRef}
                type="button"
                className={`idea-activity__trigger${runningCount > 0 ? " idea-activity__trigger--running" : ""}${hasFailure && runningCount === 0 ? " idea-activity__trigger--error" : ""}`}
                aria-label={ariaLabel}
                aria-expanded={activity.panelOpen}
                aria-controls={activity.panelOpen ? panelId : undefined}
                onClick={() => fileActivityStore.togglePanel()}
            >
                <Icon name={indicatorIcon}/>
                <span className="idea-activity__label">
                    {phone ? (runningCount > 0 ? String(runningCount) : String(totalItems)) : shortLabel}
                </span>
            </button>
            <span className="ui-sr-only" aria-live="polite">
                {runningCount > 0 ? `${runningCount} file ${runningCount === 1 ? "task" : "tasks"} running` : `${totalItems} finished`}
            </span>
            {activity.panelOpen && (
                <div
                    id={panelId}
                    role="dialog"
                    aria-label="File activity"
                    className="ui-popup idea-activity__panel"
                >
                    <div className="idea-activity__head">
                        <SpaceBetween direction="horizontal" size="xs" alignItems="center">
                            <span className="idea-activity__heading">Activity</span>
                            {runningNote != null && (
                                <span className="idea-activity__sub">{runningNote}</span>
                            )}
                        </SpaceBetween>
                        <Button variant="icon" iconName="close" ariaLabel="Close activity" onClick={() => close(true)}/>
                    </div>
                    <ul className="idea-activity__list">
                        {activity.uploads.map((batch) => (
                            <UploadBatchItem
                                key={batch.id}
                                batch={batch}
                                onRetryFile={handleRetryUploadFile}
                                onCancel={(id) => fileActivityStore.cancelUpload(id)}
                                onDismiss={(id) => fileActivityStore.dismissUpload(id)}
                            />
                        ))}
                        {activity.operations.map((op) => (
                            <OperationItem
                                key={op.id}
                                op={op}
                                busyId={busyId}
                                onCancel={(id) => { void handleCancelOp(id) }}
                                onDismiss={(id) => { void handleDismissOp(id) }}
                                onDownload={(item) => { void handleDownloadArchive(item) }}
                            />
                        ))}
                    </ul>
                </div>
            )}
        </span>
    )
}
