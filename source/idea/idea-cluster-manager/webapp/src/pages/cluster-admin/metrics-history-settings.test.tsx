import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MetricsHistorySettings} from './metrics-history-settings';
import {initTestAppContext} from '../../test-support';
import {MetricsBackfillStatus} from '../../client/metrics-backfill';

const status: MetricsBackfillStatus = {state: 'completed', jobs_scanned: 7, points_built: 14, points_sent: 14, points_skipped: 2, errors: 1, started_at: null, finished_at: null, dry_run: false, last_error: null};

function setup() {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'isModuleAdmin').mockReturnValue(true);
    vi.spyOn(context.getClusterSettingsService(), 'isSchedulerDeployed').mockReturnValue(true);
    const jobs = vi.spyOn(context.client().schedulerAdmin(), 'getJobMetricsBackfill').mockResolvedValue(status);
    const cost = vi.spyOn(context.client().clusterSettings(), 'getCostMetricsBackfill').mockResolvedValue({...status, errors: 0});
    const runJobs = vi.spyOn(context.client().schedulerAdmin(), 'backfillJobMetrics').mockResolvedValue({...status, state: 'running'});
    const runCost = vi.spyOn(context.client().clusterSettings(), 'backfillCostMetrics').mockResolvedValue({...status, state: 'running'});
    return {context, jobs, cost, runJobs, runCost, ...render(<MetricsHistorySettings active/>)};
}

describe('operations metrics history', () => {
    afterEach(() => vi.restoreAllMocks());

    it('reads both statuses on open, shows counts, and starts both with the selected defaults', async () => {
        const {jobs, cost, runJobs, runCost} = setup();
        expect(await screen.findByRole('status', {name: 'Jobs status'})).toHaveTextContent('Completed');
        const jobsBlock = screen.getByRole('region', {name: 'Job history'});
        for (const [label, value] of [['Jobs read', '7'], ['Points built', '14'], ['Points sent', '14'], ['Points skipped', '2'], ['Errors', '1']]) {
            expect(within(jobsBlock).getByText(label).closest('.ui-kv__pair')).toHaveTextContent(value);
        }
        expect(within(jobsBlock).getByText('Mode').closest('.ui-kv__pair')).toHaveTextContent('Sent to Datadog');
        expect(jobs).toHaveBeenCalledOnce();
        expect(cost).toHaveBeenCalledOnce();
        expect(screen.getByRole('checkbox', {name: 'Dry run'})).toBeChecked();
        expect(screen.getByLabelText('End date')).toHaveValue(new Date().toISOString().slice(0, 10));
        expect(screen.getByLabelText('Start date')).toHaveValue(new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10));
        fireEvent.change(screen.getByLabelText('Start date'), {target: {value: '2026-09-01'}});
        expect(screen.getByRole('spinbutton', {name: 'Trailing days'})).toHaveValue(400);
        await userEvent.click(screen.getByRole('button', {name: 'Backfill job history'}));
        await waitFor(() => expect(runJobs).toHaveBeenCalledWith({start_date: '2026-09-01', end_date: new Date().toISOString().slice(0, 10), dry_run: true}));
        await userEvent.click(screen.getByRole('button', {name: 'Backfill cost history'}));
        expect(runCost).toHaveBeenCalledWith({days: 400, dry_run: true});
        expect(screen.getByRole('button', {name: 'Backfill job history'})).toBeDisabled();
    });

    it('refreshes on reopening and shows a partial start failure', async () => {
        const {jobs, runJobs, runCost, rerender} = setup();
        await screen.findByRole('status', {name: 'Jobs status'});
        rerender(<MetricsHistorySettings active={false}/>);
        rerender(<MetricsHistorySettings active/>);
        await waitFor(() => expect(jobs).toHaveBeenCalledTimes(2));
        runCost.mockRejectedValue(new Error('Cost unavailable'));
        fireEvent.change(screen.getByLabelText('Start date'), {target: {value: '2026-09-01'}});
        await userEvent.click(screen.getByRole('checkbox', {name: 'Dry run'}));
        await userEvent.clear(screen.getByRole('spinbutton', {name: 'Trailing days'}));
        await userEvent.type(screen.getByRole('spinbutton', {name: 'Trailing days'}), '30');
        await userEvent.click(screen.getByRole('button', {name: 'Backfill job history'}));
        await userEvent.click(screen.getByRole('button', {name: 'Backfill cost history'}));
        expect(runCost).toHaveBeenCalledWith({days: 30, dry_run: false});
        expect(runJobs).toHaveBeenCalledWith(expect.objectContaining({dry_run: false}));
        expect(await screen.findByText('Cost: Cost unavailable')).toBeInTheDocument();
        expect(screen.getByRole('status', {name: 'Jobs status'})).toHaveTextContent('Running');
    });

    it.each(['jobs', 'cost'] as const)('isolates a failed %s status from the other half', async kind => {
        const setupResult = setup();
        await screen.findByRole('status', {name: 'Jobs status'});
        setupResult[kind].mockRejectedValue(new Error('Status unavailable'));
        setupResult.rerender(<MetricsHistorySettings active={false}/>);
        setupResult.rerender(<MetricsHistorySettings active/>);
        await screen.findByText(`${kind === 'jobs' ? 'Jobs' : 'Cost'}: Status unavailable`);
        fireEvent.change(screen.getByLabelText('Start date'), {target: {value: '2026-09-01'}});
        expect(screen.getByRole('button', {name: `Backfill ${kind === 'jobs' ? 'job' : kind} history`})).toBeDisabled();
        const other = kind === 'jobs' ? 'cost' : 'jobs';
        await userEvent.click(screen.getByRole('button', {name: `Backfill ${other === 'jobs' ? 'job' : other} history`}));
        expect(kind === 'jobs' ? setupResult.runCost : setupResult.runJobs).toHaveBeenCalledOnce();
        expect(kind === 'jobs' ? setupResult.runJobs : setupResult.runCost).not.toHaveBeenCalled();
    });

    it.each(['unauthorized', 'absent'])('allows cost when scheduler is %s', async reason => {
        const {context, jobs, runCost, rerender} = setup();
        await screen.findByRole('status', {name: 'Jobs status'});
        jobs.mockClear();
        if (reason === 'absent') vi.mocked(context.getClusterSettingsService().isSchedulerDeployed).mockReturnValue(false);
        else vi.mocked(context.auth().isModuleAdmin).mockImplementation(module => module === 'cluster-manager');
        rerender(<MetricsHistorySettings active={false}/>);
        rerender(<MetricsHistorySettings active/>);
        await waitFor(() => expect(screen.getByRole('button', {name: 'Backfill cost history'})).toBeEnabled());
        expect(screen.queryByRole('button', {name: 'Backfill job history'})).not.toBeInTheDocument();
        expect(screen.queryByRole('status', {name: 'Jobs status'})).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Start date')).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Backfill cost history'}));
        expect(runCost).toHaveBeenCalledOnce();
        expect(jobs).not.toHaveBeenCalled();
    });

    it('enables a new run after an interrupted lease', async () => {
        const {cost, rerender} = setup();
        expect(await screen.findByRole('status', {name: 'Cost status'})).toHaveTextContent('Completed');
        cost.mockResolvedValue({...status, state: 'interrupted'});
        rerender(<MetricsHistorySettings active={false}/>);
        rerender(<MetricsHistorySettings active/>);
        await waitFor(() => expect(screen.getByRole('status', {name: 'Cost status'})).toHaveTextContent('Interrupted'));
        expect(screen.getByRole('button', {name: 'Backfill cost history'})).toBeEnabled();
    });
});


it('does not render the operation or read statuses without authorization', () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'isModuleAdmin').mockReturnValue(false);
    const jobs = vi.spyOn(context.client().schedulerAdmin(), 'getJobMetricsBackfill');
    const cost = vi.spyOn(context.client().clusterSettings(), 'getCostMetricsBackfill');
    render(<MetricsHistorySettings active/>);
    expect(screen.queryByRole('heading', {name: 'History backfill'})).not.toBeInTheDocument();
    expect(jobs).not.toHaveBeenCalled();
    expect(cost).not.toHaveBeenCalled();
    vi.restoreAllMocks();
});


it('shows only job history to a deployed jobs administrator', async () => {
    const {context, rerender, cost} = setup();
    await screen.findByRole('status', {name: 'Jobs status'});
    vi.mocked(context.auth().isModuleAdmin).mockImplementation(module => module === 'scheduler');
    cost.mockClear();
    rerender(<MetricsHistorySettings active={false}/>);
    rerender(<MetricsHistorySettings active/>);
    await screen.findByRole('status', {name: 'Jobs status'});
    expect(screen.queryByRole('button', {name: 'Backfill cost history'})).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton', {name: 'Trailing days'})).not.toBeInTheDocument();
    expect(screen.queryByRole('status', {name: 'Cost status'})).not.toBeInTheDocument();
    expect(cost).not.toHaveBeenCalled();
    expect(screen.getAllByRole('heading', {name: 'History backfill'})).toHaveLength(1);
    expect(document.querySelectorAll('#backfill-history')).toHaveLength(1);
    vi.restoreAllMocks();
});

it('polls every ten seconds only while active and stops on unmount', async () => {
    vi.useFakeTimers();
    try {
        const {jobs, cost, rerender, unmount} = setup();
        await act(async () => {});
        expect(jobs).toHaveBeenCalledOnce();
        await act(async () => { vi.advanceTimersByTime(10000); });
        expect(jobs).toHaveBeenCalledTimes(2);
        expect(cost).toHaveBeenCalledTimes(2);
        rerender(<MetricsHistorySettings active={false}/>);
        expect(screen.queryByText('History backfill')).not.toBeInTheDocument();
        await act(async () => { vi.advanceTimersByTime(30000); });
        expect(jobs).toHaveBeenCalledTimes(2);
        rerender(<MetricsHistorySettings active/>);
        await act(async () => {});
        expect(jobs).toHaveBeenCalledTimes(3);
        unmount();
        await act(async () => { vi.advanceTimersByTime(30000); });
        expect(jobs).toHaveBeenCalledTimes(3);
        expect(cost).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
});

it.each(['read', 'run'])('ignores stale %s responses after deactivation', async operation => {
    const {cost, runCost, rerender} = setup();
    expect(await screen.findByRole('status', {name: 'Cost status'})).toHaveTextContent('Completed');
    let resolve!: (value: MetricsBackfillStatus) => void;
    const pending = new Promise<MetricsBackfillStatus>(done => { resolve = done; });
    if (operation === 'read') {
        cost.mockReturnValueOnce(pending);
        rerender(<MetricsHistorySettings active={false}/>);
        rerender(<MetricsHistorySettings active/>);
    } else {
        runCost.mockReturnValueOnce(pending);
        fireEvent.click(screen.getByRole('button', {name: 'Backfill cost history'}));
    }
    rerender(<MetricsHistorySettings active={false}/>);
    rerender(<MetricsHistorySettings active/>);
    expect(await screen.findByRole('status', {name: 'Cost status'})).toHaveTextContent('Completed');
    await act(async () => { resolve({...status, state: 'running'}); });
    expect(screen.getByRole('status', {name: 'Cost status'})).toHaveTextContent('Completed');
    expect(screen.getByRole('button', {name: 'Backfill cost history'})).toBeEnabled();
    vi.restoreAllMocks();
});

it('disables both operations while their jobs are running', async () => {
    const {jobs, cost, rerender} = setup();
    expect(await screen.findByRole('status', {name: 'Cost status'})).toHaveTextContent('Completed');
    jobs.mockResolvedValue({...status, state: 'running'});
    cost.mockResolvedValue({...status, state: 'running'});
    rerender(<MetricsHistorySettings active={false}/>);
    rerender(<MetricsHistorySettings active/>);
    await waitFor(() => expect(screen.getByRole('status', {name: 'Cost status'})).toHaveTextContent('Running'));
    fireEvent.change(screen.getByLabelText('Start date'), {target: {value: '2026-09-01'}});
    expect(screen.getByRole('button', {name: 'Backfill job history'})).toBeDisabled();
    expect(screen.getByRole('button', {name: 'Backfill cost history'})).toBeDisabled();
    vi.restoreAllMocks();
});

it('names the backfill plainly and states its status in words', async () => {
    const context = initTestAppContext();
    const idle = {...status, state: 'idle' as const, dry_run: false};
    vi.spyOn(context.auth(), 'isModuleAdmin').mockReturnValue(true);
    vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
    vi.spyOn(context.getClusterSettingsService(), 'isSchedulerDeployed').mockReturnValue(true);
    vi.spyOn(context.client().schedulerAdmin(), 'getJobMetricsBackfill').mockResolvedValue(idle);
    vi.spyOn(context.client().clusterSettings(), 'getCostMetricsBackfill').mockResolvedValue(idle);
    render(<MetricsHistorySettings active/>);
    expect(await screen.findByRole('status', {name: 'Jobs status'})).toHaveTextContent('Not run yet');
    expect(screen.queryByRole('button', {name: 'Run jobs'})).not.toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Backfill job history'})).toBeInTheDocument();
});

it('records when a run happened, the days it covered and its last error', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'isModuleAdmin').mockImplementation(module => module === 'cluster-manager');
    vi.spyOn(context.client().clusterSettings(), 'getCostMetricsBackfill').mockResolvedValue({...status, state: 'failed', dry_run: true, points_sent: 12345,
        started_at: '2026-12-01T10:00:00+00:00', finished_at: '2026-12-01T11:30:00+00:00', range_start: '2025-11-01', range_end: '2026-11-30', last_error: 'HTTPError (HTTP 403)'});
    render(<MetricsHistorySettings active fromOperations/>);
    expect(await screen.findByRole('status', {name: 'Cost status'})).toHaveTextContent('Failed (dry run)');
    expect(screen.getByText('Nov 1, 2025', {exact: false}).closest('.mono')).toHaveTextContent('Nov 1, 2025 to Nov 30, 2026');
    expect(document.querySelector('[data-stamp="Dec 1, 2026, 10:00 AM UTC"]')).toHaveTextContent('Dec 1, 2026, 10:00 AM UTC');
    // the finish time and the duration read as two parts, never "11:30 UTCtook"
    expect(document.querySelector('[data-stamp="Dec 1, 2026, 11:30 AM UTC"]')!.parentElement).toHaveTextContent('Dec 1, 2026, 11:30 AM UTC · took 1 h 30 min');
    // the date and the clock each stay whole, so a narrow column wraps between them instead of running into the next column
    expect([...document.querySelectorAll('[data-stamp="Dec 1, 2026, 11:30 AM UTC"] .admin-nowrap')].map(part => part.textContent)).toEqual(['Dec 1, 2026,', '11:30 AM UTC']);
    expect(screen.getByText('12,345')).toHaveClass('admin-num');
    expect(screen.getByText('HTTPError (HTTP 403)')).toBeInTheDocument();
    expect(screen.getByRole('link', {name: 'Back to Operations'})).toHaveAttribute('href', '#/cluster/status');
    vi.restoreAllMocks();
});
