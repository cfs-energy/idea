/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
 * with the License. A copy of the License is located at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
 * OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

import {
    ListFilesRequest,
    ListFilesResult,
    ReadFileRequest,
    ReadFileResult,
    SaveFileRequest,
    SaveFileResult,
    DownloadFilesRequest,
    DownloadFilesResult,
    CreateFileRequest,
    CreateFileResult,
    DeleteFilesRequest,
    DeleteFilesResult,
    RenameFileRequest,
    RenameFileResult,
    TailFileRequest,
    TailFileResult,
    CheckFilesPermissionsRequest,
    CheckFilesPermissionsResult
} from './data-model'
import IdeaBaseClient, {IdeaBaseClientProps} from "./base-client";

export interface StorageFolderUsage {
    identity?: {device: string, inode: string}
    path: string
    name: string
    bytes: number
    files: number
    newest_mtime: number | null
    oldest_mtime: number | null
    unchanged_90_days_bytes: number
    partial: boolean
    measured?: boolean
    unreadable?: boolean
    subfolders?: number
}

export interface StorageStudyProgress {
    running: boolean
    step: string
    done: number
    total: number
    started_at: number
    steps: {label: string, state: 'done' | 'running' | 'waiting'}[]
}

export interface StorageUsageResult {
    state: "computing" | "ready" | "error" | "unavailable"
    source?: "analytics" | "scan"
    analytics_progress?: number
    scanned_files?: number
    outside_home_bytes?: number
    unattributed_quota_bytes?: number
    files_here?: {bytes: number; files: number}
    truncated?: boolean
    hidden_folders?: number
    largest?: StorageFolderUsage[]
    shared?: StorageFolderUsage[]
    progress?: StorageStudyProgress
    home: string
    measured_at?: number
    partial?: boolean
    total?: StorageFolderUsage
    folders?: StorageFolderUsage[]
    folder?: StorageFolderUsage | null
    message?: string
    quota_status?: "available" | "unavailable"
    quotas?: {target: string; volume: string; qtree: string; used_bytes: number; files: number; limit_bytes: number | null; measured_at: number}[]
}

/** Reason why a path could not be moved into trash. */
export type TrashRefusalReason = "other_file_system" | "permission" | "not_found" | "protected" | "failed"

/** One entry currently in the caller's trash. */
export interface TrashEntry {
    id: string
    name: string
    original_path: string
    is_dir: boolean
    trashed_at: number
    empties_at: number
    bytes: number | null
    files: number | null
}

/** One path refused by FileBrowser.TrashFiles. */
export interface TrashRefusal {
    path: string
    reason: TrashRefusalReason
    message: string
}

export interface TrashFilesRequest {
    paths: string[]
}

export interface TrashFilesResult {
    trashed: TrashEntry[]
    refused: TrashRefusal[]
}

export interface ListTrashResult {
    entries: TrashEntry[]
    retention_days: number
}

export interface RestoreTrashRequest {
    ids: string[]
}

export interface RestoreTrashRestored {
    id: string
    path: string
}

export interface RestoreTrashRefusal {
    id: string
    reason: string
    message: string
}

export interface RestoreTrashResult {
    restored: RestoreTrashRestored[]
    refused: RestoreTrashRefusal[]
}

/** Supported background file operation kinds. */
export type FileOperationKind = "delete" | "empty_trash" | "move" | "copy" | "archive"

/** Lifecycle state of a background file operation. */
export type FileOperationState = "queued" | "running" | "cancelling" | "done" | "partial" | "failed" | "cancelled"

/** Conflict handling for move and copy operations (overwrite is intentionally unsupported). */
export type FileConflictPolicy = "skip" | "rename"

export interface FileOperationFailure {
    path: string
    message: string
}

/** Server-tracked background file operation returned by FileBrowser.*Operation calls. */
export interface FileOperation {
    id: string
    kind: FileOperationKind
    state: FileOperationState
    title: string
    sources_count: number
    first_source: string
    destination: string | null
    items_done: number
    items_total: number | null
    bytes_done: number
    bytes_total: number | null
    failures: FileOperationFailure[]
    failures_count: number
    created_at: number
    updated_at: number
    finished_at: number | null
    message: string | null
    download_path: string | null
}

export interface StartOperationRequest {
    kind: FileOperationKind
    request_id: string
    sources?: string[]
    ids?: string[]
    destination?: string
    on_conflict?: FileConflictPolicy
}

export interface StartOperationResult {
    operation: FileOperation
}

export interface ListOperationsResult {
    operations: FileOperation[]
}

export interface CancelOperationRequest {
    operation_id: string
}

export interface CancelOperationResult {
    operation: FileOperation
}

export interface DismissOperationRequest {
    operation_id: string
}

export interface FileBrowserClientProps extends IdeaBaseClientProps {
}

class FileBrowserClient extends IdeaBaseClient<FileBrowserClientProps> {

    getStorageUsage(req: {folder?: string; refresh?: boolean} = {}): Promise<StorageUsageResult> {
        return this.apiInvoker.invoke_alt<{folder?: string; refresh?: boolean}, StorageUsageResult>("FileBrowser.GetStorageUsage", req)
    }

    /** Moves paths to trash synchronously on the same filesystem. */
    trashFiles(req: TrashFilesRequest): Promise<TrashFilesResult> {
        return this.apiInvoker.invoke_alt<TrashFilesRequest, TrashFilesResult>("FileBrowser.TrashFiles", req)
    }

    /** Lists all entries in the caller's trash and the retention period in days. */
    listTrash(): Promise<ListTrashResult> {
        return this.apiInvoker.invoke_alt<Record<string, never>, ListTrashResult>("FileBrowser.ListTrash", {})
    }

    /** Restores trash entries back to their original locations. */
    restoreTrash(req: RestoreTrashRequest): Promise<RestoreTrashResult> {
        return this.apiInvoker.invoke_alt<RestoreTrashRequest, RestoreTrashResult>("FileBrowser.RestoreTrash", req)
    }

    /** Starts an idempotent background file operation (delete, empty_trash, move, copy, or archive). */
    startOperation(req: StartOperationRequest): Promise<StartOperationResult> {
        return this.apiInvoker.invoke_alt<StartOperationRequest, StartOperationResult>("FileBrowser.StartOperation", req)
    }

    /** Lists running operations first, then operations finished in the last 24 hours. */
    listOperations(): Promise<ListOperationsResult> {
        return this.apiInvoker.invoke_alt<Record<string, never>, ListOperationsResult>("FileBrowser.ListOperations", {})
    }

    /** Requests graceful cancellation of a queued or running operation. */
    cancelOperation(req: CancelOperationRequest): Promise<CancelOperationResult> {
        return this.apiInvoker.invoke_alt<CancelOperationRequest, CancelOperationResult>("FileBrowser.CancelOperation", req)
    }

    /** Dismisses a finished operation from the caller's activity list. */
    dismissOperation(req: DismissOperationRequest): Promise<Record<string, never>> {
        return this.apiInvoker.invoke_alt<DismissOperationRequest, Record<string, never>>("FileBrowser.DismissOperation", req)
    }

    deleteFolder(req: {path: string, identity: {device: string, inode: string}}): Promise<DeleteFilesResult> {
        return this.apiInvoker.invoke_alt('FileBrowser.DeleteFolder', req)
    }

    listFiles(req: ListFilesRequest): Promise<ListFilesResult> {
        return this.apiInvoker.invoke_alt<ListFilesRequest, ListFilesResult>(
            'FileBrowser.ListFiles',
            req
        )
    }

    downloadFiles(req: DownloadFilesRequest): Promise<DownloadFilesResult & {skipped_files?: number}> {
        return this.apiInvoker.invoke_alt<DownloadFilesRequest, DownloadFilesResult & {skipped_files?: number}>(
            'FileBrowser.DownloadFiles',
            req
        )
    }

    readFile(req: ReadFileRequest): Promise<ReadFileResult> {
        return this.apiInvoker.invoke_alt<ReadFileRequest, ReadFileResult>(
            'FileBrowser.ReadFile',
            req
        )
    }

    tailFile(req: TailFileRequest): Promise<TailFileResult> {
        return this.apiInvoker.invoke_alt<TailFileRequest, TailFileResult>(
            'FileBrowser.TailFile',
            req
        )
    }

    saveFile(req: SaveFileRequest): Promise<SaveFileResult> {
        return this.apiInvoker.invoke_alt<SaveFileRequest, SaveFileResult>(
            'FileBrowser.SaveFile',
            req
        )
    }

    createFile(req: CreateFileRequest): Promise<CreateFileResult> {
        return this.apiInvoker.invoke_alt<CreateFileRequest, CreateFileResult>(
            'FileBrowser.CreateFile',
            req
        )
    }

    deleteFiles(req: DeleteFilesRequest): Promise<DeleteFilesResult> {
        return this.apiInvoker.invoke_alt<DeleteFilesRequest, DeleteFilesResult>(
            'FileBrowser.DeleteFiles',
            req
        )
    }

    renameFile(req: RenameFileRequest): Promise<RenameFileResult> {
        return this.apiInvoker.invoke_alt<RenameFileRequest, RenameFileResult>(
            'FileBrowser.RenameFile',
            req
        )
    }

    checkFilesPermissions(req: CheckFilesPermissionsRequest): Promise<CheckFilesPermissionsResult> {
        return this.apiInvoker.invoke_alt<CheckFilesPermissionsRequest, CheckFilesPermissionsResult>(
            'FileBrowser.CheckFilesPermissions',
            req
        )
    }

}

export default FileBrowserClient
