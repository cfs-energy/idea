import {useEffect, useRef, useState} from "react";
import {Alert, Box, Button, Icon, Modal, ProgressBar, SpaceBetween, toast} from "../../ui";
import {AppContext} from "../../common";
import {formatFileSize} from "./file-browser-table";

/** One file to send, under the name the server should save it as. */
export interface UploadItem {
    file: File
    name: string
}

/**
 * The name a file is sent under. A file chosen inside a folder (picked or dropped) goes as its path from that folder
 * down, e.g. photos/2024/a.jpg, so the server recreates the tree under the destination; a plain file keeps its name.
 */
export function uploadName(name: string, relativePath?: unknown): string {
    if (typeof relativePath !== 'string') return name
    const path = relativePath.replace(/^\/+/, '')
    return path.includes('/') ? path : name
}

/** Anything about a finished upload that differs from what the person chose. */
export function describeUploadOutcome(payload?: {
    files_renamed?: {original_name: string, final_name: string}[]
    files_skipped?: string[]
}): string | null {
    const renamed = payload?.files_renamed ?? []
    const skipped = payload?.files_skipped ?? []
    const parts: string[] = []
    if (renamed.length > 0) {
        const shown = renamed.slice(0, 3).map((file) => `${file.original_name} as ${file.final_name}`).join(', ')
        const more = renamed.length - 3
        parts.push(`Saved ${shown}${more > 0 ? `, and ${more} more under new names` : ''}.`)
    }
    if (skipped.length > 0) {
        const shown = skipped.slice(0, 10).join(', ')
        // the server skips a name with no usable characters, and a folder path it will not create
        parts.push(`Not saved: ${shown}${skipped.length > 10 ? `, and ${skipped.length - 10} more` : ''}. The name or folder path could not be used: rename it and upload it again.`)
    }
    return parts.length > 0 ? parts.join(' ') : null
}

/** Why an upload failed, from the server's answer, without error codes. */
export function describeUploadFailure(responseText?: string): string {
    let answer: {error_code?: string, message?: string} = {}
    try {
        answer = JSON.parse(responseText ?? '{}')
    } catch {
        // an answer from something in front of the server, not worth showing
    }
    if (answer.error_code === 'UNAUTHORIZED_ACCESS') {
        return "You don't have permission to add files to this folder."
    }
    return answer.message ?? 'The upload failed. Try again.'
}

/** The request body: every file in ONE multipart PUT, field files[], each part named by uploadName. */
export function uploadBody(items: UploadItem[]): FormData {
    const body = new FormData()
    items.forEach(item => body.append('files[]', item.file, item.name))
    return body
}

export interface UploadResult {
    ok: boolean
    message: string | null
}

/**
 * Sends the files. One request, not resumable or chunked, as before: the server streams the parts to disk.
 * shortcut: a dropped connection loses the whole request; add chunked/resumable upload when people upload files
 * large enough for that to matter.
 */
export function sendUpload(endpoint: string, accessToken: string, items: UploadItem[], onProgress: (sent: number, total: number) => void) {
    const xhr = new XMLHttpRequest()
    const done = new Promise<UploadResult>(resolve => {
        xhr.upload.onprogress = event => onProgress(event.loaded, event.total)
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                let payload
                try {
                    payload = JSON.parse(xhr.responseText)?.payload
                } catch {
                    payload = undefined
                }
                resolve({ok: true, message: describeUploadOutcome(payload)})
            } else {
                resolve({ok: false, message: describeUploadFailure(xhr.responseText)})
            }
        }
        xhr.onerror = () => resolve({ok: false, message: 'The upload failed. Check your connection and try again.'})
        xhr.onabort = () => resolve({ok: false, message: 'Upload cancelled. Nothing after the last finished file was saved.'})
    })
    xhr.open('PUT', endpoint)
    xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`)
    xhr.send(uploadBody(items))
    return {done, abort: () => xhr.abort()}
}

/** Every file under a dropped entry, named by its path from the drop. */
async function entryItems(entry: any): Promise<UploadItem[]> {
    if (entry == null) return []
    if (entry.isFile) {
        const file: File = await new Promise((resolve, reject) => entry.file(resolve, reject))
        return [{file, name: uploadName(file.name, entry.fullPath)}]
    }
    const reader = entry.createReader()
    const children: any[] = []
    // readEntries hands back a directory in batches until it returns an empty one
    for (;;) {
        const batch: any[] = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
        if (batch.length === 0) break
        children.push(...batch)
    }
    return (await Promise.all(children.map(entryItems))).flat()
}

async function droppedItems(transfer: DataTransfer): Promise<UploadItem[]> {
    const entries = Array.from(transfer.items ?? []).map(item => (item as any).webkitGetAsEntry?.()).filter(Boolean)
    if (entries.length > 0) return (await Promise.all(entries.map(entryItems))).flat()
    return Array.from(transfer.files).map(file => ({file, name: file.name}))
}

const uploadKey = ({file, name}: UploadItem) => `${name}\u0000${file.size}\u0000${file.lastModified}`

/** Adds files to the list, skipping one already in it (same name, size and modified time) or repeated in the batch. */
export function addUploadItems(current: UploadItem[], more: UploadItem[]): UploadItem[] {
    const seen = new Set(current.map(uploadKey))
    return [...current, ...more.filter(item => !seen.has(uploadKey(item)) && seen.add(uploadKey(item)))]
}

const pickedItems = (files: FileList | null): UploadItem[] =>
    Array.from(files ?? []).map(file => ({file, name: uploadName(file.name, (file as any).webkitRelativePath || undefined)}))

export interface UploadDialogProps {
    visible: boolean
    /** the folder the files go to */
    cwd: string
    endpoint: (cwd: string) => string
    onClose: () => void
    /** after every finished upload, so the listing shows what arrived */
    onUploaded: () => void
}

/** Pick or drop files and folders, then send them to the folder on show. */
export default function UploadDialog({visible, cwd, endpoint, onClose, onUploaded}: UploadDialogProps) {
    const [items, setItems] = useState<UploadItem[]>([])
    const [dragging, setDragging] = useState(false)
    const [progress, setProgress] = useState<{sent: number, total: number} | null>(null)
    const [result, setResult] = useState<UploadResult | null>(null)
    const abort = useRef<(() => void) | null>(null)
    const filesInput = useRef<HTMLInputElement>(null)
    const folderInput = useRef<HTMLInputElement>(null)
    const shown = useRef(visible)
    shown.current = visible

    // Browser Back closes the dialog instead of leaving the page, as the old uploader did.
    useEffect(() => {
        if (!visible) return
        window.history.pushState({...window.history.state, ideaUpload: true}, '')
        const onPop = () => onClose()
        window.addEventListener('popstate', onPop)
        return () => {
            window.removeEventListener('popstate', onPop)
            if (window.history.state?.ideaUpload) window.history.back()
        }
    }, [visible]) // eslint-disable-line react-hooks/exhaustive-deps

    // webkitdirectory is not a React prop
    useEffect(() => {
        folderInput.current?.setAttribute('webkitdirectory', '')
    }, [visible])

    const add = (more: UploadItem[]) => {
        setResult(null)
        setItems(current => addUploadItems(current, more))
    }

    const start = async () => {
        const sending = items
        setResult(null)
        setProgress({sent: 0, total: sending.reduce((sum, item) => sum + item.file.size, 0)})
        // read at send time, not when the dialog opened: a dialog left open outlives a token
        let token: string
        try {
            token = await AppContext.get().auth().getAccessToken()
        } catch (error) {
            console.error(error)
            setProgress(null)
            setResult({ok: false, message: 'The upload did not start because your sign-in could not be renewed. Sign in again, then retry.'})
            return
        }
        const upload = sendUpload(endpoint(cwd), token, sending, (sent, total) => setProgress({sent, total}))
        abort.current = upload.abort
        const outcome = await upload.done
        abort.current = null
        setProgress(null)
        setResult(outcome)
        if (outcome.ok) setItems([])
        // a failed bundle may still have saved the parts before it broke
        onUploaded()
        // the dialog was closed while the upload ran; say how it went where the person is
        if (!shown.current && outcome.message) {
            (outcome.ok ? toast.warn : toast.error)(outcome.message, {autoClose: 15000, toastId: 'upload-outcome'})
        } else if (!shown.current && outcome.ok) {
            toast.success(`Uploaded ${sending.length === 1 ? sending[0].name : `${sending.length} files`}.`, {toastId: 'upload-outcome'})
        }
    }

    const busy = progress != null
    const total = items.reduce((sum, item) => sum + item.file.size, 0)
    const percent = progress && progress.total > 0 ? Math.round(progress.sent / progress.total * 100) : 0

    const strip = busy && !visible && <div className="idea-upload-strip" role="status">
        <ProgressBar value={percent} label={`Uploading ${items.length === 1 ? items[0].name : `${items.length} files`}`}
                     additionalInfo={`${formatFileSize(progress!.sent)} of ${formatFileSize(progress!.total)}`}/>
        <Button onClick={() => abort.current?.()}>Cancel upload</Button>
    </div>

    return <>
        {strip}
        <Modal
            visible={visible}
            size="medium"
            header="Upload files"
            // a stray click beside the dialog must not drop a list of chosen files
            onDismiss={event => event.detail.reason !== 'overlay' && onClose()}
            footer={<Box float="right">
                <SpaceBetween size="xs" direction="horizontal">
                    {busy
                        ? <Button onClick={() => abort.current?.()}>Cancel upload</Button>
                        : <Button onClick={onClose}>Close</Button>}
                    <Button variant="primary" disabled={items.length === 0 || busy} onClick={() => void start()}>
                        {items.length > 1 ? `Upload ${items.length} files` : 'Upload'}
                    </Button>
                </SpaceBetween>
            </Box>}
        >
            <SpaceBetween size="m">
                <div className={`idea-drop${dragging ? ' idea-drop--over' : ''}`}
                     onDragOver={event => {
                         event.preventDefault()
                         setDragging(true)
                     }}
                     onDragLeave={() => setDragging(false)}
                     onDrop={event => {
                         event.preventDefault()
                         setDragging(false)
                         if (!busy) void droppedItems(event.dataTransfer).then(add)
                     }}>
                    <Icon name="upload"/>
                    <span>Drop files or folders here, or</span>
                    <SpaceBetween size="xs" direction="horizontal">
                        <Button disabled={busy} onClick={() => filesInput.current?.click()}>Choose files</Button>
                        <Button disabled={busy} onClick={() => folderInput.current?.click()}>Choose a folder</Button>
                    </SpaceBetween>
                    <input ref={filesInput} type="file" multiple hidden aria-label="Choose files"
                           onChange={event => {
                               add(pickedItems(event.target.files))
                               event.target.value = ''
                           }}/>
                    <input ref={folderInput} type="file" multiple hidden aria-label="Choose a folder"
                           onChange={event => {
                               add(pickedItems(event.target.files))
                               event.target.value = ''
                           }}/>
                </div>
                <Box color="text-body-secondary" fontSize="body-s">To <span className="mono">{cwd}</span></Box>
                {items.length > 0 && <ul className="idea-upload-list" aria-label="Files to upload">
                    {items.map((item, index) => <li key={`${item.name}-${index}`}>
                        <span className="mono idea-upload-list__name">{item.name}</span>
                        <span className="mono idea-upload-list__size">{formatFileSize(item.file.size)}</span>
                        <Button variant="icon" iconName="close" ariaLabel={`Remove ${item.name}`} disabled={busy}
                                onClick={() => setItems(current => current.filter((_, at) => at !== index))}/>
                    </li>)}
                </ul>}
                {items.length > 1 && <Box fontSize="body-s" color="text-body-secondary">{items.length} files, {formatFileSize(total)}</Box>}
                {busy && <ProgressBar value={percent} label="Uploading"
                                      additionalInfo={`${formatFileSize(progress!.sent)} of ${formatFileSize(progress!.total)}`}/>}
                {result?.message && <Alert type={result.ok ? 'warning' : 'error'}>{result.message}</Alert>}
                {result?.ok && !result.message && <Alert type="success">Uploaded.</Alert>}
            </SpaceBetween>
        </Modal>
    </>
}
