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

import React, {Component, RefObject} from "react";

import {FileBrowserClient} from "../../client";
import type {
    FileOperation,
    StorageFolderUsage,
    StorageUsageResult,
    TrashEntry,
    TrashRefusal
} from "../../client/file-browser-client";
import {AppContext} from "../../common";
import {ListFilesResult} from "../../client/data-model";
import {LocalStorageService} from "../../service";
import {fileActivityStore} from "../../service/file-activity-store";
import Utils, {decodeFileContent, encodeFileContent} from "../../common/utils";
import {docsUrl} from "../../common/docs-links";
import {uuid} from "../../common/uuid";
import {
    Alert,
    Box,
    Button,
    ButtonDropdown,
    CodeEditor,
    Container,
    FormField,
    Header,
    Icon,
    Input,
    Link,
    Modal,
    SpaceBetween,
    StatusIndicator,
    Tabs,
    Tiles,
    toast,
    usePhone
} from "../../ui";
import type {ButtonDropdownProps, CodeEditorProps, IconName} from "../../ui";
import FileBrowserTable, {entryIcon, entryKey, FileBrowserEntry, FileBrowserMenuItem, formatFileSize} from "./file-browser-table";
import FileBrowserPath, {describeListingFailure} from "./file-browser-path";
import {bastionHost, describeKeyFailure} from "./bastion-host";
import UploadDialog from "./upload-dialog";
import FilePreview from "./file-preview";
import FilesystemTiles, {FilesystemTile} from "./filesystem-tiles";
import FileTransferGuide from "./file-transfer-guide";
import FreeSpaceView, {summarizeTrashSize} from "./free-space-view";
import TrashView, {EmptyTrashModal} from "./trash-view";
import MoveCopyDialog, {MoveCopySource} from "./move-copy-dialog";
import PermanentDeleteDialog, {PermanentDeleteItem} from "./permanent-delete-dialog";
import {describeDownloadFailure, startBrowserDownload} from "./file-download";
import "./file-browser.css";
import IdeaForm from "../../components/form";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {Constants} from "../../common/constants";
import {withRouter} from "../../navigation/navigation-utils";

export {describeDownloadFailure} from "./file-download";
export {describeUploadFailure, describeUploadOutcome, uploadName} from "./upload-dialog";

type FilesTabId = "files" | "free-space" | "trash" | "favorites" | "file-transfer"

const VALID_TABS: ReadonlySet<string> = new Set(["files", "free-space", "trash", "favorites", "file-transfer"])
const FILE_BROWSER_API_PATH = "/cluster-manager/api/v1"
const RECENT_DESTINATIONS_KEY = "recent-move-destinations"
const MAX_RECENT_DESTINATIONS = 5

interface FilePermissionInfo {
    file?: string
    has_permission?: boolean
    is_protected?: boolean
}

interface ApiErrorLike {
    errorCode?: string
    message?: string
}

export interface IdeaFileBrowserProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
}

export interface IdeaFileBrowserState {
    files: FileBrowserEntry[]
    favorites: FileBrowserEntry[]
    cwd: string
    listing: boolean
    selectedFiles: FileBrowserEntry[]
    selectedFavorites: FileBrowserEntry[]
    showHiddenFiles: boolean
    editorOpen: boolean
    activeTabId: FilesTabId
    downloadPemLoading: boolean
    downloadPpkLoading: boolean
    sshHostIp: string
    sshAccess: boolean
    fileTransferMethod: "file-zilla" | "winscp"
    filesToRename: FileBrowserEntry[]
    showRenameModal: boolean
    renameFormValues: Record<string, string>
    renameValidationErrors: Record<string, string>
    filePermissions: Map<string, FilePermissionInfo>
    homeDir: string
    listError: string | null
    truncated: boolean
    listingLoaded?: boolean
    cannotOpen: {file: FileBrowserEntry; reason: "large" | "binary"} | null
    uploadOpen: boolean
    // Storage usage for Free up space & quotas
    homeUsage: StorageUsageResult | null
    homeUsageLoading: boolean
    homeUsageError: string | null
    // Trash state
    trashEntries: TrashEntry[]
    trashRetentionDays: number
    trashLoading: boolean
    trashError: string | null
    // Empty trash confirmation dialog
    emptyTrashTarget: {entries: TrashEntry[]; subset: boolean} | null
    emptyTrashBusy: boolean
    emptyTrashError: string | null
    // Move / Copy dialog
    moveCopyModal: {mode: "move" | "copy"; sources: MoveCopySource[]} | null
    recentDestinations: string[]
    tiles: FilesystemTile[]
    // Permanent delete dialog when TrashFiles refuses with other_file_system
    permanentDeleteItems: PermanentDeleteItem[] | null
}

/** One operation on the current selection, offered by the toolbar and the row menu. */
interface FileBrowserAction {
    id: string
    text: string
    enabled: boolean
    run: () => void
}

export interface IdeaFileEditorProps {
    show: boolean
    onSave: (file: string, content: string) => Promise<boolean>
    onClose: () => void
    language?: CodeEditorProps.Language
    filepath?: string
    content?: string
}

export interface IdeaFileEditorState {
    editorPreferences: CodeEditorProps.Preferences
    language: CodeEditorProps.Language
    filepath: string
    content: string
    onSaveMessage: React.ReactNode | null
}

const LANGUAGES: Record<string, CodeEditorProps.Language> = {
    sh: "sh", bash: "sh", zsh: "sh", csh: "sh", tcsh: "sh", ksh: "sh", pbs: "sh", slurm: "sh", job: "sh",
    json: "json", py: "python", yaml: "yaml", yml: "yaml", j2: "jinja2", jinja: "jinja2", jinja2: "jinja2"
}

/** Highlighting for a file by its name; job scripts often have no extension, and read best as shell. */
export function editorLanguage(name: string): CodeEditorProps.Language {
    const dot = name.lastIndexOf(".")
    if (dot <= 0) {
        return "sh"
    }
    return LANGUAGES[name.substring(dot + 1).toLowerCase()] ?? "text"
}

class IdeaFileEditorModal extends Component<IdeaFileEditorProps, IdeaFileEditorState> {

    onSaveTimeout: ReturnType<typeof setTimeout> | null = null

    constructor(props: IdeaFileEditorProps) {
        super(props)
        this.state = {
            editorPreferences: {wrapLines: true},
            filepath: this.props.filepath ?? "",
            content: this.props.content ?? "",
            language: this.props.language ?? "text",
            onSaveMessage: null
        }
    }

    componentWillUnmount() {
        if (this.onSaveTimeout != null) {
            clearTimeout(this.onSaveTimeout)
        }
    }

    setContent(filepath: string, content: string) {
        this.setState({filepath, content})
    }

    setLanguage(language: CodeEditorProps.Language) {
        this.setState({language})
    }

    render() {
        const showStatus = (success: boolean, errorMessage?: string) => {
            if (this.onSaveTimeout != null) {
                clearTimeout(this.onSaveTimeout)
            }
            this.setState({
                onSaveMessage: success
                    ? <StatusIndicator type="success">Saved</StatusIndicator>
                    : <StatusIndicator type="error">{`Not saved: ${errorMessage ?? "unknown error"}`}</StatusIndicator>
            }, () => {
                this.onSaveTimeout = setTimeout(() => {
                    this.setState({onSaveMessage: null})
                }, 10000)
            })
        }

        return (
            <Modal
                visible={this.props.show}
                onDismiss={this.props.onClose}
                size="max"
                header={<span className="mono">{this.state.filepath}</span>}
                footer={
                    <div className="idea-editor-footer">
                        <div aria-live="polite">{this.state.onSaveMessage}</div>
                        <SpaceBetween size="xs" direction="horizontal">
                            <Button variant="normal" onClick={this.props.onClose}>Cancel</Button>
                            <Button
                                variant="primary"
                                onClick={() => {
                                    this.props.onSave(this.state.filepath, this.state.content).then(() => {
                                        showStatus(true)
                                    }).catch((error: unknown) => {
                                        const err = asApiError(error)
                                        if (err.errorCode === "UNAUTHORIZED_ACCESS") {
                                            showStatus(false, "Permission denied")
                                        } else {
                                            showStatus(false, err.message)
                                        }
                                    })
                                }}
                            >
                                Save
                            </Button>
                        </SpaceBetween>
                    </div>
                }
            >
                <CodeEditor
                    language={this.state.language}
                    value={this.state.content}
                    ariaLabel={`Contents of ${this.state.filepath}`}
                    preferences={this.state.editorPreferences}
                    onPreferencesChange={(e) => this.setState({editorPreferences: e.detail})}
                    onChange={(e) => this.setState({content: e.detail.value})}
                    editorContentHeight={Math.max(240, window.innerHeight - 260)}
                />
            </Modal>
        )
    }
}

function asApiError(error: unknown): ApiErrorLike {
    if (error != null && typeof error === "object") {
        const record = error as {errorCode?: unknown; message?: unknown}
        return {
            errorCode: typeof record.errorCode === "string" ? record.errorCode : undefined,
            message: typeof record.message === "string" ? record.message : undefined
        }
    }
    return {}
}

/** A path for a query string: names can hold & # + and the like, slashes read better as they are. */
export function encodePath(path: string): string {
    return path.split("/").map(encodeURIComponent).join("/")
}

const JOB_SCRIPT_EXTENSIONS = new Set(["sh", "bash", "pbs", "slurm", "job"])

/** A file the preview offers to run as a job. Any file can still go to the submit form as an input file, from Actions. */
export function isJobScript(name: string): boolean {
    const dot = name.lastIndexOf(".")
    return dot > 0 && JOB_SCRIPT_EXTENSIONS.has(name.substring(dot + 1).toLowerCase())
}

/** Plain explanation for a non-cross-filesystem trash refusal. */
function describeTrashRefusal(refusal: TrashRefusal): string {
    const name = refusal.path.split("/").filter(Boolean).pop() ?? refusal.path
    if (refusal.message) {
        return `${name}: ${refusal.message}`
    }
    switch (refusal.reason) {
        case "permission":
            return `${name}: permission denied.`
        case "protected":
            return `${name}: protected item cannot be moved to trash.`
        case "not_found":
            return `${name}: no longer exists.`
        default:
            return `${name}: could not be moved to trash.`
    }
}

/** Enriches directory entries with measured sizes from a GetStorageUsage result. */
export function applyFolderSizes(
    entries: FileBrowserEntry[],
    cwd: string,
    usage: StorageUsageResult
): FileBrowserEntry[] {
    const folders = usage.folders ?? []
    if (folders.length === 0) {
        return entries
    }
    const normalizedCwd = cwd.replace(/\/+$/, "") || "/"
    const byPath = new Map<string, StorageFolderUsage>()
    const byName = new Map<string, StorageFolderUsage>()
    for (const folder of folders) {
        byPath.set(folder.path.replace(/\/+$/, ""), folder)
        byName.set(folder.name, folder)
    }
    const estimated = usage.source === "analytics"
    let changed = false
    const updated = entries.map((entry) => {
        if (!entry.isDir) {
            return entry
        }
        const fullPath = normalizedCwd === "/" ? `/${entry.name}` : `${normalizedCwd}/${entry.name}`
        const match = byPath.get(fullPath) ?? byName.get(entry.name)
        if (match == null) {
            return entry
        }
        if (match.unreadable) {
            changed = true
            return {...entry, size: undefined, sizeUnreadable: true, sizePartial: false, sizeEstimated: false}
        }
        if (match.measured === false) {
            return entry
        }
        changed = true
        return {
            ...entry,
            size: match.bytes,
            sizePartial: Boolean(match.partial),
            sizeEstimated: estimated && !match.partial,
            sizeUnreadable: false
        }
    })
    return changed ? updated : entries
}

/** Computes the highest quota usage percentage across reported quotas. */
function highestQuotaPercent(usage: StorageUsageResult | null): {percent: number; volume: string} | null {
    const quotas = usage?.quotas ?? []
    const counted = quotas.some((q) => !q.qtree) ? quotas.filter((q) => !q.qtree) : quotas
    let peak: {percent: number; volume: string} | null = null
    for (const quota of counted) {
        if (quota.limit_bytes && quota.limit_bytes > 0) {
            const percent = (quota.used_bytes / quota.limit_bytes) * 100
            if (peak == null || percent > peak.percent) {
                peak = {percent, volume: quota.target || quota.volume || "Storage"}
            }
        }
    }
    return peak
}

interface FilesToolbarProps {
    actions: FileBrowserAction[]
    viewOptions: ButtonDropdownProps.ItemOrGroup[]
    menu: React.ReactNode
    onToggleHidden: () => void
    onRefresh: () => void
    onCreateFolder: () => void
    onUpload: () => void
}

/** Upload stays a button on a phone; the rest folds into one menu so the row fits. */
function FilesToolbar({actions, viewOptions, menu, onToggleHidden, onRefresh, onCreateFolder, onUpload}: FilesToolbarProps) {
    const phone = usePhone()
    const upload = <Button variant="primary" iconName="upload" onClick={onUpload}>Upload files</Button>
    if (phone) {
        const items: ButtonDropdownProps.ItemOrGroup[] = [
            {id: "refresh", text: "Refresh", iconName: "refresh"},
            {id: "create-folder", text: "Create folder", iconName: "folder"},
            {text: "Actions", items: actions.map((action) => ({id: action.id, text: action.text, disabled: !action.enabled}))},
            ...viewOptions
        ]
        return (
            <div className="idea-files-toolbar">
                {upload}
                <ButtonDropdown
                    variant="icon"
                    ariaLabel="More actions"
                    items={items}
                    onItemClick={(event) => {
                        const id = event.detail.id
                        if (id === "refresh") {
                            onRefresh()
                        } else if (id === "create-folder") {
                            onCreateFolder()
                        } else if (id === "toggle-hidden") {
                            onToggleHidden()
                        } else {
                            actions.find((action) => action.id === id)?.run()
                        }
                    }}
                />
            </div>
        )
    }
    return (
        <div className="idea-files-toolbar">
            <Button variant="icon" iconName="refresh" ariaLabel="Refresh" onClick={onRefresh}/>
            {menu}
            <Button onClick={onCreateFolder}>Create folder</Button>
            {upload}
        </div>
    )
}

interface SelectionBarProps {
    count: number
    actions: FileBrowserAction[]
    /** The full Actions menu, for everything not directly on the bar. */
    menu: React.ReactNode
    onClear: () => void
}

/** Takes the toolbar's place while something is selected. A phone pins this as a bottom bar. */
function SelectionBar({count, actions, menu, onClear}: SelectionBarProps) {
    const phone = usePhone()
    const button = (action: FileBrowserAction | undefined, label: string, iconName: IconName) => action && (
        phone
            ? <Button variant="icon" iconName={iconName} ariaLabel={label} disabled={!action.enabled} onClick={action.run}/>
            : <Button iconName={iconName} disabled={!action.enabled} onClick={action.run}>{label}</Button>
    )
    const find = (id: string) => actions.find((candidate) => candidate.id === id)
    return (
        <div className="idea-selection-bar" role="toolbar" aria-label="Selection actions">
            <span className="idea-selection-bar__count" aria-live="polite">{`${count.toLocaleString()} selected`}</span>
            {button(find("move"), "Move", "folder")}
            {!phone && button(find("copy-items"), "Copy", "copy")}
            {button(find("download"), "Download", "download")}
            {button(find("trash"), "Move to trash", "trash")}
            {menu}
            <Button variant="icon" iconName="close" ariaLabel="Clear selection" onClick={onClear}/>
        </div>
    )
}

function tabFromSearch(params: URLSearchParams): FilesTabId {
    const raw = params.get("view")
    if (raw != null && VALID_TABS.has(raw)) {
        return raw as FilesTabId
    }
    return "files"
}

class IdeaFileBrowser extends Component<IdeaFileBrowserProps, IdeaFileBrowserState> {

    fileEditor: RefObject<IdeaFileEditorModal | null>
    _fileBrowserClient: FileBrowserClient
    createFolderForm: RefObject<IdeaForm | null>
    localStorage: LocalStorageService
    private mounted = false
    private cwdUsageTimer: ReturnType<typeof setTimeout> | null = null
    private homeUsageTimer: ReturnType<typeof setTimeout> | null = null
    private cwdUsageToken = 0
    private listFilesSeq = 0
    private homeUsageSeq = 0
    private trashSeq = 0
    private emptyTrashRequest: {key: string; id: string} | null = null
    private unsubscribeActivity: (() => void) | null = null
    private lastActivityVersion = 0

    constructor(props: IdeaFileBrowserProps) {
        super(props)

        const localStoragePrefix = (): string => {
            const authService = AppContext.get().auth()
            return `${authService.getAwsRegion()}/${authService.getClusterName()}/${authService.getUsername()}`
        }

        this.fileEditor = React.createRef()
        this.localStorage = new LocalStorageService({prefix: localStoragePrefix()})
        this.state = {
            files: [],
            favorites: [],
            cwd: "/",
            listing: true,
            selectedFiles: [],
            selectedFavorites: [],
            showHiddenFiles: false,
            editorOpen: false,
            activeTabId: tabFromSearch(props.searchParams),
            downloadPemLoading: false,
            downloadPpkLoading: false,
            sshHostIp: "",
            sshAccess: false,
            fileTransferMethod: "file-zilla",
            filesToRename: [],
            showRenameModal: false,
            renameFormValues: {},
            renameValidationErrors: {},
            filePermissions: new Map<string, FilePermissionInfo>(),
            homeDir: "",
            listError: null,
            truncated: false,
            cannotOpen: null,
            uploadOpen: false,
            homeUsage: null,
            homeUsageLoading: false,
            homeUsageError: null,
            trashEntries: [],
            trashRetentionDays: 7,
            trashLoading: false,
            trashError: null,
            emptyTrashTarget: null,
            emptyTrashBusy: false,
            emptyTrashError: null,
            moveCopyModal: null,
            recentDestinations: this.readRecentDestinations(),
            tiles: [],
            permanentDeleteItems: null
        }
        this._fileBrowserClient = AppContext.get().client().fileBrowser()
        this.createFolderForm = React.createRef()
    }

    componentDidMount() {
        this.mounted = true
        this.lastActivityVersion = fileActivityStore.get().finishedVersion
        this.unsubscribeActivity = fileActivityStore.subscribe(() => {
            const current = fileActivityStore.get()
            if (current.finishedVersion > this.lastActivityVersion) {
                this.lastActivityVersion = current.finishedVersion
                if (this.mounted) {
                    void this.listFiles(this.getCwd())
                    void this.loadTrash()
                    void this.loadHomeUsage(false)
                }
            }
        })

        AppContext.get().getClusterSettingsService().getModuleSettings(Constants.MODULE_BASTION_HOST).then((moduleInfo) => {
            if (this.mounted) {
                this.setState({
                    sshHostIp: bastionHost(moduleInfo),
                    sshAccess: true
                })
            }
        }).catch((error: unknown) => {
            if (this.mounted && asApiError(error).errorCode === "MODULE_NOT_FOUND") {
                this.setState({sshAccess: false})
            }
        })

        AppContext.get().auth().getUser().then((user) => {
            if (this.mounted) {
                this.setState({homeDir: Utils.asString(user?.home_dir)})
            }
        }).catch(() => undefined)

        this.listFavorites()
        void this.loadHomeUsage(false)
        void this.loadTrash()
        const cwd = this.props.searchParams.get("cwd")
        this.listFiles(cwd || undefined).finally()
    }

    componentDidUpdate(previousProps: IdeaFileBrowserProps) {
        const nextView = tabFromSearch(this.props.searchParams)
        const prevView = tabFromSearch(previousProps.searchParams)
        if (nextView !== prevView && nextView !== this.state.activeTabId) {
            this.setState({activeTabId: nextView})
            if (nextView === "trash") {
                void this.loadTrash()
            } else if (nextView === "free-space") {
                void this.loadHomeUsage(false)
                void this.loadTrash()
            }
        }
    }

    componentWillUnmount() {
        this.mounted = false
        this.unsubscribeActivity?.()
        if (this.cwdUsageTimer != null) {
            clearTimeout(this.cwdUsageTimer)
        }
        if (this.homeUsageTimer != null) {
            clearTimeout(this.homeUsageTimer)
        }
    }

    fileBrowserClient(): FileBrowserClient {
        return this._fileBrowserClient
    }

    readRecentDestinations(): string[] {
        const raw = this.localStorage.getItem(RECENT_DESTINATIONS_KEY)
        if (raw == null) {
            return []
        }
        try {
            const parsed: unknown = JSON.parse(raw)
            if (Array.isArray(parsed)) {
                return parsed.filter((item): item is string => typeof item === "string" && item.startsWith("/"))
            }
        } catch {
            // Ignore corrupt localStorage entries.
        }
        return []
    }

    rememberDestination(destination: string): void {
        const next = [destination, ...this.state.recentDestinations.filter((item) => item !== destination)]
            .slice(0, MAX_RECENT_DESTINATIONS)
        this.localStorage.setItem(RECENT_DESTINATIONS_KEY, JSON.stringify(next))
        this.setState({recentDestinations: next})
    }

    convert(payload?: ListFilesResult): FileBrowserEntry[] {
        if (payload?.listing == null) {
            return []
        }
        return payload.listing.map((entry) => ({
            id: entry.file_id ?? entry.name ?? "",
            name: entry.name ?? "",
            isDir: entry.is_dir,
            isHidden: entry.is_hidden,
            modDate: entry.mod_date,
            // Directories report filesystem block size (4096) in ListFiles; wait for GetStorageUsage.
            size: entry.is_dir ? undefined : entry.size
        }))
    }

    getCwd(): string {
        return this.state.cwd
    }

    checkFileSize(file: FileBrowserEntry): boolean {
        const maxFileSize = 5 * 1024 * 1024
        if (file.size && file.size > maxFileSize) {
            this.setState({cannotOpen: {file, reason: "large"}})
            return false
        }
        return true
    }

    showToast(id: string, message: string, type: "error" | "info" = "error") {
        if (type === "error") {
            toast.error(message, {autoClose: false, toastId: id})
        } else {
            toast.info(message, {autoClose: 2500, toastId: id})
        }
    }

    /** Loads home-level storage usage (quotas, biggest folders, unchanged folders) quietly. */
    async loadHomeUsage(refresh: boolean): Promise<void> {
        if (this.homeUsageTimer != null) {
            clearTimeout(this.homeUsageTimer)
            this.homeUsageTimer = null
        }
        const seq = this.homeUsageSeq + 1
        this.homeUsageSeq = seq
        if (this.mounted) {
            this.setState({homeUsageLoading: true, homeUsageError: null})
        }
        try {
            const request: {refresh?: boolean} = refresh ? {refresh: true} : {}
            const result = await this.fileBrowserClient().getStorageUsage(request)
            if (!this.mounted || this.homeUsageSeq !== seq) {
                return
            }
            const nextUsage = result.state === "computing" && this.state.homeUsage?.state === "ready"
                ? this.state.homeUsage
                : result
            this.setState((previous) => {
                const isHome = Boolean(result.home) && previous.cwd === result.home
                const updatedFiles = isHome && result.state === "ready"
                    ? applyFolderSizes(previous.files, previous.cwd, result)
                    : previous.files
                return {
                    homeUsage: nextUsage,
                    homeUsageLoading: false,
                    homeUsageError: result.state === "error" ? (result.message || "Storage usage could not be read.") : null,
                    files: updatedFiles
                }
            })
            if (result.state === "computing" || result.progress?.running) {
                this.homeUsageTimer = setTimeout(() => {
                    if (this.mounted && this.homeUsageSeq === seq) {
                        void this.loadHomeUsage(false)
                    }
                }, 2000)
            }
        } catch (error) {
            if (this.mounted && this.homeUsageSeq === seq) {
                const err = asApiError(error)
                this.setState({
                    homeUsageLoading: false,
                    homeUsageError: err.message || "Storage usage could not be read."
                })
            }
        }
    }

    /** Loads folder sizes for the currently listed directory after rows are already on screen. */
    loadFolderSizesForCwd(cwd: string): void {
        if (this.cwdUsageTimer != null) {
            clearTimeout(this.cwdUsageTimer)
            this.cwdUsageTimer = null
        }
        const token = this.cwdUsageToken + 1
        this.cwdUsageToken = token

        // If home usage already arrived and covers this directory, apply immediately.
        if (this.state.homeUsage?.state === "ready" && this.state.homeUsage.home === cwd) {
            this.setState((previous) => ({
                files: previous.cwd === cwd && this.state.homeUsage != null
                    ? applyFolderSizes(previous.files, cwd, this.state.homeUsage)
                    : previous.files
            }))
            return
        }

        const request = this.state.homeDir && cwd === this.state.homeDir ? {} : {folder: cwd}
        const fetchSizes = () => {
            this.fileBrowserClient().getStorageUsage(request).then((result) => {
                if (!this.mounted || this.cwdUsageToken !== token) {
                    return
                }
                if (result.state === "ready") {
                    this.setState((previous) => ({
                        files: previous.cwd === cwd ? applyFolderSizes(previous.files, cwd, result) : previous.files
                    }))
                } else if (result.state === "computing") {
                    this.cwdUsageTimer = setTimeout(fetchSizes, 2000)
                }
            }).catch(() => undefined)
        }
        fetchSizes()
    }

    /** Loads the caller's trash listing quietly, ignoring stale out-of-order responses. */
    async loadTrash(): Promise<void> {
        const seq = this.trashSeq + 1
        this.trashSeq = seq
        if (this.mounted) {
            this.setState({trashLoading: true, trashError: null})
        }
        try {
            const result = await this.fileBrowserClient().listTrash()
            if (!this.mounted || this.trashSeq !== seq) {
                return
            }
            this.setState({
                trashEntries: result.entries ?? [],
                trashRetentionDays: result.retention_days ?? 7,
                trashLoading: false,
                trashError: null
            })
        } catch (error) {
            if (this.mounted && this.trashSeq === seq) {
                const err = asApiError(error)
                this.setState({
                    trashLoading: false,
                    trashError: err.message || "Could not load trash."
                })
            }
        }
    }

    /**
     * List a directory, ignoring stale out-of-order responses. `onError` takes the failure
     * instead of the alert above the table, for callers that show it where the user is looking.
     */
    listFiles(cwd?: string, onError?: (error: unknown) => void): Promise<boolean> {
        const seq = this.listFilesSeq + 1
        this.listFilesSeq = seq
        this.setState({listing: true})
        return this.fileBrowserClient().listFiles({cwd}).then((result: ListFilesResult) => {
            if (!this.mounted || this.listFilesSeq !== seq) {
                return false
            }
            const resolvedCwd = Utils.asString(result.cwd, "/")
            const nextParams = new URLSearchParams(this.props.searchParams)
            nextParams.set("cwd", resolvedCwd)
            this.props.setSearchParams(nextParams)
            const converted = this.convert(result)
            const enriched = this.state.homeUsage?.state === "ready" && this.state.homeUsage.home === resolvedCwd
                ? applyFolderSizes(converted, resolvedCwd, this.state.homeUsage)
                : converted
            this.setState({
                files: enriched,
                cwd: resolvedCwd,
                selectedFiles: [],
                listing: false,
                listError: null,
                listingLoaded: true,
                truncated: (result as ListFilesResult & {truncated?: boolean}).truncated === true
            }, () => {
                if (enriched.some((entry) => entry.isDir)) {
                    this.loadFolderSizesForCwd(resolvedCwd)
                }
            })
            return true
        }).catch((error: unknown) => {
            if (!this.mounted || this.listFilesSeq !== seq) {
                return false
            }
            this.setState({listing: false})
            if (onError != null) {
                onError(error)
            } else {
                this.setState({listError: describeListingFailure(cwd ?? "", error)})
            }
            return false
        })
    }

    /** Open a path the user typed. Resolves to null when it opened, or to the error message. */
    navigateToTypedPath(path: string): Promise<string | null> {
        const failure: {message: string | null} = {message: null}
        return this.listFiles(path, (error) => {
            failure.message = describeListingFailure(path, error)
        }).then((listed) => (listed ? null : (failure.message ?? `Cannot open ${path}.`)))
    }

    switchTab(tabId: FilesTabId): void {
        const nextParams = new URLSearchParams(this.props.searchParams)
        if (tabId === "files") {
            nextParams.delete("view")
        } else {
            nextParams.set("view", tabId)
        }
        this.props.setSearchParams(nextParams)
        this.setState({activeTabId: tabId})
        if (tabId === "trash") {
            void this.loadTrash()
        } else if (tabId === "free-space") {
            void this.loadHomeUsage(false)
            void this.loadTrash()
        }
    }

    listFavorites() {
        const favorites = this.localStorage.getItem("favorites")
        if (favorites == null) {
            this.setState({favorites: []})
            return
        }
        try {
            const parsed: unknown = JSON.parse(favorites)
            this.setState({favorites: Array.isArray(parsed) ? (parsed as FileBrowserEntry[]) : []})
        } catch {
            this.setState({favorites: []})
        }
    }

    addFavorite(file: FileBrowserEntry) {
        const favorites = [...this.state.favorites]
        const path = this.getFilePath(file)
        const parent = path.substring(0, path.lastIndexOf("/"))
        const favorite: FileBrowserEntry = {
            id: file.id,
            name: `(${parent}) ${file.name}`,
            isDir: file.isDir,
            size: file.size,
            modDate: file.modDate,
            path
        }
        if (!favorites.some((candidate) => candidate.path === path)) {
            favorites.push(favorite)
            this.localStorage.setItem("favorites", JSON.stringify(favorites))
            this.setState({favorites})
        }
    }

    removeFavorite(file: FileBrowserEntry) {
        const favorites = this.state.favorites.filter((favorite) => favorite.path !== file.path)
        this.localStorage.setItem("favorites", JSON.stringify(favorites))
        this.setState({favorites})
    }

    getFilePath(file: FileBrowserEntry): string {
        if (file.path != null) {
            return file.path
        }
        const cwd = this.getCwd()
        return cwd === "/" ? `/${file.name}` : `${cwd}/${file.name}`
    }

    /**
     * Moves any selection of files and folders to trash immediately, with Undo in the toast.
     * Refusals with `other_file_system` open one permanent-delete dialog that runs in the background.
     * Returns the paths actually moved to trash, and leaves the selection intact when the request fails.
     */
    async trashPaths(paths: string[], hints: Map<string, PermanentDeleteItem> = new Map()): Promise<string[]> {
        if (paths.length === 0) {
            return []
        }
        try {
            const result = await this.fileBrowserClient().trashFiles({paths})
            const trashed = result.trashed ?? []
            const refused = result.refused ?? []

            if (trashed.length > 0) {
                const quotaPeak = highestQuotaPercent(this.state.homeUsage)
                const nearFull = quotaPeak != null && quotaPeak.percent >= 90
                const what = trashed.length === 1
                    ? trashed[0].name
                    : `${trashed.length.toLocaleString()} items`
                const trashedIds = trashed.map((entry) => entry.id)
                const toastId = `trash-undo-${Date.now()}`
                const message = nearFull
                    ? `Moved ${what} to trash. Space comes back when the trash is emptied.`
                    : `Moved ${what} to trash.`

                toast.info(message, {
                    toastId,
                    autoClose: 10000,
                    action: (
                        <SpaceBetween direction="horizontal" size="xs">
                            <Button
                                onClick={() => {
                                    toast.dismiss(toastId)
                                    void this.restoreTrashIds(trashedIds)
                                }}
                            >
                                Undo
                            </Button>
                            {nearFull && (
                                <Button
                                    onClick={() => {
                                        toast.dismiss(toastId)
                                        this.openEmptyTrashAll()
                                    }}
                                >
                                    Empty now
                                </Button>
                            )}
                        </SpaceBetween>
                    )
                })

                void this.listFiles(this.getCwd())
                void this.loadTrash()
                void this.loadHomeUsage(false)
            }

            const crossFs = refused.filter((item) => item.reason === "other_file_system")
            const otherRefused = refused.filter((item) => item.reason !== "other_file_system")

            if (crossFs.length > 0) {
                const permanentItems: PermanentDeleteItem[] = crossFs.map((refusal) => {
                    const known = hints.get(refusal.path)
                    if (known != null) {
                        return known
                    }
                    const name = refusal.path.split("/").filter(Boolean).pop() ?? refusal.path
                    return {path: refusal.path, name, isDir: false}
                })
                this.setState({permanentDeleteItems: permanentItems})
            }

            if (otherRefused.length > 0) {
                const summary = otherRefused.slice(0, 3).map(describeTrashRefusal).join(" ")
                const extra = otherRefused.length > 3 ? ` and ${(otherRefused.length - 3).toLocaleString()} more.` : ""
                this.showToast("trash-refused", `${summary}${extra}`)
            }
            return trashed.map((entry) => entry.original_path)
        } catch (error) {
            const err = asApiError(error)
            const plainMessage = err.message ? err.message.replace(/^Invalid params:\s*/i, "") : undefined
            const msg = err.errorCode === "UNAUTHORIZED_ACCESS"
                ? "Permission denied."
                : (plainMessage || "Could not move items to trash.")
            // Show the server's message plainly and keep the user's selection intact.
            this.showToast("trash-error", msg)
            return []
        }
    }

    trashSelection(entries: FileBrowserEntry[]): void {
        const hints = new Map<string, PermanentDeleteItem>()
        const paths = entries.map((entry) => {
            const path = this.getFilePath(entry)
            hints.set(path, {
                path,
                name: entry.name,
                isDir: Boolean(entry.isDir),
                size: entry.size,
                sizePartial: entry.sizePartial
            })
            return path
        })
        void this.trashPaths(paths, hints)
    }

    trashFromFreeSpace = async (paths: string[]): Promise<string[]> => {
        const hints = new Map<string, PermanentDeleteItem>()
        const knownFolders = [
            ...(this.state.homeUsage?.largest ?? []),
            ...(this.state.homeUsage?.folders ?? [])
        ]
        for (const path of paths) {
            const folder = knownFolders.find((item) => item.path === path)
            hints.set(path, {
                path,
                name: folder?.name ?? (path.split("/").filter(Boolean).pop() ?? path),
                isDir: true,
                size: folder?.bytes,
                sizePartial: folder?.partial
            })
        }
        return this.trashPaths(paths, hints)
    }

    restoreTrashIds = async (ids: string[]): Promise<void> => {
        if (ids.length === 0) {
            return
        }
        try {
            const result = await this.fileBrowserClient().restoreTrash({ids})
            const restored = result.restored ?? []
            const refused = result.refused ?? []
            if (restored.length > 0) {
                const msg = restored.length === 1
                    ? `Restored to ${restored[0].path}.`
                    : `Restored ${restored.length.toLocaleString()} items.`
                toast.info(msg, {autoClose: 4000, toastId: "trash-restored"})
                void this.listFiles(this.getCwd())
                void this.loadTrash()
                void this.loadHomeUsage(false)
            }
            if (refused.length > 0) {
                const details = refused.slice(0, 3).map((item) => item.message || item.reason).join(" ")
                this.showToast("trash-restore-refused", `Could not restore some items: ${details}`)
            }
        } catch (error) {
            const err = asApiError(error)
            this.showToast("trash-restore-error", err.message || "Could not restore items from trash.")
        }
    }

    openEmptyTrashAll = (): void => {
        if (this.state.trashEntries.length === 0) {
            void this.loadTrash()
            return
        }
        this.emptyTrashRequest = null
        this.setState({
            emptyTrashTarget: {entries: this.state.trashEntries, subset: false},
            emptyTrashError: null
        })
    }

    confirmEmptyTrash = async (): Promise<void> => {
        const target = this.state.emptyTrashTarget
        if (target == null || this.state.emptyTrashBusy) {
            return
        }
        const ids = target.subset ? target.entries.map((entry) => entry.id) : undefined
        const key = JSON.stringify([target.subset, ids ?? null])
        if (this.emptyTrashRequest == null || this.emptyTrashRequest.key !== key) {
            this.emptyTrashRequest = {key, id: uuid()}
        }
        const requestId = this.emptyTrashRequest.id
        this.setState({emptyTrashBusy: true, emptyTrashError: null})
        try {
            const response = await this.fileBrowserClient().startOperation({
                kind: "empty_trash",
                request_id: requestId,
                ids
            })
            fileActivityStore.trackOperation(this.fileBrowserClient(), response.operation)
            this.emptyTrashRequest = null
            this.setState({emptyTrashTarget: null, emptyTrashBusy: false, emptyTrashError: null})
            toast.info("Emptying trash in Activity.", {autoClose: 3000, toastId: "empty-trash-started"})
        } catch (error) {
            const err = asApiError(error)
            const plainMessage = err.message ? err.message.replace(/^Invalid params:\s*/i, "") : undefined
            this.setState({
                emptyTrashBusy: false,
                emptyTrashError: plainMessage || "Could not start emptying trash."
            })
        }
    }

    /**
     * Downloads a single regular file directly.
     * Folders and multi-file selections start an archive operation in Activity, with Download when ready.
     */
    downloadFiles(files: FileBrowserEntry[]) {
        if (files.length === 0) {
            return
        }
        const what = files.length === 1 ? files[0].name : `${files.length.toLocaleString()} items`
        const singleFile = files.length === 1 && !files[0].isDir
        if (singleFile) {
            startBrowserDownload(this.getFilePath(files[0])).catch((error: unknown) => {
                this.showToast("download-error", describeDownloadFailure(what, asApiError(error)))
            })
            return
        }
        this.fileBrowserClient().startOperation({
            kind: "archive",
            request_id: uuid(),
            sources: files.map((file) => this.getFilePath(file))
        }).then((result) => {
            fileActivityStore.trackOperation(this.fileBrowserClient(), result.operation)
            fileActivityStore.setPanelOpen(true)
            toast.info(`Preparing archive for ${what} in Activity.`, {autoClose: 4000, toastId: "archive-started"})
        }).catch((error: unknown) => {
            const err = asApiError(error)
            const cleaned = err.message ? err.message.replace(/^Invalid params:\s*/i, "") : err.message
            this.showToast("download-error", describeDownloadFailure(what, {...err, message: cleaned}))
        })
    }

    openMoveCopy(mode: "move" | "copy", entries: FileBrowserEntry[]) {
        if (entries.length === 0) {
            return
        }
        const sources: MoveCopySource[] = entries.map((entry) => ({
            path: this.getFilePath(entry),
            name: entry.name,
            isDir: Boolean(entry.isDir)
        }))
        this.setState({moveCopyModal: {mode, sources}})
    }

    onMoveCopyStarted = (operation: FileOperation, destination: string) => {
        this.rememberDestination(destination)
        fileActivityStore.trackOperation(this.fileBrowserClient(), operation)
        this.setState({moveCopyModal: null, selectedFiles: []})
        toast.info(`${operation.title} started in Activity.`, {autoClose: 3500, toastId: `op-${operation.id}`})
    }

    onPermanentDeleteStarted = (operation: FileOperation) => {
        fileActivityStore.trackOperation(this.fileBrowserClient(), operation)
        this.setState({permanentDeleteItems: null, selectedFiles: []})
        toast.info(`${operation.title} started in Activity.`, {autoClose: 3500, toastId: `op-${operation.id}`})
    }

    onOpenSelection(payload?: FileBrowserEntry) {
        if (payload == null) {
            return
        }
        if (payload.isDir) {
            this.listFiles(this.getFilePath(payload)).finally()
        } else {
            this.openFile(payload)
        }
    }

    onOpenFavorite(payload?: FileBrowserEntry) {
        if (payload == null) {
            return
        }
        if (payload.isDir) {
            this.listFiles(payload.path).then((listed) => {
                if (listed) {
                    this.switchTab("files")
                }
            })
        } else {
            this.openFile(payload)
        }
    }

    buildFileEditor() {
        return (
            <IdeaFileEditorModal
                ref={this.fileEditor}
                show={this.state.editorOpen}
                onSave={(file: string, content: string) => {
                    return this.fileBrowserClient().saveFile({
                        file,
                        content: encodeFileContent(content)
                    }).then(() => true)
                }}
                onClose={() => this.setState({editorOpen: false})}
            />
        )
    }

    openFile(file: FileBrowserEntry) {
        if (!this.checkFileSize(file)) {
            return
        }
        const path = this.getFilePath(file)
        this.fileBrowserClient().readFile({file: path}).then((result) => {
            this.fileEditor.current?.setContent(path, decodeFileContent(result.content ?? ""))
            this.fileEditor.current?.setLanguage(editorLanguage(file.name))
            this.setState({editorOpen: true})
        }).catch((error: unknown) => {
            const err = asApiError(error)
            if (err.errorCode === "NOT_A_TEXT_FILE") {
                this.setState({cannotOpen: {file, reason: "binary"}})
            } else if (err.errorCode === "UNAUTHORIZED_ACCESS") {
                this.showToast("open-denied", `You do not have access to ${file.name}. If you need it, ask its owner.`)
            } else {
                this.showToast(err.errorCode ?? "open-error", `Could not open ${file.name}: ${err.message ?? "unknown error"}`)
            }
        })
    }

    openFileInScriptWorkbench(file: FileBrowserEntry) {
        if (!this.checkFileSize(file)) {
            return
        }
        const path = this.getFilePath(file)
        this.fileBrowserClient().readFile({file: path}).then(() => {
            this.props.navigate(`/home/script-workbench?file=${encodePath(path)}`)
        }).catch((error: unknown) => {
            const err = asApiError(error)
            if (err.errorCode === "NOT_A_TEXT_FILE") {
                this.showToast("binary-file-error", "Cannot open binary files in Script Workbench. Only text files are supported.")
            } else {
                this.showToast(err.errorCode ?? "workbench-error", `Failed to open file: ${err.message ?? "unknown error"}`)
            }
        })
    }

    showUploadModal() {
        this.setState({uploadOpen: true})
    }

    uploadEndpoint = (cwd: string) => `${AppContext.get().getHttpEndpoint()}${FILE_BROWSER_API_PATH}/upload?cwd=${encodePath(cwd)}`

    buildCreateFolderForm() {
        return (
            <IdeaForm
                ref={this.createFolderForm}
                name="create-folder"
                modal={true}
                modalSize="medium"
                title="Create folder"
                primaryCtaTitle="Create folder"
                onSubmit={() => {
                    const form = this.createFolderForm.current
                    if (form == null || !form.validate()) {
                        return
                    }
                    const values = form.getValues()
                    const name = typeof values.name === "string" ? values.name : ""
                    const invalidName = this.validateFileName(name)
                    if (invalidName != null) {
                        form.setError("INVALID_PARAMS", invalidName)
                        return
                    }
                    this.fileBrowserClient().createFile({
                        cwd: this.getCwd(),
                        filename: name,
                        is_folder: true
                    }).then(() => {
                        this.listFiles(this.getCwd()).finally()
                        form.hideModal()
                    }).catch((error: unknown) => {
                        const err = asApiError(error)
                        form.setError(err.errorCode ?? "GENERAL_ERROR", `${err.message ?? "Could not create folder."}`.replace(/^Invalid params: /, ""))
                    })
                }}
                params={[
                    {
                        name: "name",
                        title: "Folder name",
                        description: "Letters, numbers, and _ . - ( ) only. No spaces.",
                        data_type: "str",
                        param_type: "text",
                        validate: {required: true}
                    }
                ]}
            />
        )
    }

    validateFileName(fileName: string): string | null {
        if (!fileName || fileName.trim() === "") {
            return "File name cannot be empty"
        }
        const normalizedName = fileName.normalize("NFKD")
        if (normalizedName.includes("/") || normalizedName.includes("\\")) {
            return "File name cannot contain path separators (/ or \\)"
        }
        if (/[^A-Za-z0-9_.\-()]/.test(normalizedName)) {
            return "File name can only contain letters, numbers, underscore (_), period (.), hyphen (-), and parentheses ()"
        }
        // eslint-disable-next-line no-control-regex
        const asciiOnly = normalizedName.replace(/[^\x00-\x7F]/g, "")
        if (!asciiOnly.trim()) {
            return "File name must contain valid ASCII characters"
        }
        if (/^[._]+$/.test(normalizedName.trim())) {
            return "File name cannot be only dots and underscores"
        }
        if (fileName.length > 255) {
            return "File name cannot be longer than 255 characters"
        }
        return null
    }

    buildRenameFileModal() {
        const filesToRename = this.state.filesToRename
        const renameValues = this.state.renameFormValues
        const validationErrors = this.state.renameValidationErrors
        const filePermissions = this.state.filePermissions

        const handleBulkRename = async () => {
            let successCount = 0
            let errorCount = 0
            const errors: string[] = []

            for (const item of filesToRename) {
                const filePath = this.getFilePath(item)
                const permissionInfo = filePermissions.get(filePath)
                if (permissionInfo?.is_protected || !permissionInfo?.has_permission) {
                    continue
                }
                const validationError = validationErrors[item.id]
                if (validationError) {
                    errors.push(`${item.name}: ${validationError}`)
                    errorCount += 1
                }
            }

            if (errors.length > 0) {
                this.showToast("rename-validation-error", errors.join(", "))
                return
            }

            let skippedCount = 0
            for (const item of filesToRename) {
                try {
                    const filePath = this.getFilePath(item)
                    const permissionInfo = filePermissions.get(filePath)
                    if (permissionInfo?.is_protected || !permissionInfo?.has_permission) {
                        skippedCount += 1
                        continue
                    }
                    const newName = renameValues[item.id]?.trim()
                    if (newName && newName !== item.name) {
                        await this.fileBrowserClient().renameFile({file: filePath, new_name: newName})
                        successCount += 1
                    }
                } catch (error: unknown) {
                    errorCount += 1
                    const err = asApiError(error)
                    this.showToast(`rename-error-${item.id}`, `Failed to rename ${item.name}: ${err.message ?? "unknown error"}`)
                }
            }

            if (successCount > 0 || skippedCount > 0) {
                const parts: string[] = []
                if (successCount > 0) {
                    parts.push(`Renamed ${successCount.toLocaleString()} ${successCount === 1 ? "item" : "items"}`)
                }
                if (skippedCount > 0) {
                    parts.push(`Skipped ${skippedCount.toLocaleString()} protected or inaccessible ${skippedCount === 1 ? "item" : "items"}`)
                }
                this.showToast("rename-success", parts.join(". "), "info")
                this.listFiles(this.getCwd()).finally()
            }

            if (errorCount === 0) {
                this.closeRenameModal()
            }
        }

        const updateRenameValue = (fileId: string, value: string) => {
            const validationError = this.validateFileName(value)
            this.setState({
                renameFormValues: {...this.state.renameFormValues, [fileId]: value},
                renameValidationErrors: {...this.state.renameValidationErrors, [fileId]: validationError ?? ""}
            })
        }

        const changedItemsCount = filesToRename.filter((item) => {
            const newName = renameValues[item.id]?.trim()
            const permissionInfo = filePermissions.get(this.getFilePath(item))
            const isProtected = permissionInfo?.is_protected || !permissionInfo?.has_permission
            const hasValidationError = Boolean(validationErrors[item.id])
            return !isProtected && !hasValidationError && Boolean(newName) && newName !== item.name
        }).length

        const hasValidationErrors = filesToRename.some((item) => {
            const permissionInfo = filePermissions.get(this.getFilePath(item))
            const isProtected = permissionInfo?.is_protected || !permissionInfo?.has_permission
            return !isProtected && Boolean(validationErrors[item.id])
        })

        return (
            <Modal
                visible={this.state.showRenameModal}
                onDismiss={this.closeRenameModal}
                size="large"
                header={filesToRename.length === 1 ? `Rename ${filesToRename[0].name}` : `Rename ${filesToRename.length} items`}
                footer={
                    <Box float="right">
                        <SpaceBetween size="xs" direction="horizontal">
                            <Button variant="normal" onClick={this.closeRenameModal}>Cancel</Button>
                            <Button
                                variant="primary"
                                onClick={() => { void handleBulkRename() }}
                                disabled={hasValidationErrors || changedItemsCount === 0}
                            >
                                {hasValidationErrors
                                    ? "Fix invalid names"
                                    : changedItemsCount === 0
                                        ? "Rename"
                                        : `Rename ${changedItemsCount} item${changedItemsCount === 1 ? "" : "s"}`}
                            </Button>
                        </SpaceBetween>
                    </Box>
                }
            >
                <SpaceBetween size="m">
                    {filesToRename.map((item) => {
                        const permissionInfo = filePermissions.get(this.getFilePath(item))
                        const isProtected = Boolean(permissionInfo?.is_protected)
                        const hasPermission = Boolean(permissionInfo?.has_permission)
                        const isDisabled = isProtected || !hasPermission
                        const validationError = validationErrors[item.id]
                        const hasError = !isDisabled && Boolean(validationError)
                        return (
                            <div key={item.id} className="idea-rename__row">
                                <div className="idea-rename__current">
                                    <Icon name={entryIcon(item)}/>
                                    <span className="idea-rename__name">{item.name}</span>
                                    {isProtected && <StatusIndicator type="warning">Protected, cannot be renamed</StatusIndicator>}
                                    {!isProtected && !hasPermission && <StatusIndicator type="error">Permission denied</StatusIndicator>}
                                </div>
                                <FormField label={filesToRename.length === 1 ? "New name" : undefined} errorText={hasError ? validationError : undefined}>
                                    <Input
                                        value={renameValues[item.id] ?? item.name}
                                        onChange={(e) => updateRenameValue(item.id, e.detail.value)}
                                        ariaLabel={`New name for ${item.name}`}
                                        placeholder={isDisabled ? "Cannot rename" : "New name"}
                                        disabled={isDisabled}
                                        invalid={hasError}
                                    />
                                </FormField>
                            </div>
                        )
                    })}
                </SpaceBetween>
            </Modal>
        )
    }

    closeRenameModal = () => {
        this.setState({
            filesToRename: [],
            showRenameModal: false,
            renameFormValues: {},
            renameValidationErrors: {},
            filePermissions: new Map<string, FilePermissionInfo>()
        })
    }

    checkRenamePermissions(selectedFiles: FileBrowserEntry[]) {
        const filePaths = selectedFiles.map((file) => this.getFilePath(file))
        this.fileBrowserClient().checkFilesPermissions({
            files: filePaths,
            operation: "rename"
        }).then((result) => {
            if (!result.results) {
                this.showToast("rename-check-error", "Failed to check permissions: No results returned")
                return
            }
            const permissionMap = new Map<string, FilePermissionInfo>()
            result.results.forEach((entry) => {
                if (entry.file) {
                    permissionMap.set(entry.file, entry)
                }
            })
            const initialValues: Record<string, string> = {}
            selectedFiles.forEach((file) => {
                initialValues[file.id] = file.name
            })
            this.setState({
                filesToRename: selectedFiles,
                showRenameModal: true,
                renameFormValues: initialValues,
                renameValidationErrors: {},
                filePermissions: permissionMap
            })
        }).catch((error: unknown) => {
            const err = asApiError(error)
            this.showToast("rename-check-error", `Failed to check permissions: ${err.message ?? "unknown error"}`)
        })
    }

    onDownloadPrivateKey = (keyFormat: "pem" | "ppk") => {
        if (keyFormat === "pem") {
            this.setState({downloadPemLoading: true})
        } else {
            this.setState({downloadPpkLoading: true})
        }
        AppContext.get().auth().downloadPrivateKey(keyFormat).catch((error: unknown) => {
            this.showToast("key-download-error", describeKeyFailure(asApiError(error)))
        }).finally(() => {
            if (keyFormat === "pem") {
                this.setState({downloadPemLoading: false})
            } else {
                this.setState({downloadPpkLoading: false})
            }
        })
    }

    isSchedulerDeployed(): boolean {
        return AppContext.get().getClusterSettingsService().isSchedulerDeployed()
    }

    copyPath(file: FileBrowserEntry) {
        const path = this.getFilePath(file)
        Utils.copyToClipBoard(path).then((status) => {
            if (status) {
                this.showToast(path, `${file.name} path copied to clipboard`, "info")
            }
        })
    }

    tailFile(file: FileBrowserEntry) {
        Utils.openNewTab(`/#/home/file-browser/tail?file=${encodePath(this.getFilePath(file))}&cwd=${encodePath(this.getCwd())}`)
    }

    buildCannotOpenModal() {
        const cannotOpen = this.state.cannotOpen
        if (cannotOpen == null) {
            return null
        }
        const file = cannotOpen.file
        const close = () => this.setState({cannotOpen: null})
        return (
            <Modal
                visible={true}
                onDismiss={close}
                header="This file can't be opened here"
                footer={
                    <Box float="right">
                        <SpaceBetween size="xs" direction="horizontal">
                            <Button onClick={close}>Close</Button>
                            {cannotOpen.reason === "large" && (
                                <Button onClick={() => {
                                    close()
                                    this.tailFile(file)
                                }}>
                                    Watch end of file
                                </Button>
                            )}
                            <Button variant="primary" onClick={() => {
                                close()
                                this.downloadFiles([file])
                            }}>
                                Download
                            </Button>
                        </SpaceBetween>
                    </Box>
                }
            >
                {cannotOpen.reason === "large"
                    ? `${file.name} is ${formatFileSize(file.size)}. Files up to 5 MB can be opened here.`
                    : `${file.name} isn't a text file, so it can't be shown here.`}
            </Modal>
        )
    }

    /** Right-clicking outside the selection moves the selection to that entry. */
    selectForContextMenu(entry: FileBrowserEntry, tab: "files" | "favorites") {
        const selected = tab === "files" ? this.state.selectedFiles : this.state.selectedFavorites
        if (selected.some((item) => entryKey(item) === entryKey(entry))) {
            return
        }
        if (tab === "files") {
            this.setState({selectedFiles: [entry]})
        } else {
            this.setState({selectedFavorites: [entry]})
        }
    }

    filesActions(): FileBrowserAction[] {
        const selected = this.state.selectedFiles
        const any = selected.length > 0
        const one = selected.length === 1
        const oneFile = one && !selected[0].isDir
        const actions: FileBrowserAction[] = [
            {id: "open", text: "Open", enabled: one, run: () => this.onOpenSelection(selected[0])},
            {id: "move", text: "Move", enabled: any, run: () => this.openMoveCopy("move", selected)},
            {id: "copy-items", text: "Copy", enabled: any, run: () => this.openMoveCopy("copy", selected)},
            {id: "download", text: "Download", enabled: any, run: () => this.downloadFiles(selected)},
            {id: "copy", text: "Copy path", enabled: one, run: () => this.copyPath(selected[0])},
            {id: "rename", text: "Rename", enabled: any, run: () => this.checkRenamePermissions(selected)},
            {id: "favorite", text: "Add to favorites", enabled: any, run: () => selected.forEach((file) => this.addFavorite(file))}
        ]
        if (this.isSchedulerDeployed()) {
            actions.push({
                id: "submit-job",
                text: "Submit job",
                enabled: oneFile,
                run: () => this.props.navigate(`/soca/jobs/submit-job?input_file=${encodePath(this.getFilePath(selected[0]))}`)
            })
        }
        actions.push(
            {id: "tail", text: "Watch end of file", enabled: oneFile, run: () => this.tailFile(selected[0])},
            {id: "workbench", text: "Open in script editor", enabled: oneFile, run: () => this.openFileInScriptWorkbench(selected[0])},
            {id: "trash", text: "Move to trash", enabled: any, run: () => this.trashSelection(selected)}
        )
        return actions
    }

    favoritesActions(): FileBrowserAction[] {
        const selected = this.state.selectedFavorites
        const any = selected.length > 0
        const actions: FileBrowserAction[] = [
            {id: "open", text: "Open", enabled: selected.length === 1, run: () => this.onOpenFavorite(selected[0])},
            {
                id: "remove-favorite",
                text: "Remove from favorites",
                enabled: any,
                run: () => selected.forEach((file) => this.removeFavorite(file))
            }
        ]
        if (this.isSchedulerDeployed()) {
            actions.push({
                id: "submit-job",
                text: "Submit job",
                enabled: selected.length === 1 && !selected[0].isDir,
                run: () => this.props.navigate(`/soca/jobs/submit-job?input_file=${encodePath(selected[0].path ?? "")}`)
            })
        }
        return actions
    }

    buildMenuItems(actions: FileBrowserAction[], extra: FileBrowserMenuItem[] = []): FileBrowserMenuItem[] {
        const items: FileBrowserMenuItem[] = actions
            .filter((action) => action.enabled)
            .map((action) => ({id: action.id, text: action.text, onClick: action.run}))
        return items.concat(extra)
    }

    buildDropdown(actions: FileBrowserAction[], extra: ButtonDropdownProps.ItemOrGroup[] = [], onExtraClick?: (id: string) => void) {
        const items: ButtonDropdownProps.ItemOrGroup[] = actions.map((action) => ({
            id: action.id,
            text: action.text,
            disabled: !action.enabled
        }))
        return (
            <ButtonDropdown
                items={items.concat(extra)}
                onItemClick={(event) => {
                    const action = actions.find((candidate) => candidate.id === event.detail.id)
                    if (action != null) {
                        action.run()
                    } else {
                        onExtraClick?.(event.detail.id)
                    }
                }}
            >
                Actions
            </ButtonDropdown>
        )
    }

    buildPathNav() {
        return (
            <FileBrowserPath
                path={this.getCwd()}
                home={this.state.homeDir}
                onNavigate={(path) => this.listFiles(path).finally()}
                onSubmitPath={(path) => this.navigateToTypedPath(path)}
            />
        )
    }

    buildFilesHeaderActions(actions: FileBrowserAction[]) {
        const toggleHidden = () => this.setState({showHiddenFiles: !this.state.showHiddenFiles})
        if (this.state.selectedFiles.length > 0) {
            return (
                <SelectionBar
                    count={this.state.selectedFiles.length}
                    actions={actions}
                    menu={this.buildDropdown(actions, this.viewOptions(), toggleHidden)}
                    onClear={() => this.setState({selectedFiles: []})}
                />
            )
        }
        return (
            <FilesToolbar
                actions={actions}
                viewOptions={this.viewOptions()}
                onToggleHidden={toggleHidden}
                onRefresh={() => {
                    void this.listFiles(this.getCwd())
                    void this.loadHomeUsage(false)
                }}
                onCreateFolder={() => this.createFolderForm.current?.showModal()}
                onUpload={() => this.showUploadModal()}
                menu={this.buildDropdown(actions, this.viewOptions(), toggleHidden)}
            />
        )
    }

    viewOptions(): ButtonDropdownProps.ItemOrGroup[] {
        return [{
            text: "View",
            items: [{id: "toggle-hidden", itemType: "checkbox", checked: this.state.showHiddenFiles, text: "Show hidden files"}]
        }]
    }

    onTilesChange = (tiles: FilesystemTile[]) => {
        if (tiles.length !== this.state.tiles.length || tiles.some((t, i) => t.path !== this.state.tiles[i]?.path)) {
            this.setState({tiles})
        }
    }

    render() {
        const filesActions = this.filesActions()
        const favoritesActions = this.favoritesActions()
        const previewEntry = this.state.selectedFiles.length === 1 && !this.state.selectedFiles[0].isDir
            ? this.state.selectedFiles[0]
            : undefined
        const quotaPeak = highestQuotaPercent(this.state.homeUsage)
        const nearFull = quotaPeak != null && quotaPeak.percent >= 90
        const trashSummary = summarizeTrashSize(this.state.trashEntries)
        const trashTabLabel = this.state.trashEntries.length > 0
            ? `Trash (${this.state.trashEntries.length.toLocaleString()})`
            : "Trash"
        const isAdmin = AppContext.get().auth().isAdmin()

        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                header={<Header variant="h1">Files</Header>}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[
                    {text: "IDEA", href: "#/"},
                    {text: "Files", href: ""}
                ]}
                contentType="default"
                disableContentHeaderOverlap={true}
                content={
                    <div className="idea-files-page">
                        {this.state.permanentDeleteItems != null && (
                            <PermanentDeleteDialog
                                visible={true}
                                items={this.state.permanentDeleteItems}
                                onClose={() => this.setState({permanentDeleteItems: null})}
                                onStarted={this.onPermanentDeleteStarted}
                            />
                        )}
                        {this.state.moveCopyModal != null && (
                            <MoveCopyDialog
                                visible={true}
                                mode={this.state.moveCopyModal.mode}
                                sources={this.state.moveCopyModal.sources}
                                initialCwd={this.getCwd()}
                                homeDir={this.state.homeDir}
                                tiles={this.state.tiles}
                                favorites={this.state.favorites}
                                recentDestinations={this.state.recentDestinations}
                                onClose={() => this.setState({moveCopyModal: null})}
                                onStarted={this.onMoveCopyStarted}
                            />
                        )}
                        <EmptyTrashModal
                            visible={this.state.emptyTrashTarget != null}
                            entries={this.state.emptyTrashTarget?.entries ?? []}
                            subset={this.state.emptyTrashTarget?.subset ?? false}
                            busy={this.state.emptyTrashBusy}
                            error={this.state.emptyTrashError}
                            onCancel={() => {
                                this.emptyTrashRequest = null
                                this.setState({emptyTrashTarget: null, emptyTrashError: null})
                            }}
                            onConfirm={() => { void this.confirmEmptyTrash() }}
                        />
                        {this.buildCreateFolderForm()}
                        {this.buildRenameFileModal()}
                        {this.buildFileEditor()}
                        {this.buildCannotOpenModal()}
                        <UploadDialog
                            visible={this.state.uploadOpen}
                            cwd={this.getCwd()}
                            endpoint={this.uploadEndpoint}
                            onClose={() => this.setState({uploadOpen: false})}
                            onUploaded={() => { void this.listFiles(this.getCwd()) }}
                        />
                        <FilesystemTiles
                            homeDir={this.state.homeDir}
                            cwd={this.getCwd()}
                            quotas={this.state.homeUsage?.quotas}
                            onTilesChange={this.onTilesChange}
                            onOpen={(path) => {
                                void this.listFiles(path).then((listed) => {
                                    if (listed) {
                                        this.switchTab("files")
                                    }
                                })
                            }}
                        />
                        {nearFull && this.state.activeTabId === "files" && (
                            <div className="idea-quota-banner">
                                <Alert
                                    type={quotaPeak.percent >= 100 ? "error" : "warning"}
                                    header={quotaPeak.percent >= 100 ? "Storage quota is full" : `${Math.floor(quotaPeak.percent)}% of storage quota used`}
                                    action={
                                        <SpaceBetween direction="horizontal" size="xs">
                                            <Button onClick={() => this.switchTab("free-space")}>Free up space</Button>
                                            {trashSummary.count > 0 && (
                                                <Button onClick={this.openEmptyTrashAll}>Empty now</Button>
                                            )}
                                        </SpaceBetween>
                                    }
                                >
                                    {trashSummary.count > 0
                                        ? `Trash holds ${trashSummary.text}. Space comes back when the trash is emptied.`
                                        : "See your biggest folders and unchanged folders in Free up space."}
                                </Alert>
                            </div>
                        )}
                        {this.state.listError && this.state.activeTabId === "files" && (
                            <Alert type="error" dismissible={true} onDismiss={() => this.setState({listError: null})}>
                                {this.state.listError}
                            </Alert>
                        )}
                        {this.state.truncated && this.state.activeTabId === "files" && (
                            <Alert type="info" header="This folder has more items than are shown">
                                {"Showing the first 10,000 items. "}
                                {AppContext.get().getClusterSettingsService().isBastionHostDeployed()
                                    ? <>To see the rest, open the folder over <Link href="#/home/ssh-access">SSH access</Link>.</>
                                    : <>To see the rest, open the folder from a desktop or a terminal.</>}
                            </Alert>
                        )}
                        <Tabs
                            onChange={(event) => {
                                const next = event.detail.activeTabId
                                if (VALID_TABS.has(next)) {
                                    this.switchTab(next as FilesTabId)
                                }
                            }}
                            activeTabId={this.state.activeTabId}
                            tabs={[
                                {
                                    id: "files",
                                    label: "My files",
                                    content: (
                                        <div className={`idea-files__split${previewEntry ? " idea-files__split--preview" : ""}`}>
                                            <FileBrowserTable
                                                title="My files"
                                                entries={this.state.files}
                                                selectedEntries={this.state.selectedFiles}
                                                onSelectionChange={(entries) => this.setState({selectedFiles: entries})}
                                                onOpen={(entry) => this.onOpenSelection(entry)}
                                                onContextMenu={(entry) => this.selectForContextMenu(entry, "files")}
                                                menuItems={this.buildMenuItems(filesActions, [
                                                    {
                                                        id: "toggle-hidden",
                                                        text: "Show hidden files",
                                                        onClick: () => this.setState({showHiddenFiles: !this.state.showHiddenFiles})
                                                    }
                                                ])}
                                                actions={this.buildFilesHeaderActions(filesActions)}
                                                path={this.buildPathNav()}
                                                loading={this.state.listing}
                                                emptyText={this.state.listError && !this.state.listingLoaded ? "This folder could not be opened." : undefined}
                                                emptyAction={this.state.listError && !this.state.listingLoaded ? undefined : (
                                                    <>
                                                        <Button iconName="upload" onClick={() => this.showUploadModal()}>Upload files</Button>
                                                        <Button iconName="folder" onClick={() => this.createFolderForm.current?.showModal()}>Create folder</Button>
                                                    </>
                                                )}
                                                filterScope={this.getCwd()}
                                                onShowHiddenFiles={() => this.setState({showHiddenFiles: true})}
                                                showHiddenFiles={this.state.showHiddenFiles}
                                            />
                                            {previewEntry && (
                                                <FilePreview
                                                    key={this.getFilePath(previewEntry)}
                                                    entry={previewEntry}
                                                    path={this.getFilePath(previewEntry)}
                                                    onEdit={() => this.openFile(previewEntry)}
                                                    onTail={() => this.tailFile(previewEntry)}
                                                    onDownload={() => this.downloadFiles([previewEntry])}
                                                    onSubmitJob={this.isSchedulerDeployed() && isJobScript(previewEntry.name)
                                                        ? () => this.props.navigate(`/soca/jobs/submit-job?input_file=${encodePath(this.getFilePath(previewEntry))}`)
                                                        : undefined}
                                                />
                                            )}
                                        </div>
                                    )
                                },
                                {
                                    id: "free-space",
                                    label: "Free up space",
                                    content: (
                                        <FreeSpaceView
                                            usage={this.state.homeUsage}
                                            usageLoading={this.state.homeUsageLoading}
                                            usageError={this.state.homeUsageError}
                                            trashEntries={this.state.trashEntries}
                                            trashLoading={this.state.trashLoading}
                                            tiles={this.state.tiles}
                                            onRefresh={() => {
                                                void this.loadHomeUsage(true)
                                                void this.loadTrash()
                                            }}
                                            onOpenFolder={(path) => {
                                                void this.listFiles(path).then((listed) => {
                                                    if (listed) {
                                                        this.switchTab("files")
                                                    }
                                                })
                                            }}
                                            onTrashPaths={this.trashFromFreeSpace}
                                            onEmptyTrash={this.openEmptyTrashAll}
                                        />
                                    )
                                },
                                {
                                    id: "trash",
                                    label: trashTabLabel,
                                    content: (
                                        <TrashView
                                            entries={this.state.trashEntries}
                                            retentionDays={this.state.trashRetentionDays}
                                            loading={this.state.trashLoading}
                                            error={this.state.trashError}
                                            onRefresh={() => { void this.loadTrash() }}
                                            onRestore={this.restoreTrashIds}
                                            onEmptyAll={this.openEmptyTrashAll}
                                            onDeleteSelected={(entries) => {
                                                this.emptyTrashRequest = null
                                                this.setState({
                                                    emptyTrashTarget: {entries, subset: true},
                                                    emptyTrashError: null
                                                })
                                            }}
                                        />
                                    )
                                },
                                {
                                    id: "favorites",
                                    label: "Favorites",
                                    content: (
                                        <FileBrowserTable
                                            title="Favorites"
                                            emptyLabel="Star a folder in My files to pin it here."
                                            filterLabel="Filter favorites by name"
                                            entries={this.state.favorites}
                                            selectedEntries={this.state.selectedFavorites}
                                            onSelectionChange={(entries) => this.setState({selectedFavorites: entries})}
                                            onOpen={(entry) => this.onOpenFavorite(entry)}
                                            onContextMenu={(entry) => this.selectForContextMenu(entry, "favorites")}
                                            menuItems={this.buildMenuItems(favoritesActions)}
                                            actions={this.buildDropdown(favoritesActions)}
                                        />
                                    )
                                },
                                {
                                    id: "file-transfer",
                                    label: "File transfer",
                                    disabled: !this.state.sshAccess,
                                    content: (
                                        <SpaceBetween size="s">
                                            <Container
                                                header={
                                                    <Header variant="h3" description="Use one of these to move large files to your cluster.">
                                                        File transfer method
                                                    </Header>
                                                }
                                            >
                                                <SpaceBetween size="s">
                                                    <Tiles
                                                        value={this.state.fileTransferMethod}
                                                        columns={2}
                                                        items={[
                                                            {
                                                                label: "FileZilla",
                                                                description: "Available for Windows, macOS and Linux",
                                                                value: "file-zilla"
                                                            },
                                                            {
                                                                label: "WinSCP",
                                                                description: "Available for Windows only",
                                                                value: "winscp"
                                                            }
                                                        ]}
                                                        onChange={(event) => {
                                                            const next = event.detail.value === "winscp" ? "winscp" : "file-zilla"
                                                            this.setState({fileTransferMethod: next})
                                                        }}
                                                    />
                                                    {isAdmin && (
                                                        <Box color="text-body-secondary" fontSize="body-s">
                                                            {"Administrators setting up managed SFTP transfer: "}
                                                            <Link external href={`${docsUrl("file-browser")}#administrator-file-transfer`}>
                                                                see the administrator file transfer guide
                                                            </Link>
                                                            {"."}
                                                        </Box>
                                                    )}
                                                </SpaceBetween>
                                            </Container>
                                            <FileTransferGuide
                                                app={this.state.fileTransferMethod === "winscp" ? "winscp" : "filezilla"}
                                                host={this.state.sshHostIp}
                                                username={AppContext.get().auth().getUsername()}
                                                onDownloadKey={(format) => this.onDownloadPrivateKey(format)}
                                                pemLoading={this.state.downloadPemLoading}
                                                ppkLoading={this.state.downloadPpkLoading}
                                            />
                                        </SpaceBetween>
                                    )
                                }
                            ]}
                        />
                    </div>
                }
            />
        )
    }
}

export default withRouter(IdeaFileBrowser)
