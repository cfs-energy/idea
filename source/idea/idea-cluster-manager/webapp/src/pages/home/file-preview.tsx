import {useEffect, useState} from "react";
import {Button, SpaceBetween, Spinner} from "../../ui";
import {AppContext} from "../../common";
import {decodeFileContent} from "../../common/utils";
import {FileBrowserEntry, formatFileSize} from "./file-browser-table";

/** Above this the preview does not fetch: a click should not pull megabytes. Open still edits up to 5 MB. */
export const PREVIEW_MAX_BYTES = 1024 * 1024
/** Clicking down a list previews only where the pointer stops. */
const PREVIEW_DELAY_MS = 250

type Preview =
    {state: 'loading'} |
    {state: 'text', text: string} |
    {state: 'none', reason: string}

export interface FilePreviewProps {
    entry: FileBrowserEntry
    path: string
    onEdit: () => void
    onTail: () => void
    onDownload: () => void
    /** absent when no scheduler is deployed */
    onSubmitJob?: () => void
}

/** The text of the one file selected, wrapped so a long line never needs a sideways scroll. */
export default function FilePreview({entry, path, onEdit, onTail, onDownload, onSubmitJob}: FilePreviewProps) {
    const tooLarge = (entry.size ?? 0) > PREVIEW_MAX_BYTES
    const [preview, setPreview] = useState<Preview>({state: 'loading'})

    useEffect(() => {
        if (tooLarge) {
            setPreview({state: 'none', reason: `${formatFileSize(entry.size)} is too large to preview. Watch the end of it or download it.`})
            return
        }
        let active = true
        setPreview({state: 'loading'})
        const timer = setTimeout(() => {
            AppContext.get().client().fileBrowser().readFile({file: path}).then(result => {
                if (active) setPreview({state: 'text', text: decodeFileContent(result.content ?? '')})
            }).catch(error => {
                if (!active) return
                const reason = error?.errorCode === 'NOT_A_TEXT_FILE' ? 'No preview for this kind of file.'
                    : error?.errorCode === 'UNAUTHORIZED_ACCESS' ? 'You do not have access to this file.'
                    : `No preview: ${error?.message ?? 'the file could not be read'}`
                setPreview({state: 'none', reason})
            })
        }, PREVIEW_DELAY_MS)
        // a later selection wins: an answer for a file no longer selected is dropped
        return () => {
            active = false
            clearTimeout(timer)
        }
    }, [path, tooLarge, entry.size])

    return <aside className="idea-preview" aria-label={`Preview of ${entry.name}`}>
        <div className="idea-preview__head">
            <span className="idea-preview__name mono">{entry.name}</span>
            <SpaceBetween size="xs" direction="horizontal">
                {preview.state === 'text' && <Button onClick={onEdit}>Edit</Button>}
                {onSubmitJob && <Button onClick={onSubmitJob}>Submit as job</Button>}
            </SpaceBetween>
        </div>
        {preview.state === 'loading' && <div className="idea-preview__note"><Spinner/> Reading</div>}
        {preview.state === 'none' && <div className="idea-preview__note">
            <p>{preview.reason}</p>
            {tooLarge && <SpaceBetween size="xs" direction="horizontal">
                <Button onClick={onTail}>Watch end of file</Button>
                <Button onClick={onDownload}>Download</Button>
            </SpaceBetween>}
        </div>}
        {preview.state === 'text' && (preview.text.length > 0
            ? <pre className="idea-preview__text" tabIndex={0}>{preview.text}</pre>
            : <div className="idea-preview__note">This file is empty.</div>)}
    </aside>
}
