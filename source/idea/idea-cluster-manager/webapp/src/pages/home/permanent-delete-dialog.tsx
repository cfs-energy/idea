import React, {useEffect, useMemo, useRef, useState} from "react";
import {Alert, Box, Button, FormField, Input, Modal, SpaceBetween} from "../../ui";
import {AppContext} from "../../common";
import type {FileOperation} from "../../client/file-browser-client";
import {storageSize} from "./storage-usage";
import {uuid} from "../../common/uuid";

const MAX_SHOWN_NAMES = 20

/** One item that could not go to trash because it is on another file system. */
export interface PermanentDeleteItem {
    path: string
    name: string
    isDir: boolean
    size?: number
    sizePartial?: boolean
}

export interface PermanentDeleteDialogProps {
    visible: boolean
    items: PermanentDeleteItem[]
    onClose: () => void
    onStarted: (operation: FileOperation) => void
}

/** Extracts a plain user-facing message from an API error object. */
function readDeleteError(error: unknown): string {
    if (error != null && typeof error === "object" && "message" in error) {
        const raw = (error as {message?: unknown}).message
        if (typeof raw === "string" && raw.trim().length > 0) {
            return raw.replace(/^Invalid params:\s*/i, "")
        }
    }
    return "Could not start deletion."
}

/**
 * Confirmation dialog shown when TrashFiles refuses items with `other_file_system`.
 * States why they can't go to trash, how much will go, and that deletion is permanent
 * and runs in the background. Requires typed confirmation only when deleting a folder.
 */
export default function PermanentDeleteDialog({visible, items, onClose, onStarted}: PermanentDeleteDialogProps) {
    const [typed, setTyped] = useState("")
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    // Reuses request_id across plain retries; allocates a new id when the source list changes or the dialog reopens.
    const requestIdRef = useRef<{key: string; id: string} | null>(null)

    const requestKey = useMemo(() => JSON.stringify(items.map((item) => item.path)), [items])

    useEffect(() => {
        if (!visible) {
            requestIdRef.current = null
            setTyped("")
            setError(null)
            setSubmitting(false)
        }
    }, [visible])

    useEffect(() => {
        setError(null)
        setSubmitting(false)
    }, [requestKey])

    const folders = useMemo(() => items.filter((item) => item.isDir), [items])
    const requiresTypedConfirm = folders.length > 0
    const requiredText = folders.length === 1 ? folders[0].name : "DELETE"

    const sizeSummary = useMemo(() => {
        let knownBytes = 0
        let hasUnknown = false
        let hasPartial = false
        for (const item of items) {
            if (item.size == null) {
                hasUnknown = true
            } else {
                knownBytes += item.size
                if (item.sizePartial) {
                    hasPartial = true
                }
            }
        }
        if (knownBytes === 0 && hasUnknown) {
            return "size unknown"
        }
        const formatted = storageSize(knownBytes)
        if (hasPartial || hasUnknown) {
            return `at least ${formatted}`
        }
        return formatted
    }, [items])

    const canConfirm = items.length > 0
        && !submitting
        && (!requiresTypedConfirm || typed.trim() === requiredText)

    const handleConfirm = async () => {
        if (!canConfirm) {
            return
        }
        if (requestIdRef.current == null || requestIdRef.current.key !== requestKey) {
            requestIdRef.current = {key: requestKey, id: uuid()}
        }
        const requestId = requestIdRef.current.id
        setSubmitting(true)
        setError(null)
        try {
            const response = await AppContext.get().client().fileBrowser().startOperation({
                kind: "delete",
                request_id: requestId,
                sources: items.map((item) => item.path)
            })
            onStarted(response.operation)
        } catch (err) {
            setError(readDeleteError(err))
            setSubmitting(false)
        }
    }

    const itemCount = items.length
    const subject = itemCount === 1
        ? items[0].name
        : `${itemCount.toLocaleString()} items`

    return (
        <Modal
            visible={visible}
            size="medium"
            header="Delete permanently"
            onDismiss={() => {
                if (!submitting) {
                    onClose()
                }
            }}
            footer={
                <Box float="right">
                    <SpaceBetween direction="horizontal" size="xs">
                        <Button disabled={submitting} onClick={onClose}>Cancel</Button>
                        <Button
                            variant="primary"
                            className="ui-btn--danger"
                            disabled={!canConfirm}
                            loading={submitting}
                            onClick={() => { void handleConfirm() }}
                        >
                            Delete permanently
                        </Button>
                    </SpaceBetween>
                </Box>
            }
        >
            <SpaceBetween size="m">
                <Box>
                    {itemCount === 1
                        ? "This item can't go to trash because it is on another file system. Deleting it is permanent and runs in the background."
                        : "These items can't go to trash because they are on another file system. Deleting them is permanent and runs in the background."}
                </Box>
                <div className="idea-delete-confirm">
                    <p>
                        {"Will delete "}
                        <span className="mono">{subject}</span>
                        {` (${sizeSummary}).`}
                    </p>
                    {itemCount > 1 && (
                        <ul>
                            {items.slice(0, MAX_SHOWN_NAMES).map((item) => (
                                <li key={item.path} className="mono">{item.name}</li>
                            ))}
                            {itemCount > MAX_SHOWN_NAMES && (
                                <li>{`and ${(itemCount - MAX_SHOWN_NAMES).toLocaleString()} more`}</li>
                            )}
                        </ul>
                    )}
                </div>
                {requiresTypedConfirm && (
                    <FormField label={`Type ${requiredText} to confirm permanent deletion`}>
                        <Input
                            value={typed}
                            disabled={submitting}
                            autoComplete={false}
                            onChange={(event) => setTyped(event.detail.value)}
                        />
                    </FormField>
                )}
                {error && <Alert type="error">{error}</Alert>}
            </SpaceBetween>
        </Modal>
    )
}
