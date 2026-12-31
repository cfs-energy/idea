import {useSyncExternalStore} from "react";
import type FileBrowserClient from "../client/file-browser-client";
import type {FileOperation, FileOperationState} from "../client/file-browser-client";
import {uuid} from "../common/uuid";

/** Polling cadence while operations are active and the browser tab is visible. */
export const ACTIVITY_FAST_POLL_MS = 2000
/** Slower polling cadence after one minute of active polling. */
export const ACTIVITY_SLOW_POLL_MS = 5000
/** Duration before stepping down from fast to slow polling. */
export const ACTIVITY_SLOW_AFTER_MS = 60_000
/** Minimum interval between progress-only upload notifications so rapid XHR events stay smooth. */
const UPLOAD_PROGRESS_EMIT_MS = 100

const ACTIVE_STATES: ReadonlySet<FileOperationState> = new Set(["queued", "running", "cancelling"])

/** One file to upload, under the path/name the server should save it as. */
export interface UploadItem {
    file: File
    name: string
}

/** Result of a single upload HTTP request. */
export interface UploadResult {
    ok: boolean
    message: string | null
}

/** Handle returned by an upload sender so a running request can be awaited or aborted. */
export interface UploadTransfer {
    done: Promise<UploadResult>
    abort: () => void
}

/** Function signature for sending one file upload request (injectable for tests). */
export type UploadSender = (
    endpoint: string,
    accessToken: string,
    items: UploadItem[],
    onProgress: (sent: number, total: number) => void
) => UploadTransfer

export type UploadFileState = "queued" | "uploading" | "done" | "failed" | "cancelled"

/** State of one file inside an upload batch. */
export interface UploadFileTask {
    id: string
    item: UploadItem
    state: UploadFileState
    sent: number
    total: number
    message: string | null
}

/** One failed file inside an upload batch, surfaced for per-file retry without scanning all files. */
export interface UploadFileFailure {
    id: string
    name: string
    message: string
}

/** One completed file with a server note (such as a renamed or skipped file). */
export interface UploadFileNote {
    id: string
    name: string
    message: string
}

/** One user-initiated upload batch whose files are sent one request at a time. */
export interface UploadBatch {
    id: string
    cwd: string
    endpoint: string
    createdAt: number
    totalFiles: number
    doneCount: number
    failedCount: number
    cancelledCount: number
    activeCount: number
    totalBytes: number
    sentBytes: number
    failures: UploadFileFailure[]
    notes: UploadFileNote[]
    files: UploadFileTask[]
}

/** Summary of the most recently finished background work, used to refresh views on screen. */
export interface FinishedActivityEvent {
    version: number
    kind: FileOperation["kind"] | "upload"
    cwd?: string
    destination?: string | null
    firstSource?: string
}

/** Snapshot exposed to React subscribers via useSyncExternalStore. */
export interface FileActivityState {
    operations: FileOperation[]
    uploads: UploadBatch[]
    panelOpen: boolean
    loaded: boolean
    finishedVersion: number
    lastFinished: FinishedActivityEvent | null
}

/** Internal mutable bookkeeping for one upload batch so progress and state updates stay O(1). */
interface UploadBatchRuntime {
    id: string
    cwd: string
    endpoint: string
    createdAt: number
    tasks: UploadFileTask[]
    indexById: Map<string, number>
    nextQueuedIndex: number
    retryQueue: number[]
    doneCount: number
    failedCount: number
    cancelledCount: number
    activeCount: number
    totalBytes: number
    completedBytes: number
    inFlightSent: number
    failuresById: Map<string, UploadFileFailure>
    notesById: Map<string, UploadFileNote>
    lastProgressEmitAt: number
    pendingProgressTimer: ReturnType<typeof setTimeout> | null
}

/**
 * The name a file is sent under. A file chosen inside a folder goes as its path from that folder
 * down so the server recreates the tree under the destination; a plain file keeps its name.
 */
export function uploadName(name: string, relativePath?: unknown): string {
    if (typeof relativePath !== "string") {
        return name
    }
    const cleaned = relativePath.replace(/^\/+/, "")
    return cleaned.includes("/") ? cleaned : name
}

/**
 * Summarizes anything about a finished upload that differs from what the user selected.
 */
export function describeUploadOutcome(payload?: {
    files_renamed?: {original_name: string; final_name: string}[]
    files_skipped?: string[]
}): string | null {
    const renamed = payload?.files_renamed ?? []
    const skipped = payload?.files_skipped ?? []
    const parts: string[] = []
    if (renamed.length > 0) {
        const shown = renamed.slice(0, 3).map((file) => `${file.original_name} as ${file.final_name}`).join(", ")
        const more = renamed.length - 3
        parts.push(`Saved ${shown}${more > 0 ? `, and ${more} more under new names` : ""}.`)
    }
    if (skipped.length > 0) {
        const shown = skipped.slice(0, 10).join(", ")
        parts.push(`Not saved: ${shown}${skipped.length > 10 ? `, and ${skipped.length - 10} more` : ""}. The name or folder path could not be used: rename it and upload it again.`)
    }
    return parts.length > 0 ? parts.join(" ") : null
}

/**
 * Translates an upload HTTP error body into plain language without internal error codes.
 */
export function describeUploadFailure(responseText?: string): string {
    let answer: {error_code?: string; message?: string} = {}
    try {
        const parsed: unknown = JSON.parse(responseText ?? "{}")
        if (parsed != null && typeof parsed === "object") {
            answer = parsed as {error_code?: string; message?: string}
        }
    } catch {
        // A proxy can answer with something other than JSON.
    }
    if (answer.error_code === "UNAUTHORIZED_ACCESS") {
        return "You don't have permission to add files to this folder."
    }
    return answer.message ?? "The upload failed. Try again."
}

/**
 * Builds the multipart request body for uploading items. Background uploads pass one item per call.
 */
export function uploadBody(items: UploadItem[]): FormData {
    const body = new FormData()
    items.forEach((item) => body.append("files[]", item.file, item.name))
    return body
}

/**
 * Sends a PUT upload request with progress tracking and abort support.
 */
export function sendUpload(
    endpoint: string,
    accessToken: string,
    items: UploadItem[],
    onProgress: (sent: number, total: number) => void
): UploadTransfer {
    const xhr = new XMLHttpRequest()
    const done = new Promise<UploadResult>((resolve) => {
        xhr.upload.onprogress = (event) => onProgress(event.loaded, event.total)
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                let payload: {files_renamed?: {original_name: string; final_name: string}[]; files_skipped?: string[]} | undefined
                try {
                    const parsed = JSON.parse(xhr.responseText) as {payload?: typeof payload}
                    payload = parsed?.payload
                } catch {
                    payload = undefined
                }
                resolve({ok: true, message: describeUploadOutcome(payload)})
            } else {
                resolve({ok: false, message: describeUploadFailure(xhr.responseText)})
            }
        }
        xhr.onerror = () => resolve({ok: false, message: "The upload failed. Check your connection and try again."})
        xhr.onabort = () => resolve({ok: false, message: "Upload cancelled."})
    })
    xhr.open("PUT", endpoint)
    xhr.setRequestHeader("Authorization", `Bearer ${accessToken}`)
    xhr.send(uploadBody(items))
    return {done, abort: () => xhr.abort()}
}

/** Returns true while a server operation has not reached a terminal state. */
export function isOperationActive(op: FileOperation): boolean {
    return ACTIVE_STATES.has(op.state)
}

/** Returns true while an upload batch still has queued or in-flight files. */
export function isUploadBatchActive(batch: UploadBatch): boolean {
    return batch.activeCount > 0
}

/** Formats byte counts using binary units for progress lines. */
export function formatActivityBytes(bytes: number): string {
    const units = ["B", "KiB", "MiB", "GiB", "TiB"]
    let value = Math.max(0, bytes)
    let unit = 0
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
    }
    return `${value.toLocaleString(undefined, {maximumFractionDigits: 1})} ${units[unit]}`
}

/**
 * Computes a determinate percentage for a server operation when a total is known,
 * or null when totals are unknown (never invents progress).
 */
export function operationPercent(op: FileOperation): number | null {
    if (op.items_total != null && op.items_total > 0) {
        return Math.min(100, Math.round((op.items_done / op.items_total) * 100))
    }
    if (op.bytes_total != null && op.bytes_total > 0) {
        return Math.min(100, Math.round((op.bytes_done / op.bytes_total) * 100))
    }
    return null
}

/**
 * Formats plain progress text for a server operation. Counts include folders, so server operations
 * report "items" rather than "files", and show a running count when totals are unknown.
 */
export function formatOperationProgress(op: FileOperation): string {
    if (op.state === "queued") {
        return "Waiting to start"
    }
    if (op.state === "cancelling") {
        if (op.items_total != null && op.items_total > 0) {
            return `Stopping (${op.items_done.toLocaleString()} of ${op.items_total.toLocaleString()} items)`
        }
        if (op.items_done > 0) {
            return `Stopping (${op.items_done.toLocaleString()} ${op.items_done === 1 ? "item" : "items"})`
        }
        return "Stopping..."
    }
    const parts: string[] = []
    if (op.items_total != null && op.items_total > 0) {
        parts.push(`${op.items_done.toLocaleString()} of ${op.items_total.toLocaleString()} items`)
    } else if (op.items_done > 0) {
        parts.push(`${op.items_done.toLocaleString()} ${op.items_done === 1 ? "item" : "items"}`)
    }
    if (op.bytes_total != null && op.bytes_total > 0) {
        parts.push(`${formatActivityBytes(op.bytes_done)} of ${formatActivityBytes(op.bytes_total)}`)
    } else if (op.bytes_done > 0) {
        parts.push(formatActivityBytes(op.bytes_done))
    }
    if (parts.length > 0) {
        return parts.join(" \u00b7 ")
    }
    return op.message ?? "Working..."
}

/**
 * Formats a concise outcome sentence for a finished server operation, including op.message
 * whenever the server reports notes such as skipped items.
 */
export function formatOperationOutcome(op: FileOperation): string {
    const note = op.message?.trim() || null
    if (op.state === "done") {
        const parts: string[] = []
        if (op.items_done > 0) {
            parts.push(`${op.items_done.toLocaleString()} ${op.items_done === 1 ? "item" : "items"}`)
        }
        if (op.bytes_done > 0) {
            parts.push(formatActivityBytes(op.bytes_done))
        }
        if (note != null) {
            parts.push(note)
        }
        return parts.length > 0 ? parts.join(" \u00b7 ") : "Done"
    }
    if (op.state === "partial") {
        const failed = op.failures_count || op.failures.length
        const doneText = op.items_total != null && op.items_total > 0
            ? `${op.items_done.toLocaleString()} of ${op.items_total.toLocaleString()} items`
            : `${op.items_done.toLocaleString()} ${op.items_done === 1 ? "item" : "items"}`
        const parts = [doneText, `${failed.toLocaleString()} failed`]
        if (note != null) {
            parts.push(note)
        }
        return parts.join(" \u00b7 ")
    }
    if (op.state === "cancelled") {
        const base = op.items_done > 0
            ? `Cancelled after ${op.items_done.toLocaleString()} ${op.items_done === 1 ? "item" : "items"}`
            : "Cancelled"
        return note != null ? `${base} \u00b7 ${note}` : base
    }
    if (op.state === "failed") {
        return note ?? "Could not finish this operation."
    }
    return formatOperationProgress(op)
}

/** Sorts operations running-first, then newest-first, matching the server contract. */
function sortOperations(ops: FileOperation[]): FileOperation[] {
    return [...ops].sort((a, b) => {
        const activeDiff = (isOperationActive(a) ? 0 : 1) - (isOperationActive(b) ? 0 : 1)
        if (activeDiff !== 0) {
            return activeDiff
        }
        return (b.finished_at ?? b.created_at) - (a.finished_at ?? a.created_at)
    })
}

const INITIAL_STATE: FileActivityState = {
    operations: [],
    uploads: [],
    panelOpen: false,
    loaded: false,
    finishedVersion: 0,
    lastFinished: null
}

let state: FileActivityState = INITIAL_STATE
let owner = ""
let session = 0
let activeClient: FileBrowserClient | null = null
let pollTimer: ReturnType<typeof setTimeout> | null = null
let activeSince: number | null = null
let pollInFlight = false
// Counts local changes to the operation list, so a list requested before one is not applied over it.
let localChanges = 0
let visibilityBound = false
let unloadBound = false
const previousOpStates = new Map<string, FileOperationState>()
const uploadRuntimes = new Map<string, UploadBatchRuntime>()
const activeUploadAborts = new Map<string, () => void>()
const activeUploadRunners = new Set<string>()
const listeners = new Set<() => void>()

function emit(): void {
    listeners.forEach((listener) => listener())
}

function setState(patch: Partial<FileActivityState>): void {
    state = {...state, ...patch}
    syncUnloadListener()
    emit()
}

function snapshotUploadBatch(runtime: UploadBatchRuntime): UploadBatch {
    return {
        id: runtime.id,
        cwd: runtime.cwd,
        endpoint: runtime.endpoint,
        createdAt: runtime.createdAt,
        totalFiles: runtime.tasks.length,
        doneCount: runtime.doneCount,
        failedCount: runtime.failedCount,
        cancelledCount: runtime.cancelledCount,
        activeCount: runtime.activeCount,
        totalBytes: runtime.totalBytes,
        sentBytes: Math.min(runtime.totalBytes, runtime.completedBytes + runtime.inFlightSent),
        failures: Array.from(runtime.failuresById.values()),
        notes: Array.from(runtime.notesById.values()),
        files: runtime.tasks
    }
}

function publishUploadBatch(runtime: UploadBatchRuntime): void {
    if (runtime.pendingProgressTimer != null) {
        clearTimeout(runtime.pendingProgressTimer)
        runtime.pendingProgressTimer = null
    }
    runtime.lastProgressEmitAt = Date.now()
    const snapshot = snapshotUploadBatch(runtime)
    const uploads = state.uploads.map((batch) => (batch.id === runtime.id ? snapshot : batch))
    setState({uploads})
}

function scheduleProgressPublish(runtime: UploadBatchRuntime, currentSession: number): void {
    const now = Date.now()
    const elapsed = now - runtime.lastProgressEmitAt
    if (elapsed >= UPLOAD_PROGRESS_EMIT_MS) {
        publishUploadBatch(runtime)
        return
    }
    if (runtime.pendingProgressTimer == null) {
        runtime.pendingProgressTimer = setTimeout(() => {
            runtime.pendingProgressTimer = null
            if (currentSession === session && uploadRuntimes.get(runtime.id) === runtime) {
                publishUploadBatch(runtime)
            }
        }, UPLOAD_PROGRESS_EMIT_MS - elapsed)
    }
}

function onBeforeUnload(event: BeforeUnloadEvent): void {
    if (!state.uploads.some(isUploadBatchActive)) {
        return
    }
    event.preventDefault()
    event.returnValue = ""
}

function syncUnloadListener(): void {
    if (typeof window === "undefined") {
        return
    }
    const uploading = state.uploads.some(isUploadBatchActive)
    if (uploading && !unloadBound) {
        window.addEventListener("beforeunload", onBeforeUnload)
        unloadBound = true
    } else if (!uploading && unloadBound) {
        window.removeEventListener("beforeunload", onBeforeUnload)
        unloadBound = false
    }
}

function clearPollTimer(): void {
    if (pollTimer != null) {
        clearTimeout(pollTimer)
        pollTimer = null
    }
}

function onVisibilityChange(): void {
    if (typeof document === "undefined") {
        return
    }
    if (document.visibilityState === "visible") {
        if (state.operations.some(isOperationActive) && activeClient != null) {
            clearPollTimer()
            void pollNow()
        }
    } else {
        clearPollTimer()
    }
}

function bindVisibility(): void {
    if (typeof document !== "undefined" && !visibilityBound) {
        document.addEventListener("visibilitychange", onVisibilityChange)
        visibilityBound = true
    }
}

function unbindVisibility(): void {
    if (typeof document !== "undefined" && visibilityBound) {
        document.removeEventListener("visibilitychange", onVisibilityChange)
        visibilityBound = false
    }
}

function scheduleNextPoll(): void {
    clearPollTimer()
    if (!state.operations.some(isOperationActive) || activeClient == null) {
        activeSince = null
        unbindVisibility()
        return
    }
    if (activeSince == null) {
        activeSince = Date.now()
    }
    bindVisibility()
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return
    }
    const elapsed = Date.now() - activeSince
    const delay = elapsed >= ACTIVITY_SLOW_AFTER_MS ? ACTIVITY_SLOW_POLL_MS : ACTIVITY_FAST_POLL_MS
    const currentSession = session
    pollTimer = setTimeout(() => {
        if (currentSession === session) {
            void pollNow()
        }
    }, delay)
}

function applyOperations(nextOps: FileOperation[]): void {
    const sorted = sortOperations(nextOps)
    let newlyFinished: FileOperation | null = null
    for (const op of sorted) {
        const previous = previousOpStates.get(op.id)
        if (previous != null && ACTIVE_STATES.has(previous) && !ACTIVE_STATES.has(op.state)) {
            newlyFinished = op
        }
    }
    previousOpStates.clear()
    for (const op of sorted) {
        previousOpStates.set(op.id, op.state)
    }
    const nextVersion = newlyFinished != null ? state.finishedVersion + 1 : state.finishedVersion
    setState({
        operations: sorted,
        loaded: true,
        finishedVersion: nextVersion,
        lastFinished: newlyFinished != null
            ? {
                version: nextVersion,
                kind: newlyFinished.kind,
                destination: newlyFinished.destination,
                firstSource: newlyFinished.first_source
            }
            : state.lastFinished
    })
    scheduleNextPoll()
}

async function pollNow(): Promise<void> {
    if (pollInFlight || activeClient == null) {
        return
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return
    }
    pollInFlight = true
    const currentSession = session
    const changesAtRequest = localChanges
    try {
        const result = await activeClient.listOperations()
        if (currentSession !== session) {
            return
        }
        if (changesAtRequest !== localChanges) {
            scheduleNextPoll()
            return
        }
        applyOperations(result.operations ?? [])
    } catch {
        // Keep current operations visible; try again on the next scheduled tick if still active.
        if (currentSession === session) {
            scheduleNextPoll()
        }
    } finally {
        if (currentSession === session) {
            pollInFlight = false
        }
    }
}

/** Pulls the next queued task index in amortized O(1) time without scanning finished entries. */
function dequeueNextTask(runtime: UploadBatchRuntime): UploadFileTask | null {
    while (runtime.retryQueue.length > 0) {
        const index = runtime.retryQueue.shift()
        if (index != null) {
            const candidate = runtime.tasks[index]
            if (candidate != null && candidate.state === "queued") {
                return candidate
            }
        }
    }
    while (runtime.nextQueuedIndex < runtime.tasks.length) {
        const candidate = runtime.tasks[runtime.nextQueuedIndex]
        runtime.nextQueuedIndex += 1
        if (candidate != null && candidate.state === "queued") {
            return candidate
        }
    }
    return null
}

/** Reads task state through a function boundary so TypeScript does not keep pre-await narrowing. */
function isTaskCancelled(task: UploadFileTask): boolean {
    return task.state === "cancelled"
}

async function runUploadBatch(
    batchId: string,
    getToken: () => Promise<string>,
    sender: UploadSender
): Promise<void> {
    if (activeUploadRunners.has(batchId)) {
        return
    }
    activeUploadRunners.add(batchId)
    const currentSession = session
    let savedAny = false
    try {
        for (;;) {
            if (currentSession !== session) {
                return
            }
            const runtime = uploadRuntimes.get(batchId)
            if (runtime == null) {
                return
            }
            const nextFile = dequeueNextTask(runtime)
            if (nextFile == null) {
                break
            }
            nextFile.state = "uploading"
            nextFile.sent = 0
            nextFile.message = null
            runtime.inFlightSent = 0
            publishUploadBatch(runtime)

            let token: string
            try {
                token = await getToken()
            } catch {
                if (currentSession !== session) {
                    return
                }
                if (isTaskCancelled(nextFile)) {
                    continue
                }
                const message = "Your sign-in could not be renewed. Sign in again, then retry."
                nextFile.state = "failed"
                nextFile.sent = 0
                nextFile.message = message
                runtime.inFlightSent = 0
                runtime.activeCount = Math.max(0, runtime.activeCount - 1)
                runtime.failedCount += 1
                runtime.failuresById.set(nextFile.id, {id: nextFile.id, name: nextFile.item.name, message})
                publishUploadBatch(runtime)
                continue
            }
            if (currentSession !== session) {
                return
            }
            // Cancelled while the sign-in was being renewed: nothing has been sent, so send nothing.
            if (isTaskCancelled(nextFile)) {
                continue
            }
            const transfer = sender(runtime.endpoint, token, [nextFile.item], (sent, total) => {
                if (currentSession !== session) {
                    return
                }
                const live = uploadRuntimes.get(batchId)
                if (live == null || nextFile.state !== "uploading") {
                    return
                }
                const nextTotal = total > 0 ? total : nextFile.total
                if (nextTotal !== nextFile.total) {
                    live.totalBytes += nextTotal - nextFile.total
                    nextFile.total = nextTotal
                }
                const clampedSent = Math.max(0, Math.min(sent, nextFile.total))
                nextFile.sent = clampedSent
                live.inFlightSent = clampedSent
                scheduleProgressPublish(live, currentSession)
            })
            activeUploadAborts.set(batchId, transfer.abort)
            const outcome = await transfer.done
            if (activeUploadAborts.get(batchId) === transfer.abort) {
                activeUploadAborts.delete(batchId)
            }
            if (currentSession !== session) {
                return
            }
            const live = uploadRuntimes.get(batchId)
            if (live == null) {
                return
            }
            // Check whether the batch was cancelled while this file was in flight.
            if (isTaskCancelled(nextFile)) {
                live.inFlightSent = 0
                continue
            }
            live.inFlightSent = 0
            live.activeCount = Math.max(0, live.activeCount - 1)
            if (outcome.ok) {
                savedAny = true
                nextFile.state = "done"
                nextFile.sent = nextFile.total
                nextFile.message = outcome.message
                live.doneCount += 1
                live.completedBytes += nextFile.total
                if (outcome.message) {
                    live.notesById.set(nextFile.id, {id: nextFile.id, name: nextFile.item.name, message: outcome.message})
                }
                publishUploadBatch(live)
            } else {
                const message = outcome.message ?? "The upload failed. Try again."
                nextFile.state = "failed"
                nextFile.sent = 0
                nextFile.message = message
                live.failedCount += 1
                live.failuresById.set(nextFile.id, {id: nextFile.id, name: nextFile.item.name, message})
                publishUploadBatch(live)
            }
        }
        if (savedAny && currentSession === session) {
            const finishedRuntime = uploadRuntimes.get(batchId)
            const nextVersion = state.finishedVersion + 1
            setState({
                finishedVersion: nextVersion,
                lastFinished: {
                    version: nextVersion,
                    kind: "upload",
                    cwd: finishedRuntime?.cwd
                }
            })
        }
    } finally {
        activeUploadRunners.delete(batchId)
    }
}

/**
 * Portal-wide store for background file operations and per-file uploads.
 * Lives outside React routes so activity survives navigation and reconnects after reload.
 */
export const fileActivityStore = {
    get: (): FileActivityState => state,

    subscribe(listener: () => void): () => void {
        listeners.add(listener)
        return () => {
            listeners.delete(listener)
        }
    },

    setPanelOpen(open: boolean): void {
        setState({panelOpen: open})
    },

    togglePanel(): void {
        setState({panelOpen: !state.panelOpen})
    },

    /** Loads operations once on mount or reconnect, then polls only while something runs. */
    async loadOperations(client: FileBrowserClient): Promise<void> {
        activeClient = client
        const currentSession = session
        try {
            let changesAtRequest = localChanges
            let result = await client.listOperations()
            while (currentSession === session && changesAtRequest !== localChanges) {
                changesAtRequest = localChanges
                result = await client.listOperations()
            }
            if (currentSession !== session) {
                return
            }
            applyOperations(result.operations ?? [])
        } catch {
            // Do not crash header when a test or transient error rejects ListOperations.
            if (currentSession === session) {
                setState({loaded: true})
            }
        }
    },

    /** Registers a newly started server operation and immediately begins fast polling. */
    trackOperation(client: FileBrowserClient, operation: FileOperation): void {
        activeClient = client
        activeSince = Date.now()
        localChanges += 1
        const without = state.operations.filter((existing) => existing.id !== operation.id)
        previousOpStates.set(operation.id, operation.state)
        applyOperations([operation, ...without])
    },

    /** Cancels a running server operation. */
    async cancelOperation(client: FileBrowserClient, operationId: string): Promise<void> {
        activeClient = client
        const currentSession = session
        const result = await client.cancelOperation({operation_id: operationId})
        if (currentSession !== session) {
            return
        }
        const updated = result.operation
        if (updated != null) {
            localChanges += 1
            const without = state.operations.filter((existing) => existing.id !== updated.id)
            applyOperations([updated, ...without])
        }
    },

    /** Dismisses a finished server operation from the panel. */
    async dismissOperation(client: FileBrowserClient, operationId: string): Promise<void> {
        activeClient = client
        const currentSession = session
        await client.dismissOperation({operation_id: operationId})
        if (currentSession !== session) {
            return
        }
        localChanges += 1
        previousOpStates.delete(operationId)
        setState({
            operations: state.operations.filter((existing) => existing.id !== operationId)
        })
        scheduleNextPoll()
    },

    /** Starts a background per-file upload batch (one PUT request per file). */
    startUpload(
        cwd: string,
        endpoint: string,
        items: UploadItem[],
        getToken: () => Promise<string>,
        sender: UploadSender = sendUpload
    ): string {
        const batchId = `upload-${uuid()}`
        const tasks: UploadFileTask[] = new Array<UploadFileTask>(items.length)
        const indexById = new Map<string, number>()
        let totalBytes = 0
        for (let index = 0; index < items.length; index += 1) {
            const item = items[index]
            const id = `${batchId}-${index}`
            const size = item.file.size
            totalBytes += size
            tasks[index] = {
                id,
                item,
                state: "queued",
                sent: 0,
                total: size,
                message: null
            }
            indexById.set(id, index)
        }
        const runtime: UploadBatchRuntime = {
            id: batchId,
            cwd,
            endpoint,
            createdAt: Date.now(),
            tasks,
            indexById,
            nextQueuedIndex: 0,
            retryQueue: [],
            doneCount: 0,
            failedCount: 0,
            cancelledCount: 0,
            activeCount: items.length,
            totalBytes,
            completedBytes: 0,
            inFlightSent: 0,
            failuresById: new Map(),
            notesById: new Map(),
            lastProgressEmitAt: 0,
            pendingProgressTimer: null
        }
        uploadRuntimes.set(batchId, runtime)
        setState({uploads: [snapshotUploadBatch(runtime), ...state.uploads]})
        void runUploadBatch(batchId, getToken, sender)
        return batchId
    },

    /** Retries a single failed file inside an upload batch without resending finished files. */
    retryUploadFile(
        batchId: string,
        fileId: string,
        getToken: () => Promise<string>,
        sender: UploadSender = sendUpload
    ): void {
        const runtime = uploadRuntimes.get(batchId)
        if (runtime == null) {
            return
        }
        const index = runtime.indexById.get(fileId)
        if (index == null) {
            return
        }
        const task = runtime.tasks[index]
        if (task == null || task.state !== "failed") {
            return
        }
        task.state = "queued"
        task.sent = 0
        task.message = null
        runtime.failedCount = Math.max(0, runtime.failedCount - 1)
        runtime.activeCount += 1
        runtime.failuresById.delete(fileId)
        runtime.retryQueue.push(index)
        publishUploadBatch(runtime)
        void runUploadBatch(batchId, getToken, sender)
    },

    /** Cancels an active upload batch; already-finished files remain saved. */
    cancelUpload(batchId: string): void {
        const runtime = uploadRuntimes.get(batchId)
        if (runtime != null) {
            for (const task of runtime.tasks) {
                if (task.state === "queued" || task.state === "uploading") {
                    task.state = "cancelled"
                    task.sent = 0
                    task.message = "Upload cancelled."
                    runtime.cancelledCount += 1
                }
            }
            runtime.activeCount = 0
            runtime.inFlightSent = 0
            runtime.retryQueue.length = 0
            runtime.nextQueuedIndex = runtime.tasks.length
            publishUploadBatch(runtime)
        }
        const abort = activeUploadAborts.get(batchId)
        if (abort != null) {
            activeUploadAborts.delete(batchId)
            abort()
        }
    },

    /** Removes a finished or cancelled upload batch from the panel. */
    dismissUpload(batchId: string): void {
        const runtime = uploadRuntimes.get(batchId)
        if (runtime?.pendingProgressTimer != null) {
            clearTimeout(runtime.pendingProgressTimer)
        }
        uploadRuntimes.delete(batchId)
        setState({
            uploads: state.uploads.filter((batch) => batch.id !== batchId)
        })
    },

    /** Resets all state and stops polling/uploads (used in tests and on session end). */
    reset(): void {
        session += 1
        clearPollTimer()
        activeSince = null
        pollInFlight = false
        activeClient = null
        unbindVisibility()
        previousOpStates.clear()
        uploadRuntimes.forEach((runtime) => {
            if (runtime.pendingProgressTimer != null) {
                clearTimeout(runtime.pendingProgressTimer)
            }
        })
        uploadRuntimes.clear()
        activeUploadAborts.forEach((abort) => abort())
        activeUploadAborts.clear()
        activeUploadRunners.clear()
        state = INITIAL_STATE
        syncUnloadListener()
        emit()
    },

    /** Clears state on sign-out, token expiry, or user switch. */
    endSession(): void {
        owner = ""
        fileActivityStore.reset()
    },

    /** Tracks the signed-in username so another user never inherits open activity. */
    setOwner(user: string): void {
        if (!user) {
            return
        }
        if (owner && owner !== user) {
            fileActivityStore.endSession()
        }
        owner = user
    }
}

/** React hook subscribing to the portal-wide file activity store. */
export function useFileActivity(): FileActivityState {
    return useSyncExternalStore(fileActivityStore.subscribe, fileActivityStore.get, fileActivityStore.get)
}
