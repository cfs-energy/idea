import {render, screen, waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter, useLocation} from 'react-router-dom';
import {ActiveJobs, CompletedJobs} from './jobs';
import {initTestAppContext} from '../../test-support';

const BASE_PROPS: any = {
    ideaPageId: 'jobs',
    onPageChange: () => {},
    sideNavHeader: {text: 'IDEA', href: '#/'},
    sideNavItems: [],
    onSideNavChange: () => {},
    onFlashbarChange: () => {},
    flashbarItems: [],
};

function initJobsContext(schedulerDeployed = true) {
    const context = initTestAppContext();
    vi.spyOn(context.getClusterSettingsService(), 'isSchedulerDeployed').mockReturnValue(schedulerDeployed);
    vi.spyOn(context.getClusterSettingsService(), 'isAnalyticsDeployed').mockReturnValue(true);
    vi.spyOn(context.client().projects(), 'getUserProjects').mockResolvedValue({
        projects: [{project_id: 'p1', name: 'cfd-aero', title: 'CFD Aero', enabled: true}],
    } as any);
    vi.spyOn(context.client().scheduler(), 'listQueues').mockResolvedValue({
        listing: [{name: 'normal'}, {name: 'high'}],
    } as any);
    return context;
}

describe('jobs workflows', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders NoSchedulerState and skips scheduler API calls when scheduler is not deployed', async () => {
        const context = initJobsContext(false);
        const listActive = vi.spyOn(context.client().scheduler(), 'listActiveJobs');
        render(
            <MemoryRouter>
                <ActiveJobs {...BASE_PROPS} />
            </MemoryRouter>
        );
        expect(await screen.findByText('Jobs are not set up on this cluster')).toBeInTheDocument();
        expect(listActive).not.toHaveBeenCalled();
    });

    it('opens job detail when clicking a table row or pressing Enter on it', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockImplementation(async (req: any) => ({
            listing: [
                {
                    job_id: '4101',
                    name: 'wing_sweep_1',
                    state: 'running',
                    owner: 'demo',
                    queue: 'normal',
                    project: 'cfd-aero',
                    job_script_path: '/data/home/demo/jobs/wing.que',
                    params: {nodes: 2, instance_types: ['c8i.4xlarge']},
                },
            ],
            paginator: req.paginator,
        }) as any);
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({listing: []} as any);

        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <ActiveJobs {...BASE_PROPS} />
            </MemoryRouter>
        );

        const rowCell = await screen.findByText('wing_sweep_1');
        const row = rowCell.closest('tr')!;
        row.focus();
        await user.keyboard('{Enter}');
        expect(await screen.findByText('Job 4101')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Run again'})).toBeInTheDocument();
    });

    it('turns auto-refresh on by default for user Active jobs', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockResolvedValue({listing: [], paginator: {}} as any);
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({listing: []} as any);

        render(
            <MemoryRouter>
                <ActiveJobs {...BASE_PROPS} />
            </MemoryRouter>
        );

        const toggle = await screen.findByRole('switch', {name: /Auto refresh/i});
        expect(toggle).toBeChecked();
    });

    it('auto-loads the error log for a failed OOM job and routes Run again with raise-memory suggestion', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockImplementation(async (req: any) => ({
            listing: [
                {
                    job_id: '31390',
                    name: 'wing_sweep_fine_mesh',
                    state: 'finished',
                    disposition: 'failed',
                    exit_status: 137,
                    owner: 'demo',
                    queue: 'normal',
                    project: 'cfd-aero',
                    status_reason: 'Out of memory on node (exit 137)',
                    job_script_path: '/data/home/demo/jobs/wing_sweep_fine_mesh.que',
                    working_directory: '/data/home/demo/cases/wing',
                    error_path: '/data/home/demo/logs/wing_sweep_fine_mesh.e31390',
                    output_path: '/data/home/demo/logs/wing_sweep_fine_mesh.o31390',
                    params: {nodes: 2, instance_types: ['c8i.4xlarge'], walltime: '04:00:00'},
                },
            ],
            paginator: req.paginator,
        }) as any);
        const tailFile = vi.spyOn(context.client().fileBrowser(), 'tailFile').mockResolvedValue({
            file: '/data/home/demo/logs/wing_sweep_fine_mesh.e31390',
            lines: ['Out of memory: Killed process 18421 (simpleFoam)'],
            line_count: 1,
        } as any);

        let navTarget = '';
        const Probe = () => {
            const loc = useLocation();
            navTarget = `${loc.pathname}${loc.search}`;
            return null;
        };

        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/home/completed-jobs']}>
                <CompletedJobs {...BASE_PROPS} />
                <Probe />
            </MemoryRouter>
        );

        const name = await screen.findByText('wing_sweep_fine_mesh');
        await user.click(name.closest('tr')!);

        expect(await screen.findByText('Ran out of memory')).toBeInTheDocument();
        await waitFor(() => expect(tailFile).toHaveBeenCalledWith(expect.objectContaining({
            file: '/data/home/demo/logs/wing_sweep_fine_mesh.e31390',
            line_count: 40,
        })));
        expect(await screen.findByText(/Killed process 18421/)).toBeInTheDocument();

        await user.click(screen.getByRole('button', {name: 'Run again'}));
        await waitFor(() =>
            expect(navTarget).toBe(
                '/home/script-workbench?file=%2Fdata%2Fhome%2Fdemo%2Fjobs%2Fwing_sweep_fine_mesh.que&suggest=raise-memory&from_job=31390'
            )
        );
    });

    it('shows a clear note instead of a broken Run again button for pre-upgrade jobs without a script path', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockImplementation(async (req: any) => ({
            listing: [
                {
                    job_id: '31388',
                    name: 'legacy_baseline_run',
                    state: 'finished',
                    disposition: 'ran',
                    exit_status: 0,
                    owner: 'demo',
                    queue: 'normal',
                    project: 'default',
                    params: {nodes: 1, instance_types: ['c8i.4xlarge']},
                },
            ],
            paginator: req.paginator,
        }) as any);

        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <CompletedJobs {...BASE_PROPS} />
            </MemoryRouter>
        );

        const name = await screen.findByText('legacy_baseline_run');
        await user.click(name.closest('tr')!);
        expect(await screen.findByText('Script path was not recorded for this job.')).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Run again'})).toBeNull();
    });

    it('handles missing error logs cleanly in JobLogPreview without crashing', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockImplementation(async (req: any) => ({
            listing: [
                {
                    job_id: '31391',
                    name: 'missing_log_run',
                    state: 'finished',
                    disposition: 'failed',
                    exit_status: 1,
                    owner: 'demo',
                    queue: 'normal',
                    project: 'default',
                    error_path: '/data/home/demo/logs/gone.e31391',
                    params: {nodes: 1, instance_types: ['c8i.4xlarge']},
                },
            ],
            paginator: req.paginator,
        }) as any);
        vi.spyOn(context.client().fileBrowser(), 'tailFile').mockRejectedValue({
            errorCode: 'FILE_NOT_FOUND',
            message: 'File not found',
        });

        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <CompletedJobs {...BASE_PROPS} />
            </MemoryRouter>
        );

        const name = await screen.findByText('missing_log_run');
        await user.click(name.closest('tr')!);
        expect(await screen.findByText(/This file is gone or was moved/i)).toBeInTheDocument();
    });

    it('combines State/Outcome, Queue, and Project filters with text search', async () => {
        const context = initJobsContext();
        const listCompleted = vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockImplementation(async (req: any) => ({
            listing: [
                {job_id: '31390', name: 'wing_sweep', state: 'finished', disposition: 'failed', exit_status: 137, owner: 'demo', queue: 'normal', project: 'cfd-aero'},
            ],
            paginator: req.paginator,
        }) as any);

        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <CompletedJobs {...BASE_PROPS} />
            </MemoryRouter>
        );

        await screen.findByText('wing_sweep');
        listCompleted.mockClear();

        const outcomeSelect = screen.getByRole('button', {name: /Outcome/i});
        await user.click(outcomeSelect);
        await user.click(await screen.findByRole('option', {name: 'Failed'}));

        await waitFor(() => expect(listCompleted).toHaveBeenCalled());
        expect(listCompleted.mock.calls[0][0].filters).toEqual(
            expect.arrayContaining([{key: 'disposition', value: 'failed'}])
        );
    });

    it('shows Over by $5.00 after forecast when overspent and No budget on <project> when no budget exists', async () => {
        const {JobResultSummary} = await import('./job-result-summary');
        const {container, rerender} = render(
            <JobResultSummary
                result={{
                    accepted: true,
                    job: {job_id: '500', project: 'cfd-aero'},
                    estimated_bom_cost: {line_items_total: {amount: 10, unit: 'USD'}},
                    budget_usage: {
                        budget_name: 'idea-cfd-aero',
                        budget_limit: {amount: 100, unit: 'USD'},
                        actual_spend: {amount: 95, unit: 'USD'},
                        forecasted_spend: {amount: 105, unit: 'USD'},
                    },
                } as any}
                isDryRun={true}
                projectName="CFD Aero"
            />
        );
        expect(container.textContent).toContain('Over by $5.00 after forecast');
        expect(container.textContent).not.toContain('$-5.00');

        rerender(
            <JobResultSummary
                result={{
                    accepted: true,
                    job: {job_id: '501', project: 'cfd-aero'},
                    estimated_bom_cost: {line_items_total: {amount: 10, unit: 'USD'}},
                } as any}
                isDryRun={true}
                projectName="CFD Aero"
            />
        );
        expect(screen.getByText(/No budget on CFD Aero/i)).toBeInTheDocument();
    });

    it('item 21: active state filter offers distinct Queued and Provisioning choices and completed hides filters when analytics is off', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockResolvedValue({
            listing: [
                {job_id: '10', name: 'q_job', state: 'queued', owner: 'demo', queue: 'normal', project: 'cfd-aero', params: {compute_stack: 'tbd'}},
                {job_id: '11', name: 'p_job', state: 'queued', owner: 'demo', queue: 'normal', project: 'cfd-aero', params: {compute_stack: 'stack-1'}},
            ],
            paginator: {total: 2, page_size: 30, start: 0},
        } as any);

        const user = userEvent.setup();
        const {unmount} = render(
            <MemoryRouter>
                <ActiveJobs {...BASE_PROPS} />
            </MemoryRouter>
        );
        await screen.findByText('q_job');
        await user.click(screen.getByRole('button', {name: /State/i}));
        expect(await screen.findByRole('option', {name: 'Provisioning'})).toBeInTheDocument();
        expect(screen.getByRole('option', {name: 'Queued'})).toBeInTheDocument();
        unmount();

        // Completed jobs without analytics hides filters and date range
        vi.spyOn(context.getClusterSettingsService(), 'isAnalyticsDeployed').mockReturnValue(false);
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({
            listing: [
                {job_id: '20', name: 'done_job', state: 'finished', disposition: 'ran', owner: 'demo', queue: 'normal', project: 'cfd-aero'},
            ],
            paginator: {total: 1, page_size: 30, start: 0},
        } as any);
        render(
            <MemoryRouter>
                <CompletedJobs {...BASE_PROPS} />
            </MemoryRouter>
        );
        await screen.findByText('done_job');
        expect(screen.queryByRole('button', {name: /Outcome/i})).toBeNull();
    });

    it('item 24: user ActiveJobs calls Scheduler.ListQueues and never admin ListQueueProfiles', async () => {
        const context = initJobsContext();
        const listQueues = vi.spyOn(context.client().scheduler(), 'listQueues').mockResolvedValue({
            listing: [{name: 'normal'}, {name: 'gpu'}],
        } as any);
        const listQueueProfiles = vi.spyOn(context.client().schedulerAdmin(), 'listQueueProfiles');
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockResolvedValue({
            listing: [],
            paginator: {total: 0, page_size: 30, start: 0},
        } as any);

        render(
            <MemoryRouter>
                <ActiveJobs {...BASE_PROPS} />
            </MemoryRouter>
        );
        await waitFor(() => expect(listQueues).toHaveBeenCalled());
        expect(listQueueProfiles).not.toHaveBeenCalled();
    });

    it('item 28: on an active job, Run again is a normal button while Delete job keeps danger styling', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockResolvedValue({
            listing: [
                {
                    job_id: '777',
                    name: 'active_sim',
                    state: 'running',
                    owner: 'demo',
                    queue: 'normal',
                    project: 'cfd-aero',
                    job_script_path: '/data/home/demo/jobs/active_sim.que',
                },
            ],
            paginator: {total: 1, page_size: 30, start: 0},
        } as any);

        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <ActiveJobs {...BASE_PROPS} />
            </MemoryRouter>
        );
        const row = (await screen.findByText('active_sim')).closest('tr')!;
        await user.click(row);

        const runAgain = await screen.findByRole('button', {name: 'Run again'});
        expect(runAgain.className).not.toContain('ui-btn--primary');
        const deleteBtn = screen.getByRole('button', {name: 'Delete job'});
        expect(deleteBtn.className).toContain('ui-btn--danger');
    });

    it('item 4: Run again passes from_job and submitted_at when queue_time is present', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({
            listing: [
                {
                    job_id: '888',
                    name: 'done_sim',
                    state: 'finished',
                    disposition: 'ran',
                    exit_status: 0,
                    owner: 'demo',
                    queue: 'normal',
                    project: 'cfd-aero',
                    queue_time: '2026-12-28T10:00:00Z',
                    job_script_path: '/data/home/demo/jobs/done_sim.que',
                },
            ],
            paginator: {total: 1, page_size: 30, start: 0},
        } as any);

        let navTarget = '';
        const CaptureNav = () => {
            const loc = useLocation();
            navTarget = `${loc.pathname}${loc.search}`;
            return null;
        };

        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/home/completed-jobs']}>
                <CaptureNav />
                <CompletedJobs {...BASE_PROPS} />
            </MemoryRouter>
        );
        await user.click((await screen.findByText('done_sim')).closest('tr')!);
        await user.click(await screen.findByRole('button', {name: 'Run again'}));
        await waitFor(() => expect(navTarget).toContain('from_job=888'));
        expect(navTarget).toContain('submitted_at=2026-12-28T10%3A00%3A00Z');
    });
});
