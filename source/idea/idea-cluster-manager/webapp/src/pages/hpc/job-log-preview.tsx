/*
 * Reads the last lines of a job's error or output file through FileBrowserClient.tailFile
 * as the signed-in user. Handles missing, moved, binary, oversized, and unreadable files
 * cleanly without crashing the job detail panel.
 */

import React, {useEffect, useState} from 'react';
import {AppContext} from '../../common';
import {Alert, Button, SpaceBetween} from '../../ui';
import {describeTailFailure} from '../home/log-tail';

export interface JobLogPreviewProps {
    errorPath?: string;
    outputPath?: string;
    workingDirectory?: string;
    /** Auto-load immediately when true (used on failed jobs so the user sees the error right away). */
    autoLoad?: boolean;
    onOpenInFiles?: (folder: string) => void;
    onWatchFullLog?: (file: string) => void;
}

const PREVIEW_LINES = 40;
// Strip ANSI SGR sequences so solver color codes don't print raw escape characters
const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g;

function dirnameOf(path?: string): string | undefined {
    if (!path) {
        return undefined;
    }
    const clean = path.replace(/\/+$/, '');
    const slash = clean.lastIndexOf('/');
    if (slash <= 0) {
        return undefined;
    }
    return clean.slice(0, slash);
}

export function JobLogPreview({
    errorPath,
    outputPath,
    workingDirectory,
    autoLoad = false,
    onOpenInFiles,
    onWatchFullLog,
}: JobLogPreviewProps) {
    const hasBoth = Boolean(errorPath && outputPath && errorPath !== outputPath);
    const [which, setWhich] = useState<'error' | 'output'>(errorPath ? 'error' : 'output');
    const activeFile = which === 'error' ? (errorPath || outputPath) : (outputPath || errorPath);

    const [loaded, setLoaded] = useState(autoLoad);
    const [loading, setLoading] = useState(false);
    const [lines, setLines] = useState<string[] | null>(null);
    const [failureText, setFailureText] = useState<string | null>(null);

    // Reset state when switching to a different job
    useEffect(() => {
        setWhich(errorPath ? 'error' : 'output');
        setLoaded(autoLoad);
        setLines(null);
        setFailureText(null);
    }, [errorPath, outputPath, autoLoad]);

    useEffect(() => {
        if (!loaded || !activeFile) {
            return;
        }
        let cancelled = false;
        setLoading(true);
        setFailureText(null);
        AppContext.get()
            .client()
            .fileBrowser()
            .tailFile({file: activeFile, line_count: PREVIEW_LINES})
            .then((result) => {
                if (cancelled) {
                    return;
                }
                const cleaned = (result.lines ?? []).map((line) => line.replace(ANSI_ESCAPE, ''));
                setLines(cleaned);
            })
            .catch((err) => {
                if (cancelled) {
                    return;
                }
                setLines(null);
                setFailureText(describeTailFailure(err).text);
            })
            .finally(() => {
                if (!cancelled) {
                    setLoading(false);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [loaded, activeFile]);

    const folder = dirnameOf(activeFile) ?? workingDirectory;
    if (!activeFile && !folder) {
        return null;
    }

    return (
        <div className="hpc-log-preview">
            <div className="hpc-log-preview__head">
                <div className="hpc-log-preview__title">
                    <span className="hpc-log-preview__label">
                        {which === 'error' && errorPath ? 'Error log' : 'Output log'}
                    </span>
                    {activeFile && (
                        <span className="hpc-log-preview__path mono" title={activeFile}>
                            {activeFile}
                        </span>
                    )}
                </div>
                <SpaceBetween direction="horizontal" size="xs">
                    {hasBoth && (
                        <Button
                            variant="link"
                            onClick={() => {
                                setWhich((w) => (w === 'error' ? 'output' : 'error'));
                                setLoaded(true);
                            }}
                        >
                            {which === 'error' ? 'Show output log' : 'Show error log'}
                        </Button>
                    )}
                    {!loaded && activeFile && (
                        <Button variant="normal" onClick={() => setLoaded(true)}>
                            Show last {PREVIEW_LINES} lines
                        </Button>
                    )}
                    {activeFile && onWatchFullLog && (
                        <Button variant="link" onClick={() => onWatchFullLog(activeFile)}>
                            Full log
                        </Button>
                    )}
                    {folder && onOpenInFiles && (
                        <Button variant="link" onClick={() => onOpenInFiles(folder)}>
                            Open in Files
                        </Button>
                    )}
                </SpaceBetween>
            </div>

            {loaded && activeFile && (
                <div className="hpc-log-preview__body" aria-live="polite">
                    {loading ? (
                        <div className="hpc-muted">Reading log...</div>
                    ) : failureText ? (
                        <Alert type="warning">{failureText}</Alert>
                    ) : lines && lines.length > 0 ? (
                        <pre className="hpc-log-preview__pre mono">{lines.join('\n')}</pre>
                    ) : (
                        <div className="hpc-muted">The log file is empty.</div>
                    )}
                </div>
            )}
        </div>
    );
}
