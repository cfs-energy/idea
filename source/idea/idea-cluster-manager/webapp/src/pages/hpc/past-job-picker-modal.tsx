/*
 * Modal for "Start from a past job" inside Write script. Lists the signed-in user's
 * recent active and completed jobs that recorded a job_script_path, and returns the
 * selected script path so Write script loads it in place.
 */

import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AppContext} from '../../common';
import {SocaJob} from '../../client/data-model';
import {Alert, Box, Button, Modal, SpaceBetween} from '../../ui';
import {displayJobId, formatShortDateTime} from './hpc-utils';

export interface PastJobPickerModalProps {
    visible: boolean;
    onDismiss: () => void;
    onSelectJob: (job: SocaJob) => void;
}

export function PastJobPickerModal({visible, onDismiss, onSelectJob}: PastJobPickerModalProps) {
    const [jobs, setJobs] = useState<SocaJob[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const loadSeqRef = useRef(0);

    const loadJobs = useCallback(() => {
        const seq = ++loadSeqRef.current;
        setLoading(true);
        setError(null);
        setSelectedId(null);
        const scheduler = AppContext.get().client().scheduler();
        Promise.allSettled([
            scheduler.listActiveJobs({paginator: {page_size: 20, start: 0}}),
            scheduler.listCompletedJobs({paginator: {page_size: 30, start: 0}}),
        ])
            .then(([activeRes, completedRes]) => {
                if (seq !== loadSeqRef.current) {
                    return;
                }
                const activeListing = activeRes.status === 'fulfilled' ? activeRes.value.listing ?? [] : [];
                const completedListing = completedRes.status === 'fulfilled' ? completedRes.value.listing ?? [] : [];
                const failures: string[] = [];
                if (activeRes.status === 'rejected') {
                    failures.push(activeRes.reason?.message || 'Could not load active jobs.');
                }
                if (completedRes.status === 'rejected') {
                    failures.push(completedRes.reason?.message || 'Could not load completed jobs.');
                }
                const combined = [...activeListing, ...completedListing]
                    .filter((job) => Boolean(job.job_script_path))
                    .slice(0, 30);
                setJobs(combined);
                if (failures.length > 0) {
                    setError(failures[0]);
                }
            })
            .finally(() => {
                if (seq === loadSeqRef.current) {
                    setLoading(false);
                }
            });
    }, []);

    useEffect(() => {
        if (!visible) {
            loadSeqRef.current += 1;
            return;
        }
        loadJobs();
    }, [visible, loadJobs]);

    const selected = jobs.find((j) => (j.job_uid || j.job_id) === selectedId);

    return (
        <Modal
            visible={visible}
            onDismiss={onDismiss}
            size="medium"
            header="Start from a past job"
            footer={
                <Box float="right">
                    <SpaceBetween direction="horizontal" size="xs">
                        <Button variant="link" onClick={onDismiss}>
                            Cancel
                        </Button>
                        <Button
                            variant="primary"
                            disabled={!selected}
                            onClick={() => {
                                if (selected) {
                                    onSelectJob(selected);
                                }
                            }}
                        >
                            Load script
                        </Button>
                    </SpaceBetween>
                </Box>
            }
        >
            <SpaceBetween size="m">
                {error && (
                    <Alert
                        type="error"
                        action={
                            <Button variant="normal" onClick={loadJobs} disabled={loading}>
                                Retry
                            </Button>
                        }
                    >
                        {error}
                    </Alert>
                )}
                <div className="hpc-picker-list" role="listbox" aria-label="Past jobs with saved scripts">
                    {loading ? (
                        <div className="hpc-picker-empty">Loading your jobs...</div>
                    ) : jobs.length === 0 ? (
                        error ? null : (
                            <div className="hpc-picker-empty">
                                None of your recent jobs have a saved script path on record. Open a script from Files instead.
                            </div>
                        )
                    ) : (
                        jobs.map((job) => {
                            const key = job.job_uid || job.job_id || String(job.name);
                            const isSelected = selectedId === key;
                            return (
                                <button
                                    key={key}
                                    type="button"
                                    role="option"
                                    aria-selected={isSelected}
                                    className={`hpc-picker-row${isSelected ? ' hpc-picker-row--selected' : ''}`}
                                    onClick={() => setSelectedId(key)}
                                    onDoubleClick={() => onSelectJob(job)}
                                >
                                    <span className="hpc-picker-row__name">
                                        <strong>{String(job.name ?? 'Unnamed job')}</strong>{' '}
                                        <span className="mono hpc-muted">#{displayJobId(job.job_id)}</span>
                                    </span>
                                    <span className="hpc-picker-row__kind mono">
                                        {job.queue ?? '—'} · {formatShortDateTime(job.end_time ?? job.queue_time)}
                                    </span>
                                </button>
                            );
                        })
                    )}
                </div>
            </SpaceBetween>
        </Modal>
    );
}
