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

import {buildBudgetUsage} from '../../components/job-budget-usage';
import React, {Component, RefObject} from "react";

import IdeaListView, {IdeaListViewColumn} from "../../components/list-view";
import {TableProps} from "../../ui";
import {DeleteJobRequest, DeleteJobResult, SocaFilter, SocaJob, SocaUserInputParamMetadata} from "../../client/data-model"
import {AppContext} from "../../common";
import {SchedulerAdminClient, SchedulerClient} from "../../client"
import IdeaSplitPanel from "../../components/split-panel";
import {Alert, Box, Button, ColumnLayout, ExpandableSection, formatMoney, Mono, SpaceBetween, StatusIndicator, Table, Tabs, useMedia, usePhone} from "../../ui";
import "./hpc.css";
import {KeyValue, KeyValueGroup} from "../../components/key-value";
import IdeaConfirm from "../../components/modals";
import Utils from "../../common/utils";
import {formatDateTime} from "../../common/dates";
import {
    diagnoseJobFailure, displayJobId, formatDurationMinutes, formatProvisioningAttempt, getJobWaitingSignals, isArrayJobId, jobCostSoFar, jobRun, noCostHint,
    JobElapsedState, jobFailureNextStep, JobRates, JobUtils, readJobRates, withListJobRates
} from "./hpc-utils";
import {JobSelectionBar} from "./job-selection-bar";
import {DateCell, formatColumnMoney} from "./hpc-cells";
import {JobLogPreview} from "./job-log-preview";
import {NoSchedulerState} from "./no-scheduler-state";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";

/** Second line under the status of a job that has not started: how long it has waited, the attempt
 * and any queue limit holding it. Renders nothing once the job is running. */
export function JobWaitingSignals(props: { job: SocaJob, now?: Date }) {
    const signals = getJobWaitingSignals(props.job, (props.now) ? props.now : new Date())
    if (signals.length === 0) {
        return null
    }
    return <div className="hpc-state-line mono">{signals.join(' \u00b7 ')}</div>
}

/** The status a person reads, on screen and in a CSV export. */
export function jobStatusLabel(job: SocaJob): string {
    const disposition = job.disposition ?? (job.start_time ? (job.exit_status ? 'failed' : 'ran') : 'deleted')
    const failed = job.exit_status ? `Failed (exit ${job.exit_status})` : 'Failed'
    return job.state === 'finished' ? (disposition === 'ran' ? 'Finished' : disposition === 'failed' ? failed : disposition[0].toUpperCase() + disposition.slice(1))
        : job.state === 'held' ? 'Held'
        : job.state === 'running' || job.state === 'subjob_begun' ? 'Running'
        : job.state === 'exit' ? (job.exit_status ? failed : 'Finishing')
        : job.params?.compute_stack === 'tbd' ? 'Queued' : 'Provisioning'
}

/** PBS reports a running array's subjobs as one array_state_count string ("Queued:12 Running:48
 * Exiting:0 Expired:140"). SocaJob does not carry it yet; it is read here once the server passes it on. */
export type ArrayJob = SocaJob & {array_state_count?: string}

export interface ArrayCounts {
    done: number
    failed: number
    running: number
    queued: number
}

const SUBJOB_DONE = ['finished', 'exit', 'subjob_expired']

/** How many of an array's subjobs are done, failed, running and queued: from the finished array's
 * subjob outcomes, else from PBS's live counts. Null for a job that is not an array, or with no counts. */
export function arrayCounts(job: ArrayJob): ArrayCounts | null {
    if (!job.job_id?.endsWith('[]')) {
        return null
    }
    if (job.subjobs && job.subjobs.length > 0) {
        const counts: ArrayCounts = {done: 0, failed: 0, running: 0, queued: 0}
        for (const subjob of job.subjobs) {
            if (subjob.terminated || (subjob.exit_status != null && subjob.exit_status !== 0)) counts.failed++
            else if (SUBJOB_DONE.includes(subjob.state ?? '')) counts.done++
            else if (subjob.state === 'running' || subjob.state === 'subjob_begun') counts.running++
            else counts.queued++
        }
        return counts
    }
    if (job.array_state_count) {
        const count = (key: string) => Number(job.array_state_count!.match(new RegExp(`\\b${key}:(\\d+)`))?.[1] ?? 0)
        return {done: count('Expired'), failed: 0, running: count('Running') + count('Exiting'), queued: count('Queued') + count('Held') + count('Waiting')}
    }
    return null
}

const ARRAY_PARTS: (keyof ArrayCounts)[] = ['done', 'failed', 'running', 'queued']

/** One bar for the whole array, segment per state, with the counts in words under it. */
export function ArrayProgress({counts}: {counts: ArrayCounts}) {
    const parts = ARRAY_PARTS.filter(part => counts[part] > 0)
    // an array with nothing started yet draws no track: an empty bar reads as a finished one
    const started = counts.done + counts.failed + counts.running > 0
    return <div>
        {started && <div className="hpc-bar" aria-hidden="true">
            {parts.map(part => <span key={part} className={`hpc-bar__${part}`} style={{flex: counts[part]}}/>)}
        </div>}
        <div className="hpc-state-line mono">{parts.map(part => `${counts[part]} ${part}`).join(' \u00b7 ')}</div>
    </div>
}

const ELAPSED_BAR: { [k in JobElapsedState]?: string } = {
    'within-limit': 'hpc-bar__elapsed',
    'near-limit': 'hpc-bar__elapsed hpc-bar__elapsed--warn',
    'over-limit': 'hpc-bar__elapsed hpc-bar__elapsed--over'
}

/** Run time against the requested walltime, as a bar and in words. */
function WalltimeProgress({job, now}: {job: SocaJob, now: Date}) {
    const jobUtil = new JobUtils(job)
    const elapsed = jobUtil.getElapsedSummary(now)
    const seconds = jobUtil.getElapsedSeconds(now)
    const requested = jobUtil.getRequestedWalltimeSeconds()
    const bar = ELAPSED_BAR[elapsed.state]
    return <div>
        {bar && seconds != null && requested != null && <div className="hpc-bar" aria-hidden="true">
            <span className={bar} style={{width: `${Math.min(100, 100 * seconds / requested)}%`}}/>
        </div>}
        <div className="hpc-state-line mono">{elapsed.text}</div>
    </div>
}

/** A job's status: the words, its progress, the reason it is held or failed and what it is waiting on.
 * The next step after a failure is a paragraph, so it shows in the job's detail only (detail). */
export function JobStatus({job, now, detail}: {job: SocaJob, now?: Date, detail?: boolean}) {
    const clock = now ?? new Date()
    const label = jobStatusLabel(job)
    // held is waiting on someone (a budget, an admin, a fix), not broken, so amber
    const type = label.startsWith('Failed') ? 'error'
        : label === 'Held' ? 'warning'
        : label === 'Deleted' ? 'stopped' : label === 'Finished' || label === 'Running' ? 'success' : 'pending'
    const counts = arrayCounts(job)
    const reason = job.status_reason || job.error_message
    // in a table row the wait rides on the status line and the reason keeps to one line (the full text is its
    // title and the job's detail), so rows keep one height; the detail shows everything
    const waiting = detail ? '' : getJobWaitingSignals(job, clock).join(' \u00b7 ')
    return <div className={detail ? 'hpc-status' : 'hpc-status hpc-status--row'}>
        <div className="hpc-status__line">
            <StatusIndicator type={type}>{label}</StatusIndicator>
            {waiting && <span className="hpc-status__wait mono" title={waiting}>{waiting}</span>}
        </div>
        {counts ? <ArrayProgress counts={counts}/> : label === 'Running' && <WalltimeProgress job={job} now={clock}/>}
        {reason && <div className={label === 'Held' ? 'hpc-status__reason hpc-status__reason--held' : 'hpc-status__reason'} title={detail ? undefined : reason}>{reason}</div>}
        {detail && label.startsWith('Failed') && jobFailureNextStep(job) && <div className="hpc-status__reason">{jobFailureNextStep(job)}</div>}
        {detail && <JobWaitingSignals job={job} now={clock}/>}
    </div>
}

/** A job held after its last provisioning attempt never starts on its own: Delete sits on its row.
 * An owner's or an administrator's hold carries no such reason and is not offered it. */
export function isHeldAfterLastAttempt(job: SocaJob): boolean {
    return job.state === 'held' && job.reason_class === 'retries_exhausted'
}

/** The scheduler's next step for such a job; the row's reason is cut to one line, so it rides beside Delete. */
export const HELD_JOB_NEXT_STEP = 'Delete this job and resubmit with changes, or contact an administrator.'

/** Delete on the row of a job held after its last attempt; the click opens the usual delete confirmation. */
export function HeldJobDelete({job, onDelete}: {job: SocaJob, onDelete: (job: SocaJob) => void}) {
    // the row or card selects on click: this one only opens the confirmation
    return <div className="hpc-status__action" onClick={event => event.stopPropagation()}>
        <Button onClick={() => onDelete(job)} ariaLabel={`Delete job ${displayJobId(job.job_id ?? '')}`}>Delete</Button>
        <span className="hpc-status__next">{HELD_JOB_NEXT_STEP}</span>
    </div>
}

/** What a job asked for: array size, nodes and instance types. */
export function jobShape(job: SocaJob): string {
    const types = job.params?.instance_types?.join('+')
    const nodes = job.params?.nodes
    const counts = arrayCounts(job)
    const size = counts ? counts.done + counts.failed + counts.running + counts.queued : 0
    return [
        isArrayJobId(job.job_id) ? (size > 0 ? `array of ${size}` : 'array') : '',
        types ? (nodes ? `${nodes} \u00d7 ${types}` : types) : ''
    ].filter(Boolean).join(' \u00b7 ')
}

/** The one mono line under a job's name: its id, then what it asked for ("31211 \u00b7 1 \u00d7 r8i.4xlarge"). */
export function jobMetaLine(job: SocaJob): string {
    return [displayJobId(job.job_id), jobShape(job)].filter(Boolean).join(' \u00b7 ')
}

export function JobName({job}: {job: SocaJob}) {
    const meta = jobMetaLine(job)
    return <div>
        <div className="hpc-job-name">{job.name}</div>
        {meta && <div className="hpc-job-meta mono">{meta.split(' \u00b7 ').map((part, index) => <React.Fragment key={index}>{index > 0 && ' \u00b7 '}<span>{part}</span></React.Fragment>)}</div>}
    </div>
}

const NO_COMPLETED_JOBS = 'No completed jobs in this date range. Older jobs may still be here: widen the range above.'
const NO_ADMIN_COMPLETED_JOBS = 'No jobs finished in this date range. Widen the range above to see older ones.'

/** Empty state for the all-users Active jobs table. */
export function AdminActiveJobsEmpty({navigate}: {navigate: (path: string) => void}) {
    return <Box textAlign="center" color="inherit">
        <SpaceBetween size="s">
            <Box variant="p" color="inherit">No jobs are queued or running.</Box>
            <Button onClick={() => navigate('/soca/queues')}>View queues</Button>
        </SpaceBetween>
    </Box>
}

/** Empty state for the user's Active jobs table: one line and the two ways to start a job. */
export function ActiveJobsEmpty({navigate}: {navigate: (path: string) => void}) {
    return <Box textAlign="center" color="inherit">
        <SpaceBetween size="s">
            <Box variant="p" color="inherit">You have no active jobs.</Box>
            <SpaceBetween direction="horizontal" size="xs" alignItems="center">
                <Button onClick={() => navigate('/soca/jobs/submit-job')}>Submit job</Button>
                {/* the page header already carries the copper Write script */}
                <Button onClick={() => navigate('/home/script-workbench')}>Write script</Button>
            </SpaceBetween>
        </SpaceBetween>
    </Box>
}

/** The delete confirmation names the job and says what deleting does to it in its current state. */
export function deleteJobMessage(job: SocaJob | null) {
    if (!job) return null
    const running = new JobUtils(job).isRunning()
    return <>
        Delete <Box variant="strong">{job.name}</Box> (<Mono>{displayJobId(job.job_id ?? '')}</Mono>)?{' '}
        {running ? 'It is running: deleting stops it, and output it has not yet written to storage is lost.'
            : Utils.isEmpty(job.start_time) ? 'It has not started: deleting removes it from the queue.'
            : 'Deleting stops it, and output it has not yet written to storage is lost.'} This cannot be undone.
    </>
}

export function JobBudgetImpact({job}: {job: SocaJob}) {
    if (!job.estimated_bom_cost || job.estimated_bom_cost.price_unavailable) {
        return <Box>Price not available</Box>
    }
    return buildBudgetUsage(job.estimated_budget_usage!, job.end_time)
}

const runtimeSeconds = (job: SocaJob, now: Date = new Date()) => new JobUtils(job).getElapsedSeconds(now)
// spend is the line items. total subtracts a hypothetical reserved-instance discount on older records.
const costOf = (job: SocaJob) => job.estimated_bom_cost && !job.estimated_bom_cost.price_unavailable ? job.estimated_bom_cost.line_items_total : undefined

const COST_SO_FAR_HINT = 'Estimate: time running \u00d7 nodes \u00d7 the hourly rate of this instance type'

/** A running job's cost so far, as an estimate. A dash before it starts or when nothing prices its type. */
export function JobCostSoFar({job, rates, now}: {job: SocaJob, rates?: JobRates, now?: Date}) {
    const cost = rates ? jobCostSoFar(job, rates, now) : null
    if (cost == null) {
        const running = new JobUtils(job).isRunning()
        return <span className="mono hpc-cost-none" title={running ? noCostHint(job.params?.spot) : 'Not started'}>{'\u2013'}</span>
    }
    return <span className="mono hpc-money" title={COST_SO_FAR_HINT}>{cost < 0.005 ? '< $0.01' : `\u2248 ${formatColumnMoney(cost)}`}</span>
}

/** "Cost so far" in the mono uppercase header, with the cell padding: one line, never "Cost so / far". */
export const COST_SO_FAR_MIN_WIDTH = 118

export function JobCosts({job, rates}: {job: SocaJob, rates?: JobRates}) {
    const cost = job.estimated_bom_cost
    // the scheduler prices a job once, when it finishes; until then the figure is an estimate so far
    const utils = new JobUtils(job)
    if (utils.isRunning() || (!cost && !utils.isTerminal())) {
        const soFar = rates ? jobCostSoFar(job, rates) : null
        return <SpaceBetween size="s">
            {soFar != null && <div className="hpc-cost-total">
                <span>Cost so far</span>
                <span className="mono hpc-money">{`\u2248 ${formatMoney(soFar)}`}</span>
            </div>}
            <Box variant="small" color="text-body-secondary">
                {soFar != null ? `${COST_SO_FAR_HINT}. ` : ''}The job's own estimate is worked out when it finishes, from its measured run time.
            </Box>
        </SpaceBetween>
    }
    const columns: TableProps.ColumnDefinition<NonNullable<NonNullable<SocaJob['estimated_bom_cost']>['line_items']>[number]>[] = [
        {id: 'title', header: 'Item', cell: item => item.title},
        {id: 'qty', header: 'Quantity', align: 'end', cell: item => item.quantity == null ? '\u2013' : Number(item.quantity.toFixed(2))},
        {id: 'unit', header: 'Unit', cell: item => item.unit},
        {id: 'unit-price', header: 'Unit price', align: 'end', cell: item => Utils.getFormattedAmount(item.unit_price)},
        {id: 'total-price', header: 'Total', align: 'end', cell: item => Utils.getFormattedAmount(item.total_price)}
    ]
    return <SpaceBetween size="m">
        <Table items={cost?.line_items ?? []} columnDefinitions={columns} variant="embedded"/>
        <div className="hpc-cost-total">
            <span>Cost</span>
            <span className="mono hpc-money">{!cost || cost.price_unavailable ? 'Price not available' : Utils.getFormattedAmount(cost.line_items_total)}</span>
        </div>
    </SpaceBetween>
}

/** What the scheduler can order across every job. Job id sorts as text there (1000 before 999), and
 * status, runtime, cost and exit status are not sortable fields. */
export const JOB_SERVER_SORT = {
    columns: {name: 'name', owner: 'owner', queue: 'queue', project: 'project', 'queued-on': 'queue_time'},
    defaultColumn: 'queued-on',
    defaultDescending: true
}

/** Columns shared by every jobs view. The id also leads the line under the name, so its own column
 * starts hidden (column preferences bring it back). dropOrder: what steps aside first when the table is
 * wider than its box, so no column sits cut to a letter under the sticky cost column. */
export const JOB_TABLE_COLUMN_DEFINITIONS: IdeaListViewColumn<SocaJob>[] = [
    {id: 'id', header: 'Job ID', hiddenByDefault: true, cell: job => <Mono>{displayJobId(job.job_id)}</Mono>, exportValue: job => job.job_id ?? ''},
    {id: 'name', header: 'Name', cell: job => <JobName job={job}/>, exportValue: job => String(job.name ?? ''), isRowHeader: true, grow: false},
    // the status's elapsed line ("3 hr 44 min of 48 hr requested") stays on one line, and the name takes no spare width:
    // a grown name column sat half empty while the status wrapped beside it
    {id: 'status', header: 'Status', minWidth: 260, cardSpan: 'full', cell: job => <JobStatus job={job}/>, exportValue: jobStatusLabel},
    {id: 'owner', header: 'Owner', dropOrder: 5, cell: job => job.owner},
    {id: 'queue', header: 'Queue', dropOrder: 4, cell: job => <Mono>{job.queue}</Mono>, exportValue: job => job.queue ?? ''},
    {id: 'project', header: 'Project', dropOrder: 1, cell: job => job.project},
    {id: 'queued-on', header: 'Submitted', dropOrder: 3, cell: job => <DateCell value={job.queue_time}/>, exportValue: job => job.queue_time ?? ''},
    {
        id: 'runtime',
        header: 'Runtime',
        dropOrder: 2,
        align: 'end',
        cell: job => {
            const seconds = runtimeSeconds(job)
            return seconds == null ? '\u2013' : formatDurationMinutes(seconds)
        }
    }
]

/** The columns a narrower screen drops first, least useful first, so money stays in view. Active jobs
 * show their wait or run time under the status, which makes Submitted the cheapest to lose. */
const DROP_ORDER: Record<string, string[]> = {active: ['project', 'queued-on', 'queue'], completed: ['project', 'runtime', 'queue']}

/** How many of DROP_ORDER a screen hides by default: the all-users views carry Owner too. Column
 * preferences still bring any of them back. */
export function droppedColumns(type: string, scope: string, width: 'narrow' | 'medium' | 'wide'): string[] {
    const count = width === 'narrow' ? (scope === 'admin' || type === 'completed' ? 3 : 2) : width === 'medium' && scope === 'admin' ? 1 : 0
    return DROP_ORDER[type === 'completed' ? 'completed' : 'active'].slice(0, count)
}

/** The width band jobColumns is picked for: under 1280px, under 1600px, wider. */
export function useJobsWidth(): 'narrow' | 'medium' | 'wide' {
    const narrow = useMedia('(max-width: 1279px)')
    const medium = useMedia('(max-width: 1599px)')
    return narrow ? 'narrow' : medium ? 'medium' : 'wide'
}

/** Completed views add cost estimate and exit status. Active views show a cost-so-far estimate and the
 * age of each job; their run time is already under the status, so that column starts hidden.
 * hidden: column ids that start hidden on this screen (droppedColumns). */
export function jobColumns(type: string, rates?: JobRates, hidden: string[] = [], onDelete?: (job: SocaJob) => void): IdeaListViewColumn<SocaJob>[] {
    const hide = (columns: IdeaListViewColumn<SocaJob>[]) => columns.map(column => hidden.includes(column.id as string) ? {...column, hiddenByDefault: true} : column)
    if (type !== 'completed') {
        return hide([
            ...JOB_TABLE_COLUMN_DEFINITIONS.map(column => column.id === 'runtime' ? {...column, hiddenByDefault: true}
                : column.id === 'queued-on' ? {...column, cell: (job: SocaJob) => <DateCell value={job.queue_time} relative={true}/>}
                : column.id === 'status' && onDelete ? {...column, cell: (job: SocaJob) => <>
                    {column.cell(job)}
                    {isHeldAfterLastAttempt(job) && <HeldJobDelete job={job} onDelete={onDelete}/>}
                </>} : column),
            {
                id: 'cost',
                header: 'Cost so far',
                // room for the header on one line: "Cost so far" broke as "Cost / so far" at 820
                minWidth: COST_SO_FAR_MIN_WIDTH,
                align: 'end',
                cell: job => <JobCostSoFar job={job} rates={rates}/>,
                exportValue: job => {
                    const cost = rates ? jobCostSoFar(job, rates) : null
                    return cost == null ? '' : cost.toFixed(2)
                }
            }
        ])
    }
    return hide([
        // a finished job's cost matters more than when it was submitted: Submitted steps aside on a narrow table
        ...JOB_TABLE_COLUMN_DEFINITIONS.map(column => column.id === 'queued-on' ? {...column, hideBelow: 880} : column),
        {
            id: 'cost',
            // a finished job's figure is its cost; a running one's is "Cost so far"
            header: 'Cost',
            align: 'end',
            cell: job => costOf(job) ? <span className="mono hpc-money">{`\u2248 ${formatColumnMoney(costOf(job)!.amount ?? 0)}`}</span> : <span className="mono hpc-cost-none">{'\u2013'}</span>,
            exportValue: job => costOf(job) ? (costOf(job)!.amount ?? 0).toFixed(2) : ''
        },
        {id: 'exit_code', header: 'Exit status', align: 'end', hiddenByDefault: true, cell: job => job.exit_status ?? '\u2013', exportValue: job => job.exit_status == null ? '' : String(job.exit_status)}
    ])
}

// the Nodes table says "On-demand" and "Spot": the execution hosts say it the same way
const CAPACITY_LABELS: Record<string, string> = {'on-demand': 'On-demand', 'spot': 'Spot'}
const TENANCY_LABELS: Record<string, string> = {'default': 'Shared', 'dedicated': 'Dedicated', 'host': 'Dedicated host'}

/** On a phone each job is a card: the name over one mono line (id and shape), the status across the
 * card, then queue (with owner on the all-users views) and cost. */
export function jobCardColumns(scope: string): string[] {
    return scope === 'admin' ? ['name', '', 'status', 'owner', 'queue', 'cost'] : ['name', '', 'status', 'queue', 'cost']
}

/** Owner is hidden by default on a user's own jobs (it is always them) but stays in the column preferences. */
export const MY_JOBS_PREFERENCES_KEY = 'my-jobs'

export function hideOwnerByDefault() {
    // ponytail: seeds IdeaTable's stored column preference because the table has no default-hidden prop;
    // replace with that prop if one is added to components/table.
    const storage = AppContext.get().localStorage()
    const key = `${MY_JOBS_PREFERENCES_KEY}-table-columns`
    if (storage.getItem(key) == null) {
        // carry over the columns chosen under the key this view used before, owner hidden
        let previous = {}
        try {
            previous = JSON.parse(storage.getItem('hpc-jobs-table-columns') ?? '{}') ?? {}
        } catch {
            previous = {}
        }
        storage.setItem(key, JSON.stringify({...previous, owner: false}))
        const pageSize = storage.getItem('hpc-jobs-table-pageSize')
        if (pageSize != null && storage.getItem(`${MY_JOBS_PREFERENCES_KEY}-table-pageSize`) == null) {
            storage.setItem(`${MY_JOBS_PREFERENCES_KEY}-table-pageSize`, pageSize)
        }
    }
}

export interface JobInfoProps {
    job: SocaJob
    now?: Date  // fixed clock for tests; defaults to the browser clock
    canOpenFiles?: boolean
    onOpenInFiles?: (folder: string) => void
    onWatchFullLog?: (file: string) => void
}

/** Job Info tab of the job split panel. Metadata is already on the client in the job listing
 * response; when the signed-in user owns the job, log previews tail the recorded error/output files. */
export function JobInfo(props: JobInfoProps) {
    const job = props.job
    const now = (props.now) ? props.now : new Date()
    const jobUtil = new JobUtils(job)
    const diagnosis = diagnoseJobFailure(job)
    const isFailed = jobStatusLabel(job).startsWith('Failed') || job.disposition === 'failed'
    // ids, times and durations are figures: the mono face (DESIGN type rules); an empty one keeps the dash
    const mono = (value: any) => Utils.isEmpty(value) ? undefined : <Mono>{value}</Mono>
    const date = (value?: string) => {
        const parsed = value ? new Date(value) : undefined
        return parsed && !Number.isNaN(parsed.getTime()) ? mono(formatDateTime(parsed)) : undefined
    }
    const logPreview =
        props.canOpenFiles && (job.error_path || job.output_path || job.working_directory) ? (
            <JobLogPreview
                key={`${job.job_id ?? ''}:${job.error_path ?? ''}:${job.output_path ?? ''}`}
                errorPath={job.error_path}
                outputPath={job.output_path}
                workingDirectory={job.working_directory}
                autoLoad={isFailed}
                onOpenInFiles={props.onOpenInFiles}
                onWatchFullLog={props.onWatchFullLog}
            />
        ) : null
    return (
        <SpaceBetween size="m">
        {isFailed && diagnosis && (
            <Alert type="error" header={diagnosis.headline}>
                {diagnosis.detail}
            </Alert>
        )}
        {isFailed && logPreview}
        <ColumnLayout columns={3} variant="text-grid">
            {/* the status carries the run time against the walltime, so no second elapsed row */}
            <KeyValue title="Status" type="react-node" value={<JobStatus job={job} now={now} detail={true}/>}/>
            <KeyValue title="Job ID" type="react-node" value={mono(job.job_id)}/>
            <KeyValue title="Queue" type="react-node" value={mono(job.queue)}/>
            <KeyValue title="Name" value={job.name}/>
            <KeyValue title="Project" value={job.project}/>
            <KeyValue title="Owner" value={job.owner}/>
            <KeyValue title="Queue Time" type="react-node" value={date(job.queue_time)}/>
            <KeyValue title="Provisioning Time" type="react-node" value={date(job.provisioning_time)}/>
            <KeyValue title="Start Time" type="react-node" value={date(job.start_time)}/>
            <KeyValue title="End Time" type="react-node" value={date(job.end_time)}/>
            <KeyValue title="Exit Status" type="react-node" value={mono(job.exit_status == null ? undefined : String(job.exit_status))}/>
            <KeyValue title="Queued For" type="react-node" value={mono(formatDurationMinutes(jobUtil.getQueuedSeconds(now)))}/>
            <KeyValue title="Requested Walltime" type="react-node" value={mono(job.params?.walltime)}/>
            {/* a job that never started has no run time; 0 seconds would read as "less than 1 min" */}
            <KeyValue title="Total Time" type="react-node"
                      value={mono(Utils.isEmpty(job.start_time) ? '-' : formatDurationMinutes(jobUtil.getTotalTimeSeconds()))}/>
            {job.job_script_path && <KeyValue title="Script" type="react-node" value={mono(job.job_script_path)}/>}
            {job.working_directory && <KeyValue title="Working Folder" type="react-node" value={mono(job.working_directory)}/>}
            {job.scratch_removed_at && <KeyValue title="Scratch Folder" type="react-node" value={
                <StatusIndicator type="info">Removed by scratch cleanup on {new Date(job.scratch_removed_at).toLocaleString()}</StatusIndicator>
            }/>}
            {/* the status above already shows the reason, or the error when there is no reason */}
            {Utils.isNotEmpty(job.error_message) && Utils.isNotEmpty(job.status_reason) && job.error_message !== job.status_reason &&
                <KeyValue title="Error Message" type="react-node" value={
                    <StatusIndicator type="error">{job.error_message}</StatusIndicator>
                }/>}
        </ColumnLayout>
        {!isFailed && logPreview}
        <ExpandableSection headerText="Technical details">
            <ColumnLayout columns={3} variant="text-grid">
                <KeyValue title="Job Group" value={job.job_group} clipboard={true}/>
                <KeyValue title="Queue Type" value={job.queue_type}/>
                <KeyValue title="Scaling Mode" value={job.scaling_mode}/>
                {job.provisioning_attempt != null &&
                    <KeyValue title="Provisioning Attempt"
                              value={formatProvisioningAttempt(job.provisioning_attempt, job.max_provisioning_attempts, job.state === 'held')}/>}
                {job.disposition && <KeyValue title="Disposition" value={job.disposition}/>}
                {job.reason_class && <KeyValue title="Reason Class" value={job.reason_class}/>}
                {job.scratch_partly_removed_at && !job.scratch_removed_at && <KeyValue title="Scratch Folder" type="react-node" value={
                <StatusIndicator type="warning">Partly removed by scratch cleanup on {new Date(job.scratch_partly_removed_at).toLocaleString()}</StatusIndicator>
            }/>}
            {job.state !== 'held' && <KeyValue title="Comment" value={job.comment} clipboard={true}/>}
            </ColumnLayout>
        </ExpandableSection>
        </SpaceBetween>
    )
}

export interface JobsProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
    type: string  // active, completed
    scope: string // user, admin
    phone?: boolean
    // the width band the default columns are picked for (useJobsWidth)
    width?: 'narrow' | 'medium' | 'wide'
}

export interface JobsState {
    splitPanelOpen: boolean
    jobSelected: boolean
    // hourly rates by instance type, from recent finished jobs, for the cost-so-far estimate
    rates?: JobRates
    queueNames: string[]
    projectNames: string[]
}

class Jobs extends Component<JobsProps, JobsState> {

    listing: RefObject<IdeaListView | null>
    deleteJobConfirmModal: RefObject<IdeaConfirm | null>
    // the listing clears its selection on every fetch, so the selected job id is
    // tracked here and re-applied against the refreshed listing
    selectedJobId: string | null = null
    linkedJobId: string | null = null

    constructor(props: JobsProps) {
        super(props);
        this.listing = React.createRef()
        this.deleteJobConfirmModal = React.createRef()
        // ?job_id= opens one job, active or finished: reports and the nodes page link here
        this.linkedJobId = props.searchParams?.get('job_id') ?? null
        this.selectedJobId = this.linkedJobId
        if (props.scope === 'user') {
            hideOwnerByDefault()
        }
        this.state = {
            splitPanelOpen: !!this.linkedJobId,
            jobSelected: !!this.linkedJobId,
            queueNames: [],
            projectNames: []
        }
    }

    isSchedulerDeployed(): boolean {
        try {
            return AppContext.get().getClusterSettingsService().isSchedulerDeployed() !== false
        } catch {
            return true
        }
    }

    isAnalyticsDeployed(): boolean {
        try {
            return AppContext.get().getClusterSettingsService().isAnalyticsDeployed() !== false
        } catch {
            return true
        }
    }

    componentDidMount() {
        if (!this.isSchedulerDeployed()) {
            return
        }
        if (this.isActiveJobs()) {
            this.loadRates()
        }
        this.loadFilterOptions()
    }

    /** Populate Queue and Project filter choices from cluster metadata; failures fall back to values seen in rows. */
    loadFilterOptions() {
        try {
            const projectsClient = AppContext.get().client().projects()
            if (this.props.scope === 'user') {
                Promise.resolve(projectsClient.getUserProjects({})).then(res => {
                    const names = (res?.projects ?? [])
                        .map(p => p.name)
                        .filter((n): n is string => typeof n === 'string' && n.length > 0)
                    if (names.length > 0) {
                        this.mergeFilterNames([], names)
                    }
                }).catch(() => undefined)
            } else {
                Promise.resolve(projectsClient.listProjects({paginator: {page_size: 100}})).then(res => {
                    const names = (res?.listing ?? [])
                        .map(p => p.name)
                        .filter((n): n is string => typeof n === 'string' && n.length > 0)
                    if (names.length > 0) {
                        this.mergeFilterNames([], names)
                    }
                }).catch(() => undefined)
            }
        } catch {
            // ignore when projects client is unmocked in lightweight unit tests
        }
        try {
            if (this.props.scope === 'admin') {
                Promise.resolve(this.schedulerAdmin().listQueueProfiles({})).then(res => {
                    const queues: string[] = []
                    for (const profile of (res?.listing ?? [])) {
                        for (const q of (profile.queues ?? [])) {
                            if (q) queues.push(q)
                        }
                    }
                    if (queues.length > 0) {
                        this.mergeFilterNames(queues, [])
                    }
                }).catch(() => undefined)
            } else {
                Promise.resolve(this.scheduler().listQueues({})).then(res => {
                    const queues = (res?.listing ?? [])
                        .map(q => q.name)
                        .filter((n): n is string => typeof n === 'string' && n.length > 0)
                    if (queues.length > 0) {
                        this.mergeFilterNames(queues, [])
                    }
                }).catch(() => undefined)
            }
        } catch {
            // ignore when queues are unmocked in lightweight unit tests
        }
    }

    mergeFilterNames(queues: string[], projects: string[]) {
        const nextQueues = Array.from(new Set([...this.state.queueNames, ...queues])).sort()
        const nextProjects = Array.from(new Set([...this.state.projectNames, ...projects])).sort()
        if (nextQueues.length !== this.state.queueNames.length || nextProjects.length !== this.state.projectNames.length) {
            this.setState({queueNames: nextQueues, projectNames: nextProjects})
        }
    }

    buildSelectFilters(): SocaUserInputParamMetadata[] {
        const stateFilter: SocaUserInputParamMetadata = this.isActiveJobs()
            ? {
                name: 'state',
                title: 'State',
                choices: [
                    {title: 'All states', value: ''},
                    {title: 'Running', value: 'running'},
                    {title: 'Provisioning', value: 'provisioning'},
                    {title: 'Queued', value: 'queued'},
                    {title: 'Held', value: 'held'},
                ]
            }
            : {
                name: 'disposition',
                title: 'Outcome',
                choices: [
                    {title: 'All outcomes', value: ''},
                    {title: 'Finished', value: 'ran'},
                    {title: 'Failed', value: 'failed'},
                    {title: 'Held', value: 'held'},
                    {title: 'Deleted', value: 'deleted'},
                ]
            }
        const filters: SocaUserInputParamMetadata[] = [
            stateFilter,
            {
                name: 'queue',
                title: 'Queue',
                choices: [
                    {title: 'All queues', value: ''},
                    ...this.state.queueNames.map(q => ({title: q, value: q}))
                ]
            },
            {
                name: 'project',
                title: 'Project',
                choices: [
                    {title: 'All projects', value: ''},
                    ...this.state.projectNames.map(p => ({title: p, value: p}))
                ]
            }
        ]
        return filters
    }

    runAgain(job: SocaJob, recoveryAction?: 'raise-memory' | 'raise-walltime') {
        if (!job.job_script_path) {
            return
        }
        const params = new URLSearchParams()
        params.set('file', job.job_script_path)
        if (recoveryAction) {
            params.set('suggest', recoveryAction)
        }
        if (job.job_id) {
            params.set('from_job', displayJobId(job.job_id))
        }
        if (job.queue_time) {
            params.set('submitted_at', String(job.queue_time))
        }
        this.props.navigate(`/home/script-workbench?${params.toString()}`)
    }

    /** Rates for the cost-so-far estimate, read back from the last month of finished jobs: the same
     * listing the completed view reads. A type with none takes its list price. */
    loadRates() {
        const request = {
            filters: [],
            paginator: {start: 0, page_size: 200},
            sort_by: {key: 'queue_time', order: 'desc' as const},
            date_range: {key: 'queue_time', start: new Date(Date.now() - 31 * 86400e3).toISOString(), end: new Date().toISOString()}
        }
        const list = this.props.scope === 'admin' ? this.schedulerAdmin().listCompletedJobs(request) : this.scheduler().listCompletedJobs(request)
        list.then(result => readJobRates(result.listing ?? [])).catch(() => new Map() as JobRates).then(rates => this.setState({rates}, this.fillRates))
    }

    private listedJobs: SocaJob[] = []

    fillRates = () => {
        const rates = this.state.rates
        if (!rates) return
        withListJobRates(rates, this.listedJobs.map(jobRun)).then(filled => {
            if (filled !== rates) this.setState(state => state.rates === rates ? {rates: filled} : null)
        }).catch(() => undefined)
    }

    /** Active jobs as listed, with each type's rate looked up as it appears. */
    private priced = <R extends {listing?: SocaJob[]}>(result: R): R => {
        this.listedJobs = result.listing ?? []
        this.fillRates()
        return result
    }

    getDeleteJobConfirmModal(): IdeaConfirm {
        return this.deleteJobConfirmModal.current!
    }

    schedulerAdmin(): SchedulerAdminClient {
        return AppContext.get().client().schedulerAdmin()
    }

    scheduler(): SchedulerClient {
        return AppContext.get().client().scheduler()
    }

    getListing(): IdeaListView {
        return this.listing.current!
    }

    isSelected(): boolean {
        return this.state.jobSelected
    }

    getSelected(): SocaJob | null {
        if (this.getListing() == null) {
            return null
        }
        return this.getListing().getSelectedItem()
    }

    isActiveJobs(): boolean {
        return this.props.type === 'active'
    }

    isCompletedJobs(): boolean {
        return this.props.type === 'completed'
    }

    deleteSelectedJob() {
        // Scheduler.DeleteJob runs qdel as the job owner, which stops the job if
        // it is already running. Capture the id before the listing clears it.
        const jobId = this.getSelected()?.job_id
        if (Utils.isEmpty(jobId)) {
            return
        }
        const deleteJob = (request: DeleteJobRequest): Promise<DeleteJobResult> => {
            if (this.props.scope === 'admin') {
                return this.schedulerAdmin().deleteJob(request)
            } else {
                return this.scheduler().deleteJob(request)
            }
        }
        deleteJob({
            job_id: jobId
        }).then(() => {
            this.props.onFlashbarChange({
                items: [
                    {
                        type: 'info',
                        content: `Job ${displayJobId(jobId ?? '')} will be deleted shortly. If it was running, it is being stopped.`,
                        dismissible: true
                    }
                ]
            })
            this.getListing().fetchRecords()
        }).catch((error) => {
            this.props.onFlashbarChange({
                items: [
                    {
                        type: 'error',
                        content: error.message,
                        dismissible: true
                    }
                ]
            })
        })
    }

    /** Select the job, as a click on its row does, then ask to delete it. */
    confirmDeleteJob(job: SocaJob) {
        this.selectedJobId = job.job_id ?? null
        this.getListing().setSelectedItems([job], () => this.setState({jobSelected: true}, () => this.getDeleteJobConfirmModal().show()))
    }

    buildDeleteJobConfirmModal() {
        return (
            <IdeaConfirm ref={this.deleteJobConfirmModal}
                         title="Delete job"
                         confirmLabel="Delete job"
                         onConfirm={() => {
                             this.deleteSelectedJob()
                         }}>
                {deleteJobMessage(this.getSelected())}
            </IdeaConfirm>
        )
    }

    buildListing() {
        // a phone shows cards of its own fields, so only a desktop table drops columns
        const columnDefinitions = jobColumns(this.props.type, this.state.rates, this.props.phone ? [] : droppedColumns(this.props.type, this.props.scope, this.props.width ?? 'wide'),
            job => this.confirmDeleteJob(job))
        return (
            <IdeaListView
                ref={this.listing}
                empty={this.isCompletedJobs() ? <Box textAlign="center" color="inherit">{this.props.scope === 'user' ? NO_COMPLETED_JOBS : NO_ADMIN_COMPLETED_JOBS}</Box>
                    : this.props.scope === 'user' ? <ActiveJobsEmpty navigate={this.props.navigate}/> : <AdminActiveJobsEmpty navigate={this.props.navigate}/>}
                emptySearch={<Box textAlign="center" color="inherit">{this.isCompletedJobs() ? NO_COMPLETED_JOBS : 'No active jobs match your search.'}</Box>}
                preferencesKey={this.props.scope === 'user' ? MY_JOBS_PREFERENCES_KEY : 'hpc-jobs'}
                showPreferences={true}
                title={(this.isActiveJobs()) ? 'Active jobs' : 'Completed jobs'}
                description={this.props.scope === 'user' ? 'Jobs you submit with qsub show up here too.' : undefined}
                selectionType="single"
                // cost stays in view at the right edge while a narrow table scrolls
                stickyColumns={{last: 1}}
                cardColumns={jobCardColumns(this.props.scope)}
                enableExportToCsv={this.isCompletedJobs()}
                csvFilename={() => `completed_jobs_export_${new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').split('Z')[0]}.csv`}
                onExportAllRecords={this.isCompletedJobs() ? async () => {
                    try {
                        // Get current filters and date range, with fallbacks
                        // the export holds what the listing shows, including a job opened from a link
                        const filters = this.linkedJobId ? [{key: 'job_id', value: this.linkedJobId}] : (this.getListing()?.getFilters() || []);
                        const dateRange = this.linkedJobId ? undefined : this.getListing()?.getDateRange();

                        const requestParams = {
                            filters: filters,
                            paginator: {
                                start: 0,
                                page_size: 10000 // Maximum allowed by Elasticsearch/OpenSearch
                            },
                            sort_by: this.getListing()?.getSortBy(),
                            date_range: dateRange
                        };

                        // Fetch all completed jobs with current filters but no pagination limit
                        const result = this.props.scope === 'user'
                            ? await this.scheduler().listCompletedJobs(requestParams)
                            : await this.schedulerAdmin().listCompletedJobs(requestParams);

                        const records = result.listing || [];

                        const total = result.paginator?.total ?? records.length;
                        const range = this.getListing()?.getDateRangeLabel();

                        // Show the outcome after export
                        setTimeout(() => {
                            this.props.onFlashbarChange({
                                items: [
                                    total > records.length ? {
                                        content: `Exported ${records.length} of ${total} completed jobs from ${range}. Narrow the date range to export the rest.`,
                                        type: 'warning',
                                        dismissible: true
                                    } : {
                                        content: `Exported ${records.length} completed jobs from ${range}.`,
                                        type: 'success',
                                        dismissible: true
                                    }
                                ]
                            });
                        }, 500);

                        return records;
                    } catch (error) {
                        console.error('CSV Export error:', error);
                        const errorMessage = error instanceof Error ? error.message : String(error);
                        this.props.onFlashbarChange({
                            items: [
                                {
                                    content: `Failed to export CSV: ${errorMessage}`,
                                    type: 'error',
                                    dismissible: true
                                }
                            ]
                        });
                        throw error;
                    }
                } : undefined}
                // todo - commented until file picker UI is implemented in submit job form
                secondaryActionsDisabled={this.isCompletedJobs()}
                // on a phone the action rides in a bar at the bottom once a card is picked
                secondaryActions={this.props.phone || this.isCompletedJobs() ? [] : [
                    {
                        id: 'delete-job',
                        text: 'Delete job (stops it if running)',
                        disabled: !this.isSelected(),
                        onClick: () => {
                            this.getDeleteJobConfirmModal().show()
                        }
                    }
                ]}
                showPaginator={true}
                showLastRefreshed={true}
                // User Active jobs auto-refresh while the tab is visible (pauses when hidden) and can be toggled off;
                // never offered on all-users admin views where the read shares the scheduler lock.
                enableAutoRefresh={this.props.scope === 'user' && this.isActiveJobs()}
                autoRefreshDefault={this.props.scope === 'user' && this.isActiveJobs()}
                showFilters={this.isActiveJobs() || this.isAnalyticsDeployed()}
                filterType="select"
                selectFilters={this.buildSelectFilters()}
                filteringPlaceholder="Search by name, ID, queue, or project"
                showDateRange={this.isCompletedJobs() && this.isAnalyticsDeployed()}
                dateRange={{
                    type: 'relative',
                    amount: 1,
                    unit: "month"
                }}
                onDateRange={(dateRange) => {
                    return {
                        key: 'queue_time',
                        start: dateRange.start,
                        end: dateRange.end
                    }
                }}
                filters={[
                    {
                        key: 'any',
                        value: this.linkedJobId ?? undefined
                    }
                ]}
                onFilter={(filters) => {
                    const out: SocaFilter[] = []
                    for (const filter of filters) {
                        if (filter.key === '$all' || filter.key === 'any') {
                            const filterString = Utils.asString(filter.value).trim()
                            if (this.linkedJobId && filterString === this.linkedJobId) {
                                out.push({key: 'job_id', value: this.linkedJobId})
                                continue
                            }
                            this.linkedJobId = null
                            if (Utils.isEmpty(filterString)) {
                                continue
                            } else if (Utils.isPositiveInteger(filterString)) {
                                out.push({key: 'job_id', value: filterString})
                            } else {
                                const jobIds = filterString.split(',').map(jobId => jobId.trim()).filter(jobId => jobId.length > 0)
                                if (filterString.includes(',') && jobIds.length > 0 && jobIds.every(jobId => Utils.isPositiveInteger(jobId))) {
                                    out.push({key: 'job_id', value: jobIds})
                                } else {
                                    out.push({key: '$all', value: filterString})
                                }
                            }
                        } else if (Utils.isNotEmpty(filter.value)) {
                            this.linkedJobId = null
                            out.push({key: filter.key, value: filter.value})
                        }
                    }
                    return out
                }}
                onRefresh={() => {
                    this.selectedJobId = null
                    this.setState({
                        jobSelected: false
                    }, () => {
                        this.getListing().fetchRecords()
                    })
                }}
                onSelectionChange={() => {
                    this.selectedJobId = this.getSelected()?.job_id ?? null
                    this.setState({
                        splitPanelOpen: true,
                        jobSelected: true
                    })
                }}
                onRowClick={(event) => {
                    const job = event.detail.item
                    this.selectedJobId = job.job_id ?? null
                    this.getListing().setSelectedItems([job], () => {
                        this.setState({
                            splitPanelOpen: true,
                            jobSelected: true
                        })
                    })
                }}
                onRecordsFetched={(listing: SocaJob[]) => {
                    const queues = listing.map(j => j.queue).filter((q): q is string => Boolean(q))
                    const projects = listing.map(j => j.project).filter((p): p is string => Boolean(p))
                    if (queues.length > 0 || projects.length > 0) {
                        this.mergeFilterNames(queues, projects)
                    }
                    if (!this.state.jobSelected) {
                        return
                    }
                    const job = listing.find((job) => job.job_id === this.selectedJobId)
                    if (job) {
                        this.getListing().setSelectedItems([job], () => this.setState({jobSelected: true}))
                    } else {
                        this.selectedJobId = null
                        this.setState({
                            jobSelected: false,
                            splitPanelOpen: false
                        })
                    }
                }}
                onFetchRecords={() => {
                    if (this.props.scope === 'user') {
                        if (this.props.type === 'active') {
                            return this.scheduler().listActiveJobs({
                                filters: this.linkedJobId ? [{key: 'job_id', value: this.linkedJobId}] : this.getListing().getFilters(),
                                paginator: this.getListing().getPaginator(),
                                sort_by: this.getListing().getSortBy()
                            }).then(this.priced)
                        } else {
                            return this.scheduler().listCompletedJobs({
                                filters: this.linkedJobId ? [{key: 'job_id', value: this.linkedJobId}] : this.getListing().getFilters(),
                                paginator: this.getListing().getPaginator(),
                                sort_by: this.getListing().getSortBy(),
                                date_range: this.linkedJobId ? undefined : this.getListing().getDateRange()
                            })
                        }
                    } else {
                        if (this.props.type === 'active') {
                            return this.schedulerAdmin().listActiveJobs({
                                filters: this.linkedJobId ? [{key: 'job_id', value: this.linkedJobId}] : this.getListing().getFilters(),
                                paginator: this.getListing().getPaginator(),
                                sort_by: this.getListing().getSortBy()
                            }).then(this.priced)
                        } else {
                            return this.schedulerAdmin().listCompletedJobs({
                                filters: this.linkedJobId ? [{key: 'job_id', value: this.linkedJobId}] : this.getListing().getFilters(),
                                paginator: this.getListing().getPaginator(),
                                sort_by: this.getListing().getSortBy(),
                                date_range: this.linkedJobId ? undefined : this.getListing().getDateRange()
                            })
                        }
                    }
                }}
                columnDefinitions={columnDefinitions}
                serverSort={JOB_SERVER_SORT}
            />
        )
    }

    buildSplitPanelContent() {
        const currentJob = this.getSelected()
        if (!this.isSelected() || currentJob == null) {
            return null
        }
        const selected = () => currentJob
        const jobUtil = () => new JobUtils(selected())
        const jobParams = () => selected().params ?? {}
        const currentUser = (() => {
            try {
                return AppContext.get().auth().getUsername()
            } catch {
                return ''
            }
        })()
        const isOwner = this.props.scope === 'user' || (Boolean(currentJob.owner) && currentJob.owner === currentUser)
        const diagnosis = diagnoseJobFailure(currentJob)
        const canRunAgain = isOwner && Boolean(currentJob.job_script_path)
        return (
            <IdeaSplitPanel
                title={`Job ${displayJobId(currentJob.job_id)}`}
            >
                {(canRunAgain || this.isActiveJobs() || (isOwner && !currentJob.job_script_path)) && (
                    <div className="hpc-detail-actions">
                        {canRunAgain && (
                            <Button
                                variant={this.isActiveJobs() ? 'normal' : 'primary'}
                                onClick={() => this.runAgain(currentJob, diagnosis?.recoveryAction)}
                            >
                                Run again
                            </Button>
                        )}
                        {this.isActiveJobs() && (
                            <Button
                                className="ui-btn--danger"
                                onClick={() => this.getDeleteJobConfirmModal().show()}
                            >
                                Delete job
                            </Button>
                        )}
                        {isOwner && !currentJob.job_script_path && (
                            <span className="hpc-detail-actions__note">
                                Script path was not recorded for this job.
                            </span>
                        )}
                    </div>
                )}
                <div className="hpc-job-detail-tabs">
                <Tabs
                    tabs={[
                        {
                            label: 'Job info',
                            id: 'job-info',
                            content: (
                                <JobInfo
                                    job={selected()}
                                    canOpenFiles={isOwner}
                                    onOpenInFiles={folder => this.props.navigate(`/home/file-browser?cwd=${encodeURIComponent(folder)}`)}
                                    onWatchFullLog={file => this.props.navigate(`/home/file-browser/tail?file=${encodeURIComponent(file)}`)}
                                />
                            )
                        },
                        {
                            label: this.props.phone ? 'Compute' : 'Compute stack',
                            id: 'compute-stack',
                            content: (
                                <ColumnLayout columns={2} variant="text-grid">
                                    <KeyValueGroup title="Instance Info">
                                        <KeyValue title="Base OS" value={jobParams().base_os}/>
                                        <KeyValue title="Instance AMI" value={jobParams().instance_ami} clipboard={true}/>
                                        <KeyValue title="Instance Types" value={jobParams().instance_types}/>
                                        <KeyValue title="Keep EBS Volumes" value={jobParams().keep_ebs_volumes}/>
                                        <KeyValue title="Root Storage Size" value={jobParams().root_storage_size} type="memory"/>
                                        <KeyValue title="Enable Elastic Fabric Adapter (EFA)" value={jobParams().enable_efa_support}/>
                                        <KeyValue title="Force Reserved Instances" value={jobParams().force_reserved_instances}/>
                                        <KeyValue title="Enable Hyper-Threading" value={jobParams().enable_ht_support}/>
                                    </KeyValueGroup>

                                    <KeyValueGroup title="Network and Security">
                                        <KeyValue title="Subnet Ids" value={jobParams().subnet_ids} clipboard={true}/>
                                        <KeyValue title="Security Groups" value={jobParams().security_groups} clipboard={true}/>
                                        <KeyValue title="Instance Profile" value={jobParams().instance_profile}/>
                                        <KeyValue title="Enable Placement Group" value={jobParams().enable_placement_group}/>
                                    </KeyValueGroup>

                                    <KeyValueGroup title="Compute Requirements">
                                        <KeyValue title="Nodes" value={jobParams().nodes}/>
                                        <KeyValue title="CPUs" value={jobParams().cpus}/>
                                    </KeyValueGroup>

                                    <KeyValueGroup title="Spot Fleet">
                                        <KeyValue title="Is Spot?" value={jobParams().spot}/>
                                        {jobUtil().isEnableSpot() &&
                                            <KeyValue title="Spot Price" value={jobParams().spot_price} type="amount"/>}
                                        {jobUtil().isEnableSpot() &&
                                            <KeyValue title="Spot Allocation Count" value={jobParams().spot_allocation_count}/>}
                                        {jobUtil().isEnableSpot() &&
                                            <KeyValue title="Spot Allocation Strategy" value={jobParams().spot_allocation_strategy}/>}
                                    </KeyValueGroup>

                                    {!jobUtil().isScratchStorageEnabled() &&
                                        <KeyValueGroup title="Scratch Storage">
                                            <KeyValue title="Is Enabled?" value={false}/>
                                        </KeyValueGroup>
                                    }

                                    {jobUtil().isScratchEBS() &&
                                        <KeyValueGroup title="Scratch Storage: EBS">
                                            <KeyValue title="EBS: Storage Size" value={jobParams().scratch_storage_size}
                                                      type="memory"/>
                                            <KeyValue title="EBS Storage IOPS" value={jobParams().scratch_storage_iops}/>
                                        </KeyValueGroup>
                                    }

                                    {jobUtil().isScratchExistingFsxLustre() &&
                                        <KeyValueGroup title="Scratch Storage: Existing FSx for Lustre">
                                            <KeyValue title="Existing FSx Lustre" value={jobParams().fsx_lustre?.existing_fsx}/>
                                        </KeyValueGroup>
                                    }
                                    {jobUtil().isScratchNewFsxLustre() && <KeyValueGroup title="Scratch Storage: New FSx for Lustre">
                                        <KeyValue title="S3 Backend" value={jobParams().fsx_lustre?.s3_backend}/>
                                        <KeyValue title="Import Path" value={jobParams().fsx_lustre?.import_path}/>
                                        <KeyValue title="Export Path" value={jobParams().fsx_lustre?.export_path}/>
                                        <KeyValue title="Deployment Type" value={jobParams().fsx_lustre?.deployment_type}/>
                                        <KeyValue title="Per Unit Throughput" value={jobParams().fsx_lustre?.per_unit_throughput}/>
                                        <KeyValue title="Size" value={jobParams().fsx_lustre?.size} type="memory"/>
                                    </KeyValueGroup>
                                    }

                                    <KeyValueGroup title="Metrics">
                                        <KeyValue title="Enable System Metrics" value={jobParams().enable_system_metrics}/>
                                    </KeyValueGroup>
                                </ColumnLayout>
                            )
                        },
                        {
                            label: this.props.phone ? 'Hosts' : 'Execution hosts',
                            id: 'execution-hosts',
                            content: (
                                <Table items={(selected().execution_hosts) ? selected().execution_hosts! : []}
                                       columnDefinitions={[
                                           {
                                               id: 'host',
                                               header: 'Host',
                                               cell: host => host.host
                                           },
                                           {
                                               id: 'instance-id',
                                               header: 'Instance Id',
                                               cell: host => host.instance_id
                                           },
                                           {
                                               id: 'instance-type',
                                               header: 'Instance Type',
                                               cell: host => host.instance_type
                                           },
                                           {
                                               id: 'capacity-type',
                                               header: 'Capacity Type',
                                               cell: host => CAPACITY_LABELS[host.capacity_type ?? ''] ?? host.capacity_type
                                           },
                                           {
                                               id: 'tenancy',
                                               header: 'Tenancy',
                                               cell: host => TENANCY_LABELS[host.tenancy ?? ''] ?? host.tenancy
                                           }
                                       ]}/>
                            )
                        },
                        {
                            label: 'Cost',
                            id: 'estimated-costs',
                            content: <JobCosts job={selected()} rates={this.state.rates}/>
                        },
                        ...(selected().state === 'finished' && selected().estimated_budget_usage ? [{
                            label: this.props.phone ? 'Budget' : 'Budget impact',
                            id: 'budget-impact',
                            content: <JobBudgetImpact job={selected()}/>
                        }] : [])
                    ]}
                />
                </div>
            </IdeaSplitPanel>)
    }

    render() {

        const breadcrumbs = () => {
            if (this.props.scope === 'user') {
                if (this.props.type === 'active') {
                    return [
                        {
                            text: 'IDEA',
                            href: '#/'
                        },
                        {
                            text: 'Active jobs',
                            href: '#/home/active-jobs'
                        }
                    ]
                } else {
                    return [
                        {
                            text: 'IDEA',
                            href: '#/'
                        },
                        {
                            text: 'Completed jobs',
                            href: '#/home/completed-jobs'
                        }
                    ]
                }
            } else {
                if (this.props.type === 'active') {
                    return [
                        {
                            text: 'IDEA',
                            href: '#/'
                        },
                        {
                            text: 'Manage jobs',
                            href: '#/soca/active-jobs'
                        },
                        {
                            text: 'Active jobs',
                            href: ''
                        }
                    ]
                } else {
                    return [
                        {
                            text: 'IDEA',
                            href: '#/'
                        },
                        {
                            text: 'Manage jobs',
                            href: '#/soca/active-jobs'
                        },
                        {
                            text: 'Completed jobs',
                            href: ''
                        }
                    ]
                }
            }
        }

        if (!this.isSchedulerDeployed()) {
            return (
                <IdeaAppLayout
                    ideaPageId={this.props.ideaPageId}
                    onPageChange={this.props.onPageChange}
                    sideNavHeader={this.props.sideNavHeader}
                    sideNavItems={this.props.sideNavItems}
                    onSideNavChange={this.props.onSideNavChange}
                    onFlashbarChange={this.props.onFlashbarChange}
                    flashbarItems={this.props.flashbarItems}
                    breadcrumbItems={breadcrumbs()}
                    content={
                        <NoSchedulerState
                            onGoHome={() => this.props.navigate('/home')}
                        />
                    }
                />
            )
        }

        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={breadcrumbs()}
                content={
                    <div>
                        {this.buildDeleteJobConfirmModal()}
                        {this.buildListing()}
                        {/* On a phone, Delete job sits inside the open detail drawer so there is only one Close button */}
                        {this.props.phone && this.isActiveJobs() && this.isSelected() && this.getSelected() != null && !this.state.splitPanelOpen &&
                            <JobSelectionBar label={`Job ${displayJobId(this.getSelected()?.job_id)}`}
                                             actionLabel="Delete job"
                                             onAction={() => this.getDeleteJobConfirmModal().show()}
                                             onClear={() => {
                                                 this.selectedJobId = null
                                                 this.getListing().setSelectedItems([])
                                                 this.setState({jobSelected: false, splitPanelOpen: false})
                                             }}/>}
                    </div>
                }
                splitPanelOpen={this.state.splitPanelOpen}
                splitPanel={this.buildSplitPanelContent()}
                onSplitPanelToggle={(event: any) => {
                    if (!event.detail.open) {
                        this.selectedJobId = null
                        this.getListing()?.setSelectedItems([])
                    }
                    this.setState({
                        jobSelected: event.detail.open,
                        splitPanelOpen: event.detail.open
                    })
                }}
            />
        )
    }
}

function _ActiveJobs(props: JobsProps) {
    return <Jobs {...props} type="active" scope="user" phone={usePhone()} width={useJobsWidth()}/>
}

function _CompletedJobs(props: JobsProps) {
    return <Jobs {...props} type="completed" scope="user" phone={usePhone()} width={useJobsWidth()}/>
}

function _AdminActiveJobs(props: JobsProps) {
    return <Jobs {...props} type="active" scope="admin" phone={usePhone()} width={useJobsWidth()}/>
}

function _AdminCompletedJobs(props: JobsProps) {
    return <Jobs {...props} type="completed" scope="admin" phone={usePhone()} width={useJobsWidth()}/>
}

export const ActiveJobs = withRouter(_ActiveJobs)
export const CompletedJobs = withRouter(_CompletedJobs)
export const AdminActiveJobs = withRouter(_AdminActiveJobs)
export const AdminCompletedJobs = withRouter(_AdminCompletedJobs)
