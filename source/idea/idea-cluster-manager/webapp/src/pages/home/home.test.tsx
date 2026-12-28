import {AppContext} from "../../common";
import {cleanup, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import {vi} from 'vitest';
import {initTestAppContext, mockViewport} from '../../test-support';
import HomeCockpit, {jobIdText, orderDesktops, summaryLine, visibleDesktops} from './home';
import {shellStore} from './terminal/shell-store';

const PAGE_PROPS = {
    ideaPageId: 'home', onPageChange: () => {},
    sideNavHeader: {text: 'IDEA', href: '#/'}, sideNavItems: [], onSideNavChange: () => {}, onFlashbarChange: () => {}, flashbarItems: []
} as any;

const COSTS = {
    currency: 'USD', state: 'ready',
    current: {start_date: '2026-12-01', end_date: '2026-12-31', total: 120,
        jobs: {amount: 80, daily: [{date: '2026-12-01', day: 1, amount: 80, status: 'ready'}]}, desktops: {amount: 25}, desktop_disks: {amount: 5}, shared_storage: {amount: 10}, ai: {}}
};

function renderHomeWith(jobs: any[]) {
    const context = initTestAppContext();
    const settings = context.getClusterSettingsService();
    vi.spyOn(settings, 'isVirtualDesktopDeployed').mockReturnValue(true);
    vi.spyOn(settings, 'isSchedulerDeployed').mockReturnValue(true);
    vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
    vi.spyOn(context.auth(), 'getUser').mockResolvedValue({username: 'sam'} as any);
    vi.spyOn(context.client().virtualDesktop(), 'listSessions').mockResolvedValue({listing: []} as any);
    vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockResolvedValue({listing: jobs, paginator: {total: jobs.length}} as any);
    vi.spyOn(context.client().myCosts(), 'getCosts').mockResolvedValue(COSTS as any);
    vi.spyOn(context.client().myCosts(), 'getInsights').mockRejectedValue(new Error('not needed'));
    vi.spyOn(context.client().terminal(), 'listTargets').mockResolvedValue({targets: []} as any);
    return render(<MemoryRouter><HomeCockpit {...PAGE_PROPS}/></MemoryRouter>);
}

function renderHome() {
    const context = initTestAppContext();
    const settings = context.getClusterSettingsService();
    vi.spyOn(settings, 'isVirtualDesktopDeployed').mockReturnValue(true);
    vi.spyOn(settings, 'isSchedulerDeployed').mockReturnValue(true);
    vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
    vi.spyOn(context.auth(), 'getUser').mockResolvedValue({username: 'sam'} as any);
    vi.spyOn(context.client().virtualDesktop(), 'listSessions').mockResolvedValue({listing: [
        {idea_session_id: 'd1', name: 'cad-box', state: 'READY', base_os: 'amazonlinux2', server: {instance_type: 'g5.xlarge'}, created_on: new Date().toISOString()},
        {idea_session_id: 'd2', name: 'old-box', state: 'STOPPED', base_os: 'windows'}
    ]} as any);
    vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockResolvedValue({listing: [
        // the full-run estimate (12.5) is not what Home shows: My jobs' cost so far is, so a job has one number
        {job_id: '101', name: 'cfd-run', state: 'running', queue: 'normal', start_time: new Date(Date.now() - 1800e3).toISOString(),
            params: {instance_types: ['c5.large'], nodes: 1}, estimated_bom_cost: {total: {amount: 12.5, unit: 'USD'}}},
        {job_id: '102', name: 'mesh', state: 'queued', queue: 'normal'}
    ], paginator: {total: 2}} as any);
    // one finished c5.large hour cost $2, so the rate is $2/h and half an hour in is about $1
    vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({listing: [
        {job_id: '90', state: 'completed', params: {instance_types: ['c5.large'], nodes: 1}, total_time_secs: 3600, estimated_bom_cost: {line_items_total: {amount: 2, unit: 'USD'}}}
    ]} as any);
    vi.spyOn(context.client().myCosts(), 'getCosts').mockResolvedValue(COSTS as any);
    vi.spyOn(context.client().myCosts(), 'getInsights').mockRejectedValue(new Error('not needed'));
    vi.spyOn(context.client().terminal(), 'listTargets').mockResolvedValue({targets: [{id: 'bastion'}]} as any);
    return render(<MemoryRouter><HomeCockpit {...PAGE_PROPS}/></MemoryRouter>);
}

afterEach(() => {
    shellStore.reset();
    vi.restoreAllMocks();
});

it('shows what is running, your jobs and this month\'s spend', async () => {
    renderHome();
    await waitFor(() => expect(document.querySelector('.ui-header--h1 .ui-header__description')).toHaveTextContent('1 desktop running · 2 jobs: 1 running, 1 provisioning'));
    expect(screen.getByRole('heading', {level: 1})).toHaveTextContent('Home');
    expect(screen.getByRole('button', {name: 'Connect to cad-box'})).toBeInTheDocument();
    expect(screen.getByRole('link', {name: 'Manage old-box'})).toHaveAttribute('href', '#/home/virtual-desktops');

    const jobs = screen.getByRole('table', {name: 'Your jobs'});
    expect(within(jobs).getByRole('link', {name: 'cfd-run'})).toBeInTheDocument();
    expect(within(jobs).getByRole('columnheader', {name: 'Cost so far'})).toBeInTheDocument();
    expect(await within(jobs).findByText(/^≈\s*\$1\.0\d$/)).toBeInTheDocument();
    expect(within(jobs).queryByText('$12.50')).toBeNull();
    expect(within(jobs).getByText('Running')).toBeInTheDocument();
    // the same words as My jobs: a queued job waiting on its nodes reads Provisioning there and here
    expect(within(jobs).getByText('Provisioning')).toBeInTheDocument();
    expect(screen.getByRole('link', {name: 'All 2 jobs'})).toHaveAttribute('href', '#/home/active-jobs');

    expect(await screen.findByText('$120')).toBeInTheDocument();
});

it('starts a stopped desktop from its card, in copper beside Manage', async () => {
    renderHome();
    const resume = vi.spyOn(AppContext.get().client().virtualDesktop(), 'resumeSessions').mockResolvedValue({success: [{idea_session_id: 'd2', state: 'RESUMING'}]} as any);
    const start = await screen.findByRole('button', {name: 'Start old-box'});
    expect(start).toHaveClass('ui-btn--primary');
    expect(screen.getByRole('link', {name: 'Manage old-box'})).not.toHaveClass('ui-btn--primary');
    expect(screen.queryByRole('button', {name: 'Start cad-box'})).toBeNull();
    await userEvent.setup().click(start);
    expect(resume).toHaveBeenCalledWith({sessions: [{idea_session_id: 'd2', dcv_session_id: undefined}]});
    expect(await screen.findByText('Starting')).toBeInTheDocument();
    expect(screen.getByText('old-box')).toBeInTheDocument();
    expect(screen.queryByRole('button', {name: 'Start old-box'})).toBeNull();
    // nothing to press until it is up: a line of text, not a disabled Shell
    expect(screen.getByText(/open(s)? when it's ready\.$/)).toBeInTheDocument();
    expect(screen.queryByRole('button', {name: 'Open a shell on old-box'})).toBeNull();
});

it('says why a desktop could not be started, and keeps Start', async () => {
    renderHome();
    vi.spyOn(AppContext.get().client().virtualDesktop(), 'resumeSessions').mockResolvedValue({failed: [{idea_session_id: 'd2', failure_reason: 'Over budget.'}]} as any);
    await userEvent.setup().click(await screen.findByRole('button', {name: 'Start old-box'}));
    expect(await screen.findByText('Could not start old-box: Over budget.')).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Start old-box'})).toBeEnabled();
});

it("shows a running desktop's screen, and offers Shell beside Connect and Start", async () => {
    renderHome();
    const client = AppContext.get().client();
    vi.spyOn(client.terminal(), 'listTargets').mockResolvedValue({targets: [{id: 'bastion'}, {id: 'desktop:d1'}]} as any);
    vi.spyOn(client.virtualDesktop(), 'listSessions').mockResolvedValue({listing: [
        {idea_session_id: 'd1', dcv_session_id: 'dcv-1', name: 'cad-box', state: 'READY', base_os: 'rocky9'},
        {idea_session_id: 'd2', dcv_session_id: 'dcv-2', name: 'mesh-box', state: 'STOPPED', base_os: 'rocky9'},
        {idea_session_id: 'd3', dcv_session_id: 'dcv-3', name: 'win-box', state: 'STOPPED', base_os: 'windows2022'}
    ]} as any);
    const shots = vi.spyOn(client.virtualDesktop(), 'getSessionScreenshot').mockResolvedValue({success: [{dcv_session_id: 'dcv-1', image_data: 'QUJD'}]} as any);
    cleanup();
    shellStore.reset();
    render(<MemoryRouter><HomeCockpit {...PAGE_PROPS}/></MemoryRouter>);
    expect(await screen.findByRole('img', {name: 'Screen of cad-box'})).toHaveAttribute('src', 'data:image/jpeg;base64,QUJD');
    // only what runs has a screen to ask for
    expect(shots).toHaveBeenCalledTimes(1);
    expect(shots.mock.calls[0][0].screenshots).toHaveLength(1);
    const shell = screen.getByRole('button', {name: 'Open a shell on cad-box'});
    await waitFor(() => expect(shell).not.toHaveAttribute('aria-disabled'));
    await userEvent.setup().click(shell);
    expect(shellStore.get().active).toBe('desktop:d1');
    expect(screen.getByRole('button', {name: 'Open a shell on mesh-box'})).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('button', {name: 'Open a shell on win-box'})).toBeNull();
});

it('opens the New desktop panel from Launch desktop', async () => {
    renderHome();
    expect(await screen.findByRole('link', {name: 'Launch desktop'})).toHaveAttribute('href', '#/home/virtual-desktops?launch=1');
});

it('offers the shell in the desktops panel on a phone, where the header has no Shell button', async () => {
    const restore = mockViewport(390);
    try {
        renderHome();
        const toggle = await screen.findByRole('button', {name: 'Shell'});
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await userEvent.setup().click(toggle);
        expect(shellStore.get().tabs).toEqual([{target: 'bastion', label: 'Shell'}]);
        expect(toggle).toHaveAttribute('aria-pressed', 'true');
        // the spend stays: the dock sits below the page, it does not fold it away
        expect(screen.getByRole('link', {name: 'My costs'})).toHaveAttribute('href', '#/costs');
    } finally {
        restore();
    }
});

it('leaves the shell to the header on wider screens', async () => {
    renderHome();
    expect(await screen.findByRole('button', {name: 'Open a shell on the login node'})).toBeInTheDocument();
    expect(screen.queryByRole('button', {name: 'Shell'})).toBeNull();
});

it('fills every row of desktop cards and leaves the rest to My desktops', () => {
    expect(visibleDesktops(9, 0)).toBe(9); // not measured yet
    expect(visibleDesktops(9, 3)).toBe(6);
    expect(visibleDesktops(9, 2)).toBe(4);
    expect(visibleDesktops(9, 4)).toBe(8); // two whole rows of 4, and "All 9 desktops"
    expect(visibleDesktops(9, 1)).toBe(3);
    expect(visibleDesktops(2, 3)).toBe(2); // one short row is not an orphan
    expect(visibleDesktops(4, 3)).toBe(4); // they all fit in two rows, so none is held back
    expect(visibleDesktops(7, 3)).toBe(6);
    expect(visibleDesktops(6, 3)).toBe(6);
});

it('lists running desktops first and stopped ones last', () => {
    const names = orderDesktops([
        {name: 'stopped', state: 'STOPPED'}, {name: 'failed', state: 'ERROR'}, {name: 'starting', state: 'PROVISIONING'}, {name: 'running', state: 'READY'}
    ] as any).map(desktop => desktop.name);
    expect(names).toEqual(['running', 'starting', 'failed', 'stopped']);
});

it('words the summary for what is deployed, and says nothing for zero', () => {
    expect(summaryLine(null, [{state: 'held'} as any])).toBe('1 job: 1 held');
    expect(summaryLine([], null)).toBe('');
    expect(summaryLine([], [])).toBe('Nothing running');
    expect(summaryLine(null, null)).toBe('');
    expect(summaryLine([{state: 'RESUMING'}, {state: 'RESUMING'}] as any, [])).toBe('2 desktops starting');
    expect(summaryLine([{state: 'READY'}, {state: 'RESUMING'}] as any, [])).toBe('1 desktop running · 1 starting');
});

it('shows a PBS array id as words', () => {
    expect(jobIdText('31230[]')).toBe('31230 · array');
    expect(jobIdText('31231')).toBe('31231');
});

it('counts jobs so the parts add up to the total, the link and the table', async () => {
    const context = renderHomeWith([
        {job_id: '1', name: 'a', state: 'running'}, {job_id: '2', name: 'b', state: 'running'},
        {job_id: '3', name: 'c', state: 'queued', params: {compute_stack: 'tbd'}},
        {job_id: '4', name: 'd', state: 'queued'}, {job_id: '5', name: 'e', state: 'queued'},
        {job_id: '6', name: 'f', state: 'held'}, {job_id: '7', name: 'g', state: 'exit'},
        {job_id: '8[]', name: 'h', state: 'subjob_begun'}
    ]);
    const summary = await waitFor(() => {
        const text = document.querySelector('.ui-header--h1 .ui-header__description')?.textContent ?? '';
        expect(text).toContain('jobs:');
        return text;
    });
    expect(summary).toContain('8 jobs: 3 running, 2 provisioning, 1 queued, 1 held, 1 finishing');
    const parts = summary.split('jobs:')[1].match(/\d+/g)!.map(Number);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(8);
    expect(screen.getByRole('link', {name: 'All 8 jobs'})).toBeInTheDocument();
    const table = screen.getByRole('table', {name: 'Your jobs'});
    expect(within(table).getAllByText('Running')).toHaveLength(3);
    expect(within(table).getAllByText('Provisioning')).toHaveLength(2);
    expect(within(table).getByText('8 · array')).toBeInTheDocument();
    context.unmount();
});

it('says the lists failed instead of showing an empty home, and retries', async () => {
    const context = initTestAppContext();
    const settings = context.getClusterSettingsService();
    vi.spyOn(settings, 'isVirtualDesktopDeployed').mockReturnValue(true);
    vi.spyOn(settings, 'isSchedulerDeployed').mockReturnValue(true);
    vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
    vi.spyOn(context.auth(), 'getUser').mockResolvedValue({username: 'sam'} as any);
    const sessions = vi.spyOn(context.client().virtualDesktop(), 'listSessions').mockRejectedValue(new Error('down'));
    vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockRejectedValue(new Error('down'));
    vi.spyOn(context.client().myCosts(), 'getCosts').mockRejectedValue(new Error('down'));
    vi.spyOn(context.client().myCosts(), 'getInsights').mockRejectedValue(new Error('down'));
    vi.spyOn(context.client().terminal(), 'listTargets').mockResolvedValue({targets: []} as any);
    render(<MemoryRouter><HomeCockpit {...PAGE_PROPS}/></MemoryRouter>);
    expect(await screen.findByText(/Couldn't load your desktops/)).toBeInTheDocument();
    expect(await screen.findByText(/Couldn't load your jobs/)).toBeInTheDocument();
    expect(screen.queryByText('No desktops yet')).toBeNull();
    expect(screen.queryByText('No jobs running or queued.')).toBeNull();
    expect(document.querySelector('.ui-header--h1 .ui-header__description')?.textContent ?? '').not.toMatch(/\d|Nothing/);
    sessions.mockResolvedValue({listing: [{idea_session_id: 'd1', name: 'cad-box', state: 'READY'}]} as any);
    await userEvent.setup().click(screen.getAllByRole('button', {name: 'Retry'})[0]);
    expect(await screen.findByRole('button', {name: 'Connect to cad-box'})).toBeInTheDocument();
});

it('says "No desktops running" and lists no empty jobs table when nothing runs', async () => {
    renderHomeWith([]);
    expect(await screen.findByText('No desktops running')).toBeInTheDocument();
    expect(await screen.findByText('No jobs running or queued.')).toBeInTheDocument();
    expect(screen.queryByRole('table', {name: 'Your jobs'})).toBeNull();
});

describe('finish setup notice on Home', () => {
    const setupHome = (opts: {admin: boolean; ideaState: boolean; sso: boolean}) => {
        const context = initTestAppContext();
        window.idea.app.forgot_password_enabled = !opts.ideaState;
        window.idea.app.sso = opts.sso;
        const settings = context.getClusterSettingsService();
        vi.spyOn(settings, 'isVirtualDesktopDeployed').mockReturnValue(true);
        vi.spyOn(settings, 'isSchedulerDeployed').mockReturnValue(true);
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
        vi.spyOn(context.auth(), 'isModuleAdmin').mockReturnValue(opts.admin);
        vi.spyOn(context.auth(), 'getUser').mockResolvedValue({username: opts.admin ? 'clusteradmin' : 'sam'} as any);
        vi.spyOn(context.client().virtualDesktop(), 'listSessions').mockResolvedValue({listing: []} as any);
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockResolvedValue({listing: [], paginator: {total: 0}} as any);
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({listing: []} as any);
        vi.spyOn(context.client().myCosts(), 'getCosts').mockResolvedValue(COSTS as any);
        vi.spyOn(context.client().myCosts(), 'getInsights').mockRejectedValue(new Error('not needed'));
        vi.spyOn(context.client().terminal(), 'listTargets').mockResolvedValue({targets: []} as any);
        return render(<MemoryRouter><HomeCockpit {...PAGE_PROPS}/></MemoryRouter>);
    };

    it('shows the non-dismissible Finish setup notice to administrators in the idea state while SSO is off', async () => {
        setupHome({admin: true, ideaState: true, sso: false});
        expect(await screen.findByText('Single sign-on is not set up')).toBeInTheDocument();
        expect(screen.getByText('People can sign in with passwords until single sign-on is on.')).toBeInTheDocument();
        const button = screen.getByRole('link', {name: 'Finish setup'});
        expect(button).toHaveAttribute('href', '#/cluster/setup');
        expect(screen.queryByRole('button', {name: 'Dismiss'})).toBeNull();
    });

    it.each([
        ['non-administrators', {admin: false, ideaState: true, sso: false}],
        ['when single sign-on is already on', {admin: true, ideaState: true, sso: true}],
        ['when the user pool issues tokens', {admin: true, ideaState: false, sso: false}],
    ])('hides the notice for %s', async (_label, opts) => {
        setupHome(opts);
        await screen.findByText('No desktops running');
        expect(screen.queryByText('Single sign-on is not set up')).toBeNull();
        expect(screen.queryByRole('link', {name: 'Finish setup'})).toBeNull();
    });
});
