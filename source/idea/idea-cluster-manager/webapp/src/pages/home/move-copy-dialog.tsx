import React, {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {Alert, Box, Button, FormField, Icon, Input, Modal, RadioGroup, SpaceBetween, Spinner} from "../../ui";
import {AppContext} from "../../common";
import type {FileConflictPolicy, FileOperation} from "../../client/file-browser-client";
import type {FileBrowserEntry} from "./file-browser-table";
import type {FilesystemTile} from "./filesystem-tiles";
import {describeListingFailure, normalizePathInput} from "./file-browser-path";
import {uuid} from "../../common/uuid";

export interface MoveCopySource {
    path: string
    name: string
    isDir: boolean
}

export interface MoveCopyDialogProps {
    visible: boolean
    mode: "move" | "copy"
    sources: MoveCopySource[]
    initialCwd: string
    homeDir: string
    tiles: FilesystemTile[]
    favorites: FileBrowserEntry[]
    recentDestinations: string[]
    onClose: () => void
    onStarted: (operation: FileOperation, destination: string) => void
}

/** Parent folder of an absolute path. */
function parentDir(path: string): string {
    const trimmed = path.replace(/\/+$/, "")
    const slash = trimmed.lastIndexOf("/")
    return slash <= 0 ? "/" : trimmed.slice(0, slash)
}

/** True when destination is one of the source folders or sits inside one of them. */
export function isMovingIntoSelf(sources: ReadonlyArray<MoveCopySource>, destination: string): boolean {
    const dest = destination.replace(/\/+$/, "") || "/"
    return sources.some((source) => {
        if (!source.isDir) {
            return false
        }
        const src = source.path.replace(/\/+$/, "") || "/"
        return dest === src || dest.startsWith(`${src}/`)
    })
}

/** Extracts a plain user-facing message from an API error object. */
function readStartError(error: unknown, fallback: string): string {
    if (error != null && typeof error === "object" && "message" in error) {
        const raw = (error as {message?: unknown}).message
        if (typeof raw === "string" && raw.trim().length > 0) {
            return raw.replace(/^Invalid params:\s*/i, "")
        }
    }
    return fallback
}

/**
 * Folder picker dialog for Move and Copy:
 * type a path, pick from file systems, favorites, or recent destinations, or browse subfolders.
 * Detects name conflicts in the destination and lets the user skip or keep both (no overwrite).
 */
export default function MoveCopyDialog({
    visible,
    mode,
    sources,
    initialCwd,
    homeDir,
    tiles,
    favorites,
    recentDestinations,
    onClose,
    onStarted
}: MoveCopyDialogProps) {
    const [destPath, setDestPath] = useState(initialCwd || homeDir || "/")
    const [typedPath, setTypedPath] = useState(initialCwd || homeDir || "/")
    const [pathError, setPathError] = useState<string | null>(null)
    const [subfolders, setSubfolders] = useState<string[]>([])
    const [existingNames, setExistingNames] = useState<Set<string>>(new Set())
    const [loadingDir, setLoadingDir] = useState(false)
    const [dirError, setDirError] = useState<string | null>(null)
    const [conflictPolicy, setConflictPolicy] = useState<FileConflictPolicy>("skip")
    const [submitting, setSubmitting] = useState(false)
    const [submitError, setSubmitError] = useState<string | null>(null)

    // Monotonic sequence token ensures out-of-order folder loads never overwrite a newer selection.
    const loadSeqRef = useRef(0)
    // Reuses the same idempotency key for plain retries, allocating a new one whenever inputs change.
    const requestIdRef = useRef<{key: string; id: string} | null>(null)

    const loadDirectory = useCallback(async (targetPath: string) => {
        const seq = loadSeqRef.current + 1
        loadSeqRef.current = seq
        setTypedPath(targetPath)
        setLoadingDir(true)
        setDirError(null)
        setSubmitError(null)
        try {
            const result = await AppContext.get().client().fileBrowser().listFiles({cwd: targetPath})
            if (loadSeqRef.current !== seq) {
                return
            }
            const resolved = result.cwd || targetPath
            const listing = result.listing ?? []
            const dirs = listing
                .filter((entry) => Boolean(entry.is_dir) && !entry.is_hidden && Boolean(entry.name))
                .map((entry) => entry.name ?? "")
                .sort((a, b) => a.localeCompare(b, undefined, {sensitivity: "base"}))
            const names = new Set(listing.map((entry) => entry.name ?? "").filter(Boolean))
            setDestPath(resolved)
            setTypedPath(resolved)
            setSubfolders(dirs)
            setExistingNames(names)
            setPathError(null)
        } catch (error) {
            if (loadSeqRef.current !== seq) {
                return
            }
            setDirError(describeListingFailure(targetPath, error))
            setSubfolders([])
            setExistingNames(new Set())
        } finally {
            if (loadSeqRef.current === seq) {
                setLoadingDir(false)
            }
        }
    }, [])

    useEffect(() => {
        if (!visible) {
            loadSeqRef.current += 1
            requestIdRef.current = null
            return
        }
        const start = initialCwd || homeDir || "/"
        setDestPath(start)
        setTypedPath(start)
        setPathError(null)
        setSubmitError(null)
        setConflictPolicy("skip")
        requestIdRef.current = null
        void loadDirectory(start)
        return () => {
            loadSeqRef.current += 1
        }
    }, [visible, initialCwd, homeDir, loadDirectory])

    const quickPlaces = useMemo(() => {
        const seen = new Set<string>()
        const groups: {label: string; items: {label: string; path: string}[]}[] = []

        const fsItems: {label: string; path: string}[] = []
        for (const tile of tiles) {
            if (!seen.has(tile.path)) {
                seen.add(tile.path)
                fsItems.push({label: tile.title, path: tile.path})
            }
        }
        if (fsItems.length === 0 && homeDir) {
            seen.add(homeDir)
            fsItems.push({label: "Home", path: homeDir})
        }
        if (fsItems.length > 0) {
            groups.push({label: "File systems", items: fsItems})
        }

        const favItems: {label: string; path: string}[] = []
        for (const fav of favorites) {
            if (!fav.path) {
                continue
            }
            const target = fav.isDir ? fav.path : parentDir(fav.path)
            if (!seen.has(target)) {
                seen.add(target)
                const shortName = target.split("/").filter(Boolean).pop() ?? target
                favItems.push({label: shortName, path: target})
            }
        }
        if (favItems.length > 0) {
            groups.push({label: "Favorites", items: favItems})
        }

        const recentItems: {label: string; path: string}[] = []
        for (const recent of recentDestinations) {
            if (recent && !seen.has(recent)) {
                seen.add(recent)
                const shortName = recent.split("/").filter(Boolean).pop() ?? recent
                recentItems.push({label: shortName, path: recent})
            }
        }
        if (recentItems.length > 0) {
            groups.push({label: "Recent", items: recentItems})
        }
        return groups
    }, [tiles, homeDir, favorites, recentDestinations])

    const normalizedDest = destPath.replace(/\/+$/, "") || "/"
    const normalizedTyped = useMemo(() => normalizePathInput(typedPath), [typedPath])
    // Require opening the typed path with Go before acting so the button never uses a previous folder.
    const hasUnopenedTypedPath = normalizedTyped.path !== normalizedDest
    const sameFolderMove = mode === "move" && sources.length > 0 && sources.every((source) => parentDir(source.path) === normalizedDest)
    const intoSelf = isMovingIntoSelf(sources, normalizedDest)
    const conflictingNames = useMemo(
        () => sources.map((source) => source.name).filter((name) => existingNames.has(name)),
        [sources, existingNames]
    )
    const effectiveConflict: FileConflictPolicy = conflictingNames.length > 0 ? conflictPolicy : "skip"
    const requestKey = useMemo(
        () => JSON.stringify([mode, sources.map((source) => source.path), normalizedDest, effectiveConflict]),
        [mode, sources, normalizedDest, effectiveConflict]
    )

    const handleGoToTyped = () => {
        const normalized = normalizePathInput(typedPath)
        if (normalized.path == null) {
            setPathError(normalized.error)
            return
        }
        setPathError(null)
        void loadDirectory(normalized.path)
    }

    const canSubmit = sources.length > 0
        && !loadingDir
        && !dirError
        && !pathError
        && !hasUnopenedTypedPath
        && !sameFolderMove
        && !intoSelf
        && !submitting

    const handleSubmit = async () => {
        if (!canSubmit) {
            return
        }
        if (requestIdRef.current == null || requestIdRef.current.key !== requestKey) {
            requestIdRef.current = {key: requestKey, id: uuid()}
        }
        const requestId = requestIdRef.current.id
        setSubmitting(true)
        setSubmitError(null)
        try {
            const response = await AppContext.get().client().fileBrowser().startOperation({
                kind: mode,
                request_id: requestId,
                sources: sources.map((source) => source.path),
                destination: normalizedDest,
                on_conflict: effectiveConflict
            })
            onStarted(response.operation, normalizedDest)
        } catch (error) {
            setSubmitError(readStartError(error, `Could not start ${mode}.`))
            setSubmitting(false)
        }
    }

    const verb = mode === "move" ? "Move" : "Copy"
    const what = sources.length === 1 ? sources[0].name : `${sources.length.toLocaleString()} items`
    const canGoUp = normalizedDest !== "/"

    return (
        <Modal
            visible={visible}
            size="large"
            header={`${verb} ${what}`}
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
                            loading={submitting}
                            disabled={!canSubmit}
                            onClick={() => { void handleSubmit() }}
                        >
                            {`${verb} here`}
                        </Button>
                    </SpaceBetween>
                </Box>
            }
        >
            <SpaceBetween size="m">
                <FormField
                    label="Destination folder"
                    errorText={pathError}
                    constraintText={!pathError && !loadingDir && hasUnopenedTypedPath ? "Select Go or press Enter to open this folder." : undefined}
                >
                    <div className="idea-picker__path-row">
                        <Input
                            value={typedPath}
                            type="text"
                            ariaLabel="Destination folder"
                            placeholder="/path/to/folder"
                            autoComplete={false}
                            spellcheck={false}
                            onChange={(event) => {
                                setTypedPath(event.detail.value)
                                setPathError(null)
                            }}
                            onKeyDown={(event) => {
                                if (event.detail.key === "Enter") {
                                    event.preventDefault()
                                    handleGoToTyped()
                                }
                            }}
                        />
                        <Button onClick={handleGoToTyped}>Go</Button>
                    </div>
                </FormField>

                {quickPlaces.length > 0 && (
                    <div className="idea-picker__places">
                        {quickPlaces.map((group) => (
                            <div key={group.label} className="idea-picker__group">
                                <span className="idea-picker__group-label">{group.label}</span>
                                <div className="idea-picker__chips">
                                    {group.items.map((place) => {
                                        const selected = !hasUnopenedTypedPath && normalizedDest === place.path
                                        return (
                                            <button
                                                key={place.path}
                                                type="button"
                                                className="idea-picker__chip"
                                                aria-pressed={selected}
                                                onClick={() => { void loadDirectory(place.path) }}
                                            >
                                                {place.label}
                                            </button>
                                        )
                                    })}
                                </div>
                            </div>
                        ))}
                    </div>
                )}

                <div className="idea-picker__browser">
                    <div className="idea-picker__browser-head">
                        <span className="idea-picker__browser-label">Subfolders</span>
                        {canGoUp && (
                            <Button
                                iconName="arrow-up"
                                disabled={loadingDir}
                                onClick={() => { void loadDirectory(parentDir(normalizedDest)) }}
                            >
                                Up
                            </Button>
                        )}
                    </div>
                    {loadingDir ? (
                        <div className="idea-picker__state">
                            <Spinner/>
                            <span>Loading folders...</span>
                        </div>
                    ) : dirError ? (
                        <div className="idea-picker__state">
                            <Alert type="error">{dirError}</Alert>
                        </div>
                    ) : subfolders.length === 0 ? (
                        <div className="idea-picker__state">No subfolders here.</div>
                    ) : (
                        <ul className="idea-picker__list" aria-label="Subfolders">
                            {subfolders.map((name) => {
                                const childPath = normalizedDest === "/" ? `/${name}` : `${normalizedDest}/${name}`
                                return (
                                    <li key={childPath}>
                                        <button
                                            type="button"
                                            className="idea-picker__folder-btn"
                                            onClick={() => { void loadDirectory(childPath) }}
                                        >
                                            <Icon name="folder"/>
                                            <span className="mono">{name}</span>
                                        </button>
                                    </li>
                                )
                            })}
                        </ul>
                    )}
                </div>

                {!hasUnopenedTypedPath && sameFolderMove && (
                    <Alert type="info">
                        Already in this folder. Pick another destination to move.
                    </Alert>
                )}

                {!hasUnopenedTypedPath && intoSelf && (
                    <Alert type="warning">
                        {mode === "move"
                            ? "Cannot move a folder into itself. Pick another destination."
                            : "Cannot copy a folder into itself. Pick another destination."}
                    </Alert>
                )}

                {!hasUnopenedTypedPath && !sameFolderMove && !intoSelf && conflictingNames.length > 0 && (
                    <Alert
                        type="warning"
                        header={conflictingNames.length === 1
                            ? `${conflictingNames[0]} already exists here`
                            : `${conflictingNames.length.toLocaleString()} names already exist here`}
                    >
                        <SpaceBetween size="xs">
                            <Box fontSize="body-s">
                                {conflictingNames.slice(0, 5).join(", ")}
                                {conflictingNames.length > 5 ? `, and ${(conflictingNames.length - 5).toLocaleString()} more` : ""}
                            </Box>
                            <RadioGroup
                                value={conflictPolicy}
                                onChange={(event) => setConflictPolicy(event.detail.value as FileConflictPolicy)}
                                items={[
                                    {
                                        value: "skip",
                                        label: "Skip existing",
                                        description: "Leave what is already in the destination untouched."
                                    },
                                    {
                                        value: "rename",
                                        label: "Keep both",
                                        description: "Save incoming items under a new name."
                                    }
                                ]}
                            />
                        </SpaceBetween>
                    </Alert>
                )}

                {submitError && <Alert type="error">{submitError}</Alert>}
            </SpaceBetween>
        </Modal>
    )
}
