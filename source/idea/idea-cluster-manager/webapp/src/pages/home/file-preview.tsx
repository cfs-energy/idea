import {useCallback, useEffect, useRef, useState} from "react";
import {Button, SpaceBetween, Spinner} from "../../ui";
import {AppContext} from "../../common";
import {decodeFileContent} from "../../common/utils";
import {FileBrowserEntry, formatFileSize} from "./file-browser-table";

/** Small files read automatically after a brief pause; larger files wait until the user asks. */
export const AUTO_PREVIEW_MAX_BYTES = 64 * 1024
/** Above this the preview does not fetch: a click should not pull megabytes. Open still edits up to 5 MB. */
export const PREVIEW_MAX_BYTES = 1024 * 1024
/** Clicking down a list previews only where the pointer stops. */
const PREVIEW_DELAY_MS = 250
/** After this wait, explain that the file may live on slower storage. */
export const PREVIEW_SLOW_MS = 2000

type PreviewState =
    | {state: "ask"; note?: string}
    | {state: "loading"; slow: boolean}
    | {state: "text"; text: string}
    | {state: "none"; reason: string}

export interface FilePreviewProps {
    entry: FileBrowserEntry
    path: string
    onEdit: () => void
    onTail: () => void
    onDownload: () => void
    /** Absent when no scheduler is deployed. */
    onSubmitJob?: () => void
}

interface ReadErrorShape {
    errorCode?: string
    message?: string
}

/**
 * The text preview for a single selected file.
 * Small files preview automatically; larger files wait for an explicit Preview click.
 * Slow reads explain that the file may be on slower storage and can always be cancelled.
 */
export default function FilePreview({entry, path, onEdit, onTail, onDownload, onSubmitJob}: FilePreviewProps) {
    const size = entry.size
    const tooLarge = (size ?? 0) > PREVIEW_MAX_BYTES
    const autoRead = size != null && size <= AUTO_PREVIEW_MAX_BYTES

    const [preview, setPreview] = useState<PreviewState>(() => {
        if (tooLarge) {
            return {
                state: "none",
                reason: `${formatFileSize(size)} is over the ${formatFileSize(PREVIEW_MAX_BYTES)} preview limit. Watch the end of it or download it.`
            }
        }
        return autoRead ? {state: "loading", slow: false} : {state: "ask"}
    })

    // Tracks the active request id so cancelling or switching files drops any late response.
    const requestToken = useRef(0)
    const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
    const delayTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

    const clearTimers = useCallback(() => {
        if (slowTimer.current != null) {
            clearTimeout(slowTimer.current)
            slowTimer.current = null
        }
        if (delayTimer.current != null) {
            clearTimeout(delayTimer.current)
            delayTimer.current = null
        }
    }, [])

    const startRead = useCallback((immediate: boolean) => {
        clearTimers()
        const token = requestToken.current + 1
        requestToken.current = token
        setPreview({state: "loading", slow: false})

        const invoke = () => {
            slowTimer.current = setTimeout(() => {
                if (requestToken.current === token) {
                    setPreview({state: "loading", slow: true})
                }
            }, PREVIEW_SLOW_MS)

            AppContext.get().client().fileBrowser().readFile({file: path}).then((result) => {
                if (requestToken.current !== token) {
                    return
                }
                clearTimers()
                setPreview({state: "text", text: decodeFileContent(result.content ?? "")})
            }).catch((error: unknown) => {
                if (requestToken.current !== token) {
                    return
                }
                clearTimers()
                const err: ReadErrorShape = error != null && typeof error === "object" ? (error as ReadErrorShape) : {}
                const reason = err.errorCode === "NOT_A_TEXT_FILE"
                    ? "No preview for this kind of file."
                    : err.errorCode === "UNAUTHORIZED_ACCESS"
                        ? "You do not have access to this file."
                        : `No preview: ${err.message ?? "the file could not be read"}`
                setPreview({state: "none", reason})
            })
        }

        if (immediate) {
            invoke()
        } else {
            delayTimer.current = setTimeout(invoke, PREVIEW_DELAY_MS)
        }
    }, [clearTimers, path])

    const cancelRead = useCallback(() => {
        requestToken.current += 1
        clearTimers()
        setPreview({state: "ask", note: "Preview cancelled."})
    }, [clearTimers])

    useEffect(() => {
        requestToken.current += 1
        clearTimers()
        if (tooLarge) {
            setPreview({
                state: "none",
                reason: `${formatFileSize(size)} is over the ${formatFileSize(PREVIEW_MAX_BYTES)} preview limit. Watch the end of it or download it.`
            })
            return () => {
                requestToken.current += 1
                clearTimers()
            }
        }
        if (autoRead) {
            startRead(false)
        } else {
            setPreview({state: "ask"})
        }
        return () => {
            requestToken.current += 1
            clearTimers()
        }
    }, [path, tooLarge, autoRead, size, startRead, clearTimers])

    return (
        <aside className="idea-preview" aria-label={`Preview of ${entry.name}`}>
            <div className="idea-preview__head">
                <span className="idea-preview__name mono">{entry.name}</span>
                <SpaceBetween size="xs" direction="horizontal">
                    {preview.state === "text" && <Button onClick={onEdit}>Edit</Button>}
                    {onSubmitJob && <Button onClick={onSubmitJob}>Submit as job</Button>}
                </SpaceBetween>
            </div>
            {preview.state === "ask" && (
                <div className="idea-preview__note">
                    <p>
                        {preview.note
                            ? preview.note
                            : size != null
                                ? `${formatFileSize(size)} file. Read it only when you want a preview.`
                                : "Read this file only when you want a preview."}
                    </p>
                    <SpaceBetween size="xs" direction="horizontal">
                        <Button variant="primary" onClick={() => startRead(true)}>Preview</Button>
                        <Button onClick={onTail}>Watch end of file</Button>
                        <Button onClick={onDownload}>Download</Button>
                    </SpaceBetween>
                </div>
            )}
            {preview.state === "loading" && (
                <div className="idea-preview__note" role="status" aria-live="polite">
                    <div className="idea-preview__loading-row">
                        <Spinner/>
                        <span>{preview.slow ? "Still reading. This file may be on slower storage." : "Reading"}</span>
                    </div>
                    <div>
                        <Button onClick={cancelRead}>Cancel</Button>
                    </div>
                </div>
            )}
            {preview.state === "none" && (
                <div className="idea-preview__note">
                    <p>{preview.reason}</p>
                    {tooLarge && (
                        <SpaceBetween size="xs" direction="horizontal">
                            <Button onClick={onTail}>Watch end of file</Button>
                            <Button onClick={onDownload}>Download</Button>
                        </SpaceBetween>
                    )}
                </div>
            )}
            {preview.state === "text" && (
                preview.text.length > 0
                    ? <pre className="idea-preview__text" tabIndex={0}>{preview.text}</pre>
                    : <div className="idea-preview__note">This file is empty.</div>
            )}
        </aside>
    )
}
