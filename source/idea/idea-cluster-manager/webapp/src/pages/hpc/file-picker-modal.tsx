/*
 * In-place modal for opening or saving a PBS script in shared storage without leaving
 * Write script (so unsaved edits are never dropped).
 */

import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AppContext} from '../../common';
import {FileData} from '../../client/data-model';
import {Alert, Box, Button, FormField, Input, Modal, SpaceBetween} from '../../ui';

export interface FilePickerModalProps {
    mode: 'open' | 'save-as';
    visible: boolean;
    initialDir?: string;
    initialFilename?: string;
    onDismiss: () => void;
    onSelectPath: (path: string) => void;
}

function parentDir(path: string): string {
    const clean = path.replace(/\/+$/, '');
    const slash = clean.lastIndexOf('/');
    if (slash <= 0) {
        return '/';
    }
    return clean.slice(0, slash);
}

export function FilePickerModal({
    mode,
    visible,
    initialDir,
    initialFilename = 'job.pbs',
    onDismiss,
    onSelectPath,
}: FilePickerModalProps) {
    const [cwd, setCwd] = useState(initialDir || '');
    const [entries, setEntries] = useState<FileData[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [selectedFile, setSelectedFile] = useState<string | null>(null);
    const [filename, setFilename] = useState(initialFilename);
    const requestSeqRef = useRef(0);

    const loadDirectory = useCallback(async (targetDir?: string) => {
        const seq = ++requestSeqRef.current;
        setLoading(true);
        setError(null);
        setSelectedFile(null);
        try {
            const res = await AppContext.get().client().fileBrowser().listFiles({
                cwd: targetDir || undefined,
            });
            if (seq !== requestSeqRef.current) {
                return;
            }
            const resolvedCwd = res.cwd || targetDir || '/';
            setCwd(resolvedCwd);
            const sorted = [...(res.listing ?? [])]
                .filter((entry) => !entry.is_hidden)
                .sort((a, b) => {
                    if (!!a.is_dir !== !!b.is_dir) {
                        return a.is_dir ? -1 : 1;
                    }
                    return (a.name ?? '').localeCompare(b.name ?? '');
                });
            setEntries(sorted);
        } catch (err: any) {
            if (seq !== requestSeqRef.current) {
                return;
            }
            setError(err?.message || 'Could not list files in this folder.');
            setEntries([]);
        } finally {
            if (seq === requestSeqRef.current) {
                setLoading(false);
            }
        }
    }, []);

    useEffect(() => {
        if (visible) {
            setFilename(initialFilename);
            loadDirectory(initialDir).catch(() => {});
        }
    }, [visible, initialDir, initialFilename, loadDirectory]);

    const joinPath = (dir: string, name: string) =>
        dir === '/' ? `/${name}` : `${dir.replace(/\/+$/, '')}/${name}`;

    const handleConfirm = () => {
        if (mode === 'open') {
            if (selectedFile) {
                onSelectPath(selectedFile);
            }
            return;
        }
        const trimmed = filename.trim();
        if (!trimmed || trimmed.includes('/')) {
            setError('Enter a file name without slashes.');
            return;
        }
        onSelectPath(joinPath(cwd, trimmed));
    };

    return (
        <Modal
            visible={visible}
            onDismiss={onDismiss}
            size="medium"
            header={mode === 'open' ? 'Open script from Files' : 'Save script to Files'}
            footer={
                <Box float="right">
                    <SpaceBetween direction="horizontal" size="xs">
                        <Button variant="link" onClick={onDismiss}>
                            Cancel
                        </Button>
                        <Button
                            variant="primary"
                            onClick={handleConfirm}
                            disabled={mode === 'open' ? !selectedFile : !filename.trim() || !cwd}
                        >
                            {mode === 'open' ? 'Open' : 'Save'}
                        </Button>
                    </SpaceBetween>
                </Box>
            }
        >
            <SpaceBetween size="m">
                <div className="hpc-picker-bar">
                    <Button
                        variant="normal"
                        onClick={() => loadDirectory(parentDir(cwd))}
                        disabled={loading || !cwd || cwd === '/'}
                    >
                        Up
                    </Button>
                    <span className="hpc-picker-path mono" title={cwd}>
                        {cwd || 'Loading...'}
                    </span>
                </div>

                {error && <Alert type="error">{error}</Alert>}

                <div className="hpc-picker-list" role="listbox" aria-label="Files in folder">
                    {loading ? (
                        <div className="hpc-picker-empty">Loading files...</div>
                    ) : entries.length === 0 ? (
                        <div className="hpc-picker-empty">This folder is empty.</div>
                    ) : (
                        entries.map((entry) => {
                            const name = entry.name ?? '';
                            const fullPath = joinPath(cwd, name);
                            const isSelected = selectedFile === fullPath;
                            return (
                                <button
                                    key={fullPath}
                                    type="button"
                                    role="option"
                                    aria-selected={isSelected}
                                    className={`hpc-picker-row${isSelected ? ' hpc-picker-row--selected' : ''}`}
                                    onClick={() => {
                                        if (entry.is_dir) {
                                            loadDirectory(fullPath).catch(() => {});
                                        } else {
                                            setSelectedFile(fullPath);
                                            if (mode === 'save-as') {
                                                setFilename(name);
                                            }
                                        }
                                    }}
                                    onDoubleClick={() => {
                                        if (!entry.is_dir && mode === 'open') {
                                            onSelectPath(fullPath);
                                        }
                                    }}
                                >
                                    <span className="hpc-picker-row__name mono">
                                        {entry.is_dir ? `${name}/` : name}
                                    </span>
                                    <span className="hpc-picker-row__kind">
                                        {entry.is_dir ? 'Folder' : 'File'}
                                    </span>
                                </button>
                            );
                        })
                    )}
                </div>

                {mode === 'save-as' && (
                    <FormField label="File name">
                        <Input
                            value={filename}
                            onChange={(e) => {
                                setFilename(e.detail.value);
                                setError(null);
                            }}
                            placeholder="job.pbs"
                        />
                    </FormField>
                )}
            </SpaceBetween>
        </Modal>
    );
}
