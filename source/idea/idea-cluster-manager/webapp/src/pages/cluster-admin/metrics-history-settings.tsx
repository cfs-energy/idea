import React, {useEffect, useRef, useState} from 'react';
import {Alert, Button, Checkbox, ColumnLayout, Container, DatePicker, FormField, Header, Input, KeyValuePairs, Link, SpaceBetween, StatusIndicator, StatusIndicatorProps} from '../../ui';
import {AppContext} from '../../common';
import {hasAccess} from '../../navigation/task-navigation';
import {MetricsBackfillStatus} from '../../client/metrics-backfill';

const today = () => new Date().toISOString().slice(0, 10);
// shortcut: no API names the earliest missing day, so the form starts 30 days back; read it from the backfill status when one does
const monthAgo = () => new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
const STATES: Record<MetricsBackfillStatus['state'], [string, StatusIndicatorProps.Type]> = {
    idle: ['Not run yet', 'stopped'], running: ['Running', 'in-progress'], completed: ['Completed', 'success'], failed: ['Failed', 'error'], interrupted: ['Interrupted', 'warning'],
};
const count = (value: number) => <span className="admin-num">{(value ?? 0).toLocaleString('en-US')}</span>;
// "Dec 12, 2026, 2:05 PM UTC": the app's date style; the form's dates are UTC, so the record is too
const utc = (value: string | null) => {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? `${date.toLocaleString('en-US', {timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'})} UTC` : null;
};
// a time breaks between its date and its clock, never inside either: a narrow cell wraps it instead of letting it run into the next column
const Stamp = ({text}: {text: string}) => {
    const at = text.lastIndexOf(', ');
    return <span className="mono" data-stamp={text}><span className="admin-nowrap">{text.slice(0, at + 1)}</span> <span className="admin-nowrap">{text.slice(at + 2)}</span></span>;
};
// "2026-11-12" -> "Nov 12, 2026", same style as the run times
const day = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`).toLocaleDateString('en-US', {timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric'}) : value;
const duration = (from: string | null, to: string | null) => {
    const minutes = from && to ? Math.round((new Date(to).getTime() - new Date(from).getTime()) / 60000) : NaN;
    return Number.isFinite(minutes) && minutes >= 0 ? minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min` : null;
};

/** One backfill's last run as a record: state, mode, the days covered, when it ran and what it counted. */
export function BackfillRecord({label, scanned, status, error}: {label: string; scanned: string; status: MetricsBackfillStatus | null; error: string}) {
    if (error) return <Alert type="error">{label}: {error}</Alert>;
    if (!status) return <p className="admin-muted" role="status">Reading status…</p>;
    const [state, tone] = STATES[status.state] ?? [status.state, 'info'];
    const indicator = <StatusIndicator type={tone}>{state}{status.state !== 'idle' && status.dry_run ? ' (dry run)' : ''}</StatusIndicator>;
    if (status.state === 'idle') return <div role="status" aria-label={`${label} status`}>{indicator}</div>;
    const started = utc(status.started_at), finished = utc(status.finished_at), took = duration(status.started_at, status.finished_at);
    return <div className="backfill-record"><SpaceBetween size="s">
        <div role="status" aria-label={`${label} status`}>{indicator}</div>
        {status.last_error && <Alert type="error">Last error: <span className="mono">{status.last_error}</span></Alert>}
        <KeyValuePairs columns={2} items={[
            {label: 'Days covered', value: status.range_start && status.range_end ? <span className="mono"><span className="admin-nowrap">{day(status.range_start)}</span> to <span className="admin-nowrap">{day(status.range_end)}</span></span> : 'Not recorded'},
            {label: 'Mode', value: status.dry_run ? 'Dry run, nothing sent' : 'Sent to Datadog'},
            {label: 'Started', value: started ? <Stamp text={started}/> : 'Not recorded'},
            {label: status.state === 'running' ? 'Running for' : 'Finished', value: status.state === 'running'
                ? <span className="mono">{duration(status.started_at, new Date().toISOString()) ?? 'Not recorded'}</span>
                : finished ? <><Stamp text={finished}/>{took && <span className="admin-muted"> · <span className="admin-nowrap">took {took}</span></span>}</> : 'Not recorded'},
            {label: scanned, value: count(status.jobs_scanned)},
            {label: 'Points built', value: count(status.points_built)},
            {label: 'Points sent', value: count(status.points_sent)},
            {label: 'Points skipped', value: count(status.points_skipped)},
            {label: 'Errors', value: status.errors ? <span className="admin-num admin-error">{status.errors.toLocaleString('en-US')}</span> : count(0)},
        ]}/>
    </SpaceBetween></div>;
}

export function MetricsHistorySettings({active, fromOperations = false}: {active: boolean; fromOperations?: boolean}) {
    const [start, setStart] = useState(monthAgo);
    const [end, setEnd] = useState(today);
    const [days, setDays] = useState('400');
    const [dryRun, setDryRun] = useState(true);
    const [jobs, setJobs] = useState<MetricsBackfillStatus | null>(null);
    const [cost, setCost] = useState<MetricsBackfillStatus | null>(null);
    const [busy, setBusy] = useState({jobs: false, cost: false});
    const [errors, setErrors] = useState({jobs: '', cost: ''});
    const canJobs = hasAccess(AppContext.get(), 'jobs-admin');
    const canCost = hasAccess(AppContext.get(), 'cluster-admin');
    const generation = useRef(0);
    const client = () => AppContext.get().client();

    useEffect(() => {
        const current = ++generation.current;
        if (!active || (!canJobs && !canCost)) return;
        setBusy({jobs: false, cost: false});
        setErrors({jobs: '', cost: ''});
        setJobs(null);
        setCost(null);

        const read = async () => {
            await Promise.all((['jobs', 'cost'] as const).map(async kind => {
                if (!(kind === 'jobs' ? canJobs : canCost)) return;
                try {
                    const status = await (kind === 'jobs' ? client().schedulerAdmin().getJobMetricsBackfill() : client().clusterSettings().getCostMetricsBackfill());
                    if (current !== generation.current) return;
                    (kind === 'jobs' ? setJobs : setCost)(status);
                    setErrors(previous => ({...previous, [kind]: ''}));
                } catch (error: any) {
                    if (current !== generation.current) return;
                    (kind === 'jobs' ? setJobs : setCost)(null);
                    setErrors(previous => ({...previous, [kind]: error?.message || String(error)}));
                }
            }));
        };
        void read();
        const timer = window.setInterval(read, 10000);
        return () => { ++generation.current; window.clearInterval(timer); };
    }, [active, canJobs, canCost]);

    const run = async (kind: 'jobs' | 'cost') => {
        if (!active || !(kind === 'jobs' ? canJobs : canCost)) return;
        const current = generation.current;
        setBusy(previous => ({...previous, [kind]: true}));
        setErrors(previous => ({...previous, [kind]: ''}));
        try {
            const status = await (kind === 'jobs'
                ? client().schedulerAdmin().backfillJobMetrics({start_date: start, end_date: end, dry_run: dryRun})
                : client().clusterSettings().backfillCostMetrics({days: Number(days), dry_run: dryRun}));
            if (current !== generation.current) return;
            (kind === 'jobs' ? setJobs : setCost)(status);
        } catch (error: any) {
            if (current !== generation.current) return;
            setErrors(previous => ({...previous, [kind]: error?.message || String(error)}));
        } finally {
            if (current === generation.current) setBusy(previous => ({...previous, [kind]: false}));
        }
    };
    const validJobs = /^\d{4}-\d{2}-\d{2}$/.test(start) && start <= end && end <= today();
    const validCost = Number.isInteger(Number(days)) && Number(days) > 0;
    if (!active || (!canJobs && !canCost)) return null;
    const block = (kind: 'jobs' | 'cost', title: string, inputs: React.ReactNode, valid: boolean) => {
        const status = kind === 'jobs' ? jobs : cost;
        return <section className="backfill-block" aria-label={title}><SpaceBetween size="m">
            <Header variant="h3">{title}</Header>
            {inputs}
            <div><Button disabled={!status || !valid || busy[kind] || status.state === 'running'} loading={busy[kind]} onClick={() => run(kind)}>{kind === 'jobs' ? 'Backfill job history' : 'Backfill cost history'}</Button></div>
            <BackfillRecord label={kind === 'jobs' ? 'Jobs' : 'Cost'} scanned={kind === 'jobs' ? 'Jobs read' : 'Cost rows read'} status={status} error={errors[kind]}/>
        </SpaceBetween></section>;
    };
    return <div id="backfill-history">{fromOperations && <p className="backfill-origin">Opened from Operations. <Link href="#/cluster/status">Back to Operations</Link></p>}
        <Container header={<Header variant="h2" description="Sends past job and cost figures to Datadog. Before running, turn on historical ingestion in Datadog for each idea.* metric.">History backfill</Header>}>
        <SpaceBetween size="l">
            <Checkbox ariaLabel="Dry run" checked={dryRun} description="Count what would be sent, without sending it." onChange={e => setDryRun(e.detail.checked)}>Dry run</Checkbox>
            <ColumnLayout columns={canJobs && canCost ? 2 : 1} minColumnWidth={320}>
                {canJobs && block('jobs', 'Job history', <SpaceBetween direction="horizontal" size="m">
                    {/* each field carries a one-line description, as Trailing days does, so the two blocks' buttons and results line up */}
                    <FormField label="Start date" description="UTC."><DatePicker value={start} onChange={e => setStart(e.detail.value)}/></FormField>
                    <FormField label="End date" description="UTC, inclusive."><DatePicker value={end} onChange={e => setEnd(e.detail.value)}/></FormField>
                </SpaceBetween>, validJobs)}
                {canCost && block('cost', 'Cost history', <FormField label="Trailing days" description="Full days before today, up to 15 months.">
                    <div className="backfill-days"><Input ariaLabel="Trailing days" type="number" value={days} onChange={e => setDays(e.detail.value)}/></div>
                </FormField>, validCost)}
            </ColumnLayout>
        </SpaceBetween>
    </Container></div>;
}

export default MetricsHistorySettings;
