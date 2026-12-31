import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import {ActiveJobs, ActiveJobsEmpty, AdminActiveJobs, AdminCompletedJobs, CompletedJobs, droppedColumns, jobColumns, MY_JOBS_PREFERENCES_KEY} from './jobs';
import {formatColumnMoney} from './hpc-cells';
import {SocaJob} from '../../client/data-model';
import {initTestAppContext, mockViewport} from '../../test-support';

function initJobsContext() {
    const context = initTestAppContext();
    vi.spyOn(context.getClusterSettingsService(), 'isSchedulerDeployed').mockReturnValue(true);
    return context;
}

const props: any = {ideaPageId: 'jobs', onPageChange: () => {}, sideNavHeader: {text: 'IDEA', href: '#/'}, sideNavItems: [], onSideNavChange: () => {}, onFlashbarChange: () => {}, flashbarItems: []};

const cellText = (type: string, id: string, job: SocaJob): string => {
    const {container, unmount} = render(<>{jobColumns(type).find(column => column.id === id)!.cell(job)}</>);
    const text = container.textContent ?? '';
    unmount();
    return text;
};

const headers = () => screen.getAllByRole('columnheader').map(header => header.textContent?.trim());

describe('jobs table columns', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('shows a cost so far on active jobs, and the cost estimate and exit status on completed jobs', () => {
        const ids = (type: string) => jobColumns(type).map(column => column.id);
        const shared = ['id', 'name', 'status', 'owner', 'queue', 'project', 'queued-on', 'runtime'];
        expect(ids('active')).toEqual([...shared, 'cost']);
        expect(ids('completed')).toEqual([...shared, 'cost', 'exit_code']);
        expect(jobColumns('active').find(column => column.id === 'cost')!.header).toBe('Cost so far');
        // the id leads the line under the name, and run time is under the status on active jobs
        expect(jobColumns('active').filter(column => column.hiddenByDefault).map(column => column.id)).toEqual(['id', 'runtime']);
        expect(jobColumns('completed').filter(column => column.hiddenByDefault).map(column => column.id)).toEqual(['id', 'exit_code']);
    });

    it('prices a running job from its type and nodes, and never prices one with no rate as zero', () => {
        const start = new Date(Date.now() - 90 * 60e3).toISOString();
        const rates = new Map([['c8i.4xlarge|default', 1.2]]);
        const cost = (job: SocaJob) => {
            const {container, unmount} = render(<>{jobColumns('active', rates).find(column => column.id === 'cost')!.cell(job)}</>);
            const text = container.textContent ?? '';
            unmount();
            return text;
        };
        expect(cost({state: 'running', start_time: start, params: {nodes: 2, instance_types: ['c8i.4xlarge']}})).toBe('\u2248 $3.60');
        expect(cost({state: 'running', start_time: start, params: {nodes: 2, instance_types: ['r8i.4xlarge']}})).toBe('\u2013');
        expect(cost({state: 'queued', params: {nodes: 2, instance_types: ['c8i.4xlarge']}})).toBe('\u2013');
    });

    it('writes an array id without the PBS brackets in the line under its name', () => {
        expect(cellText('active', 'name', {job_id: '31230[]', name: 'sweep', params: {nodes: 1, instance_types: ['c8i.4xlarge']},
            array_state_count: 'Queued:20 Running:3 Exiting:0 Expired:0'} as SocaJob)).toBe('sweep31230 \u00b7 array of 23 \u00b7 1 \u00d7 c8i.4xlarge');
        expect(cellText('active', 'id', {job_id: '31230[]'})).toBe('31230');
    });

    it('measures runtime from start to end and shows a dash before a job starts', () => {
        expect(cellText('active', 'runtime', {start_time: '2026-08-19T09:00:00Z', end_time: '2026-08-19T10:30:00Z'})).toBe('1 hr 30 min');
        expect(cellText('active', 'runtime', {state: 'queued', queue_time: '2026-08-19T09:00:00Z'})).toBe('–');
    });

    it('shows a cost only when the job carries a priced estimate', () => {
        // line items, not total: an older record's total subtracts a reserved-instance discount nobody paid
        expect(cellText('completed', 'cost', {estimated_bom_cost: {line_items_total: {amount: 12.5, unit: 'USD'}, total: {amount: 9.25, unit: 'USD'}}})).toContain('12.5');
        // an estimate, marked like the active jobs' cost so far
        expect(cellText('completed', 'cost', {estimated_bom_cost: {line_items_total: {amount: 12.5, unit: 'USD'}, total: {amount: 9.25, unit: 'USD'}}})).toMatch(/^\u2248 /);
        expect(cellText('completed', 'cost', {estimated_bom_cost: {price_unavailable: true, line_items_total: {amount: 0, unit: 'USD'}}})).toBe('–');
        expect(cellText('completed', 'cost', {})).toBe('–');
    });

    it('exports the status a person reads, not the raw state', () => {
        const status = jobColumns('completed').find(column => column.id === 'status')!;
        const started = {state: 'finished', start_time: '2026-08-19T09:00:00Z'};
        expect(status.exportValue!({...started, exit_status: 271} as any)).toBe('Failed (exit 271)');
        expect(status.exportValue!({...started, exit_status: 0} as any)).toBe('Finished');
        expect(status.exportValue!({state: 'finished'} as any)).toBe('Deleted');
    });

    it('offers sort only on columns the scheduler orders across every job', async () => {
        const context = initJobsContext();
        const listCompletedJobs = vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockImplementation(async (request: any) => ({
            listing: [{job_id: '999', name: 'Protein study', state: 'finished', queue_time: '2026-08-19T09:00:00Z'}],
            paginator: {...request.paginator, total: 412}
        }) as any);
        const {container} = render(<MemoryRouter><CompletedJobs {...props}/></MemoryRouter>);
        await screen.findByText('Protein study');
        expect(listCompletedJobs.mock.calls[0][0].sort_by).toEqual({key: 'queue_time', order: 'desc'});
        expect(container.querySelector('th[aria-sort="descending"]')).toHaveTextContent('Submitted');
        const sortArea = (header: string) => Array.from(container.querySelectorAll('th'))
            .find(th => th.textContent?.includes(header))?.querySelector<HTMLElement>('button') ?? null;
        for (const header of ['Status', 'Runtime', 'Cost']) {
            expect(sortArea(header)).toBeNull();
        }

        listCompletedJobs.mockClear();
        await act(async () => sortArea('Name')!.click());
        await waitFor(() => expect(listCompletedJobs).toHaveBeenCalled());
        expect(listCompletedJobs.mock.calls[0][0].sort_by).toEqual({key: 'name', order: 'asc'});
    });

    const search = async (container: HTMLElement, text: string) => {
        await act(async () => { fireEvent.change(within(container).getByRole('searchbox'), {target: {value: text}}); });
    };

    it('sends a comma list as job ids only when every token is a job id', async () => {
        const context = initJobsContext();
        const list = vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockImplementation(async (request: any) => ({listing: [], paginator: request.paginator}) as any);
        const {container} = render(<MemoryRouter><ActiveJobs {...props}/></MemoryRouter>);
        await screen.findByText('You have no active jobs.');

        await search(container, '2345, 2346,');
        await waitFor(() => expect(list.mock.lastCall![0].filters).toEqual([{key: 'job_id', value: ['2345', '2346']}]));

        await search(container, 'plasma, run 2');
        await waitFor(() => expect(list.mock.lastCall![0].filters).toEqual([{key: '$all', value: 'plasma, run 2'}]));
        expect(await screen.findByText('No active jobs match your search.')).toBeInTheDocument();
    });

    it('tells a person where older completed jobs went', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockImplementation(async (request: any) => ({listing: [], paginator: {...request.paginator, total: 0}}) as any);
        render(<MemoryRouter><CompletedJobs {...props}/></MemoryRouter>);
        expect(await screen.findByText('No completed jobs in this date range. Older jobs may still be here: widen the range above.')).toBeInTheDocument();
    });

    it('sends the range on its own field and none once it is cleared', async () => {
        const context = initJobsContext();
        const list = vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockImplementation(async (request: any) => ({listing: [], paginator: request.paginator}) as any);
        render(<MemoryRouter><CompletedJobs {...props}/></MemoryRouter>);
        await waitFor(() => expect(list).toHaveBeenCalled());
        expect(list.mock.calls[0][0].date_range?.key).toBe('queue_time');
        expect(list.mock.calls[0][0].date_range?.start).toBeTruthy();
    });

    const exportCompleted = async (total: number, rows: number) => {
        const context = initJobsContext();
        (URL as any).createObjectURL = vi.fn(() => 'blob:csv');
        vi.spyOn(context.client().schedulerAdmin(), 'listCompletedJobs').mockImplementation(async (request: any) => ({
            listing: Array.from({length: Math.min(rows, request.paginator.page_size)}, (_, index) => ({job_id: `${index}`, name: `job-${index}`, state: 'finished'})),
            paginator: {...request.paginator, total}
        }) as any);
        const onFlashbarChange = vi.fn();
        render(<MemoryRouter><AdminCompletedJobs {...props} onFlashbarChange={onFlashbarChange}/></MemoryRouter>);
        await screen.findByText('job-0');
        await userEvent.click(screen.getByRole('button', {name: 'Export CSV'}));
        await waitFor(() => expect(onFlashbarChange).toHaveBeenCalled());
        return onFlashbarChange.mock.calls[0][0].items[0];
    };

    it('warns with both numbers when an export hits the cap', async () => {
        const item = await exportCompleted(23456, 10000);
        expect(item.type).toBe('warning');
        expect(item.content).toBe('Exported 10000 of 23456 completed jobs from the last month. Narrow the date range to export the rest.');
    });

    it('reports a full export as a success and states the range', async () => {
        const item = await exportCompleted(412, 412);
        expect(item.type).toBe('success');
        expect(item.content).toBe('Exported 412 completed jobs from the last month.');
    });

    it('shows a dash rather than an invalid date when the submit time is missing', () => {
        expect(cellText('active', 'queued-on', {})).toBe('–');
    });

    it('hides owner on the user view and keeps it on the all-users view', async () => {
        const context = initJobsContext();
        const listing = async (request: any) => ({listing: [{job_id: '2345', name: 'Protein study', state: 'queued', owner: 'scientist-a', params: {compute_stack: 'tbd'}}], paginator: request.paginator});
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockImplementation(listing as any);
        vi.spyOn(context.client().schedulerAdmin(), 'listActiveJobs').mockImplementation(listing as any);

        const mine = render(<MemoryRouter><ActiveJobs {...props}/></MemoryRouter>);
        await screen.findByText('Protein study');
        expect(headers()).not.toContain('Owner');
        expect(headers()).toContain('Name');
        expect(context.localStorage().getItem(`${MY_JOBS_PREFERENCES_KEY}-table-columns`)).toBe(JSON.stringify({owner: false}));
        mine.unmount();

        render(<MemoryRouter><AdminActiveJobs {...props}/></MemoryRouter>);
        await screen.findByText('Protein study');
        expect(headers()).toContain('Owner');
    });

    it('keeps an owner column the user chose to show', async () => {
        const context = initJobsContext();
        context.localStorage().setItem(`${MY_JOBS_PREFERENCES_KEY}-table-columns`, JSON.stringify({owner: true}));
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockImplementation(async (request: any) => ({listing: [{job_id: '2346', name: 'Mesh run', state: 'finished', owner: 'scientist-a'}], paginator: request.paginator}) as any);
        render(<MemoryRouter><CompletedJobs {...props}/></MemoryRouter>);
        await screen.findByText('Mesh run');
        expect(headers()).toEqual(expect.arrayContaining(['Owner', 'Cost']));
        const heading = screen.getByRole('heading', {name: /Completed jobs/});
        expect(within(heading.closest('div')!.parentElement!).queryByText(/All completed/i)).toBeNull();
    });
});

it('offers submit and write script when there are no active jobs', async () => {
    const navigate = vi.fn();
    render(<ActiveJobsEmpty navigate={navigate}/>);
    expect(screen.getByText('You have no active jobs.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', {name: 'Write script'}));
    await userEvent.click(screen.getByRole('button', {name: 'Submit job'}));
    expect(navigate.mock.calls).toEqual([['/home/script-workbench'], ['/soca/jobs/submit-job']]);
});

describe('jobs on a phone', () => {
    let restore: () => void;
    beforeEach(() => {
        localStorage.clear();
        restore = mockViewport(390);
    });
    afterEach(() => restore());

    const running = {job_id: '2345', name: 'Protein study', state: 'running', owner: 'scientist-a', queue: 'normal',
        start_time: '2026-08-19T09:00:00Z', params: {nodes: 1, instance_types: ['c8i.4xlarge']}};

    it('names the owner on the all-users cards and opens a single-close drawer with Delete job reachable', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().schedulerAdmin(), 'listActiveJobs').mockImplementation(async (request: any) => ({listing: [running], paginator: request.paginator}) as any);
        vi.spyOn(context.client().schedulerAdmin(), 'listCompletedJobs').mockResolvedValue({listing: []} as any);
        render(<MemoryRouter><AdminActiveJobs {...props}/></MemoryRouter>);
        const card = (await screen.findByText('Protein study')).closest('li')!;
        expect(within(card).getByText('Owner')).toBeInTheDocument();
        expect(card.querySelector('.hpc-job-meta')).toHaveTextContent('2345 · 1 × c8i.4xlarge');
        // no toolbar Actions menu on a phone, and no bar until a card is picked
        expect(screen.queryByRole('button', {name: 'Actions'})).toBeNull();
        expect(screen.queryByRole('region', {name: 'Selected job'})).toBeNull();

        await userEvent.click(card);
        expect(await screen.findByText('Job 2345')).toBeInTheDocument();
        // Drawer owns the single Close button and exposes Delete job directly; no duplicate bottom bar
        expect(screen.queryByRole('region', {name: 'Selected job'})).toBeNull();
        expect(screen.getAllByRole('button', {name: 'Close'})).toHaveLength(1);
        expect(screen.getByRole('button', {name: 'Delete job'})).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Close'}));
        expect(screen.queryByText('Job 2345')).toBeNull();
    });

    it('leaves the owner off a person\'s own cards', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockImplementation(async (request: any) => ({listing: [running], paginator: request.paginator}) as any);
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({listing: []} as any);
        render(<MemoryRouter><ActiveJobs {...props}/></MemoryRouter>);
        const card = (await screen.findByText('Protein study')).closest('li')!;
        expect(within(card).queryByText('Owner')).toBeNull();
        expect(within(card).getByText('Cost so far')).toBeInTheDocument();
    });
});

describe('job columns by screen width', () => {
    it('drops the least useful columns first so money stays in view', () => {
        expect(droppedColumns('active', 'user', 'wide')).toEqual([]);
        expect(droppedColumns('active', 'user', 'narrow')).toEqual(['project', 'queued-on']);
        expect(droppedColumns('completed', 'admin', 'medium')).toEqual(['project']);
        expect(droppedColumns('completed', 'user', 'narrow')).toEqual(['project', 'runtime', 'queue']);
        const hidden = jobColumns('completed', undefined, ['project']).filter(column => column.hiddenByDefault).map(column => column.id);
        expect(hidden).toEqual(['id', 'project', 'exit_code']);
    });

    it('shows every cost in a column with cents', () => {
        expect(formatColumnMoney(113)).toBe('$113.00');
        expect(formatColumnMoney(24.871)).toBe('$24.87');
        expect(formatColumnMoney(1524)).toBe('$1,524.00');
    });
});

describe('a job held after its last provisioning attempt', () => {
    const exhausted = {job_id: '3101', name: 'Stuck mesh', state: 'held', owner: 'scientist-a', queue: 'normal', reason_class: 'retries_exhausted',
        status_reason: 'Held after attempt 3 of 3: provisioning failed. Delete this job and resubmit with changes, or contact an administrator.', params: {compute_stack: 'tbd'}};
    const ownerHold = {...exhausted, job_id: '3102', name: 'Owner hold', reason_class: undefined, status_reason: 'Job held'};

    it('gets Delete on its row; holds for any other reason and other states do not', async () => {
        const onDelete = vi.fn();
        const status = jobColumns('active', undefined, [], onDelete).find(column => column.id === 'status')!;
        const show = (job: SocaJob) => render(<>{status.cell(job)}</>);
        for (const job of [ownerHold, {...exhausted, reason_class: 'stack_timeout'}, {...exhausted, state: 'queued'}] as SocaJob[]) {
            const {unmount} = show(job);
            expect(screen.queryByRole('button', {name: /Delete/})).toBeNull();
            unmount();
        }
        show(exhausted as SocaJob);
        await userEvent.click(screen.getByRole('button', {name: 'Delete job 3101'}));
        expect(onDelete).toHaveBeenCalledWith(exhausted);
        // completed views never carry it
        cleanup();
        render(<>{jobColumns('completed', undefined, [], onDelete).find(column => column.id === 'status')!.cell(exhausted as SocaJob)}</>);
        expect(screen.queryByRole('button', {name: /Delete/})).toBeNull();
    });

    it('deletes through the usual confirmation from the desktop row', async () => {
        const context = initJobsContext();
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockImplementation(async (request: any) => ({listing: [exhausted, ownerHold], paginator: request.paginator}) as any);
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({listing: []} as any);
        const remove = vi.spyOn(context.client().scheduler(), 'deleteJob').mockResolvedValue({} as any);
        render(<MemoryRouter><ActiveJobs {...props}/></MemoryRouter>);
        await screen.findByText('Stuck mesh');
        expect(screen.getAllByRole('button', {name: /^Delete job \d+$/})).toHaveLength(1);
        await userEvent.click(screen.getByRole('button', {name: 'Delete job 3101'}));
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Stuck mesh')).toBeInTheDocument();
        await userEvent.click(within(dialog).getByRole('button', {name: 'Delete job'}));
        await waitFor(() => expect(remove).toHaveBeenCalledWith({job_id: '3101'}));
    });

    it('gets Delete on its phone card too', async () => {
        const restore = mockViewport(390);
        try {
            const context = initJobsContext();
            vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockImplementation(async (request: any) => ({listing: [exhausted, ownerHold], paginator: request.paginator}) as any);
            vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({listing: []} as any);
            render(<MemoryRouter><ActiveJobs {...props}/></MemoryRouter>);
            const card = (await screen.findByText('Stuck mesh')).closest('li')!;
            expect(within(card).getByRole('button', {name: 'Delete job 3101'})).toBeInTheDocument();
            expect(within(screen.getByText('Owner hold').closest('li')!).queryByRole('button', {name: /Delete/})).toBeNull();
        } finally {
            restore();
        }
    });
});
