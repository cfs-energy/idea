import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter, useLocation, useNavigate} from 'react-router-dom';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {initTestAppContext, mockViewport} from '../../test-support';
import {JwtTokenClaims} from '../../common/token-utils';
import {ReportingCoverage, ReportingInsights, ReportingRow, ReportingRows, ReportingSummary} from '../../client/reporting-model';
import {insightsFixture} from '../reporting/insights-fixture';
import {CostsContent} from './costs-page';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no;});
    return {promise, resolve, reject};
}
const coverage = (status: ReportingCoverage['status'] = 'ready', reason = ''): ReportingCoverage => ({status, reason, source_as_of: '2020-01-01T00:00:00Z', available_start: '2020-01-01', available_end: '2020-01-31', missing_days: 0, missing_records: 0, eligible_count: 2, total_count: 3, freshness_spread_seconds: 10});
const row = (key = 'scientist-a', spend = '0.00'): ReportingRow => ({key, label: key, spend_total: spend, spend_by_facet: {jobs: spend, desktops: null, desktop_disks: null, shared_storage: null, ai: null}, job_count: 0, node_hours: '0', requested_walltime_hours: '2', elapsed_hours: '3', efficiency_pct: '150', desktop_hours: '0', idle_stops: null, coverage: {spend_total: coverage()}});
const summary = (snapshot_id = 'snapshot', total = '1500.00'): ReportingSummary => ({users: ['scientist-a'], snapshot_id, expires_at: new Date(Date.now() + 600000).toISOString(), period: {period: 'this_month', start_date: '2026-09-01', end_date: '2026-09-30', start: '2026-09-01T00:00:00Z', end: '2026-10-01T00:00:00Z', provisional: true}, currency: 'USD', timezone: 'UTC', as_of: '2026-09-29T00:00:00Z', tiles: {total: {...row('total'), spend_total: total, spend_by_facet: {jobs: '1000', desktops: '300', desktop_disks: '50', shared_storage: '100', ai: '50'}}}, coverage: {spend_total: coverage()}, warnings: []});
const rows = (listing = [row('scientist-a', '900.00')], cursor?: string): ReportingRows => ({listing, paginator: {page_size: 25, cursor}, total_rows: 123, coverage: {spend_total: coverage()}, warnings: []});
let context: ReturnType<typeof initTestAppContext>;
beforeEach(() => {localStorage.clear(); context = initTestAppContext();});
afterEach(() => vi.unstubAllGlobals());

function History() {
    const location = useLocation();
    const navigate = useNavigate();
    return <><output data-testid="query">{location.pathname}{location.search}</output><button onClick={() => navigate('/costs/all?period=last_month')}>Previous period</button></>;
}
function access(resolved = true, allowed = true, failed = false) {
    vi.spyOn(context.auth(), 'isReportingResolved').mockReturnValue(resolved);
    vi.spyOn(context.auth(), 'canReadReporting').mockReturnValue(allowed);
    vi.spyOn(context.auth(), 'isReportingCheckFailed').mockReturnValue(failed);
}
function open(path = '/costs/all', result = summary(), insights: ReportingInsights = insightsFixture(), before?: ReportingInsights) {
    access();
    vi.spyOn(context.reporting(), 'getInsights').mockImplementation(async request => before && request.period === 'custom' ? before : insights);
    vi.spyOn(context.reporting(), 'getSummary').mockResolvedValue(result);
    vi.spyOn(context.reporting(), 'listRows').mockResolvedValue(rows());
    return render(<MemoryRouter initialEntries={[path]}><CostsContent/><History/></MemoryRouter>);
}
function claims(username = 'subject-one', issued_at = 1): JwtTokenClaims {
    return {username, issued_at, expires_at: Date.parse('2999-01-01'), auth_time: 1, groups: ['custom-access'], email: '', cluster_name: '', aws_region: '', scope: [], email_verified: false};
}

describe('Reporting capability lifecycle', () => {
    it('defaults to denied, resolves startup and reloads after token renewal without role inference', async () => {
        const auth = context.auth();
        const capability = deferred<{can_read_reporting: boolean}>();
        vi.spyOn(context.client().auth(), 'isLoggedIn').mockResolvedValue(true);
        const getClaims = vi.spyOn(context.client().auth(), 'getClaims').mockResolvedValue(claims());
        const getCapabilities = vi.spyOn(context.reporting(), 'getCapabilities').mockReturnValueOnce(capability.promise).mockResolvedValue({can_read_reporting: false});
        expect(auth.canReadReporting()).toBe(false);
        const startup = auth.isLoggedIn();
        await waitFor(() => expect(getCapabilities).toHaveBeenCalledTimes(1));
        expect(auth.isReportingResolved()).toBe(false);
        capability.resolve({can_read_reporting: true});
        await startup;
        expect(auth.canReadReporting()).toBe(true);
        expect(auth.isAdmin()).toBe(false);
        await auth.isLoggedIn();
        expect(getCapabilities).toHaveBeenCalledTimes(1);
        getClaims.mockResolvedValue(claims('subject-one', 2));
        await auth.isLoggedIn();
        expect(getCapabilities).toHaveBeenCalledTimes(2);
        expect(auth.canReadReporting()).toBe(false);
    });
    it('clears grants on capability failure and logout, including a delayed obsolete user response', async () => {
        vi.spyOn(context.client().auth(), 'isLoggedIn').mockResolvedValue(true);
        const getClaims = vi.spyOn(context.client().auth(), 'getClaims').mockResolvedValue(claims());
        const old = deferred<{can_read_reporting: boolean}>();
        const capabilities = vi.spyOn(context.reporting(), 'getCapabilities').mockReturnValueOnce(old.promise).mockResolvedValue({can_read_reporting: false});
        vi.spyOn(context.client().auth(), 'logout').mockResolvedValue(true);
        const prior = context.auth().isLoggedIn();
        await waitFor(() => expect(capabilities).toHaveBeenCalledTimes(1));
        await context.auth().logout();
        getClaims.mockResolvedValue(claims('subject-two', 2));
        await context.auth().isLoggedIn();
        old.resolve({can_read_reporting: true});
        await prior;
        expect(context.auth().getUsername()).toBe('subject-two');
        expect(context.auth().canReadReporting()).toBe(false);
        capabilities.mockResolvedValueOnce({can_read_reporting: true});
        getClaims.mockResolvedValue(claims('subject-two', 3));
        await context.auth().isLoggedIn();
        expect(context.auth().canReadReporting()).toBe(true);
        capabilities.mockRejectedValueOnce(new Error('Source unavailable'));
        getClaims.mockResolvedValue(claims('subject-two', 4));
        await context.auth().isLoggedIn();
        expect(context.auth().isReportingResolved()).toBe(true);
        expect(context.auth().canReadReporting()).toBe(false);
        await context.auth().logout();
        expect(context.auth().isReportingResolved()).toBe(false);
    });
    it('ignores claims fetched before logout and clears a failed authentication check', async () => {
        const pending = deferred<JwtTokenClaims>();
        const status = vi.spyOn(context.client().auth(), 'isLoggedIn').mockResolvedValue(true);
        const getClaims = vi.spyOn(context.client().auth(), 'getClaims').mockReturnValue(pending.promise);
        const capability = vi.spyOn(context.reporting(), 'getCapabilities').mockResolvedValue({can_read_reporting: true});
        const prior = context.auth().isLoggedIn();
        await waitFor(() => expect(getClaims).toHaveBeenCalled());
        context.auth().clearSession();
        pending.resolve(claims());
        await prior;
        expect(capability).not.toHaveBeenCalled();
        getClaims.mockResolvedValue(claims());
        await context.auth().isLoggedIn();
        status.mockRejectedValueOnce(new Error('Session unavailable'));
        await expect(context.auth().isLoggedIn()).rejects.toThrow('Session unavailable');
        expect(context.auth().canReadReporting()).toBe(false);
    });
});

it('refreshes capabilities before an authenticated RPC and suppresses revoked Reporting requests', async () => {
    vi.spyOn(context.client().auth(), 'isLoggedIn').mockResolvedValue(true);
    const getClaims = vi.spyOn(context.client().auth(), 'getClaims').mockResolvedValue(claims());
    const capability = vi.spyOn(context.reporting(), 'getCapabilities').mockResolvedValueOnce({can_read_reporting: true}).mockResolvedValue({can_read_reporting: false});
    const invoke = vi.spyOn(context.client().auth().props.authContext!, 'invoke').mockResolvedValue({success: true, payload: {}});
    await context.auth().isLoggedIn();
    getClaims.mockResolvedValue(claims('subject-one', 2));
    await expect(context.reporting().getSummary({period: 'this_month'})).rejects.toMatchObject({message: 'Access denied'});
    expect(capability).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalled();
});

it('resolves an SSO capability and clears it when SSO fails', async () => {
    const initiate = vi.spyOn(context.client().auth(), 'initiateAuth').mockResolvedValue({});
    vi.spyOn(context.client().auth(), 'getClaims').mockResolvedValue(claims());
    vi.spyOn(context.reporting(), 'getCapabilities').mockResolvedValue({can_read_reporting: true});
    expect(await context.auth().login_using_sso_auth_code('code')).toBe(true);
    expect(context.auth().canReadReporting()).toBe(true);
    initiate.mockRejectedValueOnce(new Error('Login failed'));
    await expect(context.auth().login_using_sso_auth_code('code')).rejects.toThrow('Login failed');
    expect(context.auth().canReadReporting()).toBe(false);
});



describe('All costs access', () => {
    it('says it is checking, then failed with a reload, then denied with a way back', async () => {
        access(false, false);
        const {unmount} = render(<MemoryRouter initialEntries={['/costs/all?period=last_month']}><CostsContent/></MemoryRouter>);
        expect(screen.getByText('Checking access')).toBeInTheDocument();
        unmount();
        vi.restoreAllMocks();
        access(true, false, true);
        const failed = render(<MemoryRouter initialEntries={['/costs/all']}><CostsContent/></MemoryRouter>);
        expect(screen.getByRole('button', {name: 'Reload page'})).toBeInTheDocument();
        failed.unmount();
        vi.restoreAllMocks();
        access(true, false);
        render(<MemoryRouter initialEntries={['/costs/all?period=last_month&view=jobs']}><CostsContent/></MemoryRouter>);
        expect(screen.getByText('All costs is for administrators and the Reporting group')).toBeInTheDocument();
        expect(screen.getByRole('link', {name: 'Go to My costs'})).toHaveAttribute('href', '#/costs?period=last_month');
        expect(screen.queryByRole('tab', {name: 'All costs'})).toBeNull();
    });
    it('switches tabs and keeps the period, not the view', async () => {
        open('/costs/all?period=last_month&view=jobs');
        await userEvent.click(screen.getByRole('tab', {name: 'My costs'}));
        expect(screen.getByTestId('query')).toHaveTextContent(/^\/costs\?period=last_month$/);
    });
});

describe('All costs overview', () => {
    it('leads with the billed total and the budget answer from monthly figures only', async () => {
        const insights = insightsFixture();
        insights.billed_through = '2026-09-27';
        insights.budgets = [
            {...insights.budgets[0], project: 'Project Cedar', time_unit: 'MONTHLY', monthly_limit: '2000', monthly_forecast: '1500'},
            {...insights.budgets[0], project: 'Project Birch', time_unit: 'ANNUALLY', limit: '24000', monthly_limit: null, monthly_forecast: null}
        ];
        open('/costs/all', summary(), insights);
        // Sep 28 to 30 are not billed yet and the headline includes them, so it says so
        expect(await screen.findByLabelText('$1,500 including estimates for days not billed yet')).toBeInTheDocument();
        expect(screen.getAllByText(/Billed through Sep 27/).length).toBeGreaterThan(0);
        // the annual budget is left out of the monthly roll-up and said so
        expect(screen.getAllByText(/1 budget is left out of the monthly sum/).length).toBeGreaterThan(0);
        expect(screen.queryByText(/\$26,000/)).toBeNull();
    });
    it('never calls an estimate billed', async () => {
        open('/costs/all', summary(), {...insightsFixture(), fallback_estimate: true});
        expect((await screen.findAllByText(/Estimate · Cost Explorer data unavailable/)).length).toBeGreaterThan(0);
        expect(screen.getAllByLabelText(/estimate$/)[0]).toHaveTextContent('≈ $1,500');
        expect(screen.queryByText(/^Billed through/)).toBeNull();
    });
    it('reads the biggest spenders once per period for the breakdown and the movers', async () => {
        open();
        await screen.findByLabelText(/^\$1,500 /);
        await waitFor(() => expect(context.reporting().listRows).toHaveBeenCalledWith(expect.objectContaining({snapshot_id: 'snapshot', table: 'user', sort_by: 'spend_total', descending: true, paginator: {page_size: 200}})));
    });
});

describe('All costs breakdown', () => {
    it('pages the server-sorted table and links every name to that scope', async () => {
        open('/costs/all?view=breakdown');
        const link = await screen.findByRole('link', {name: 'scientist-a'});
        expect(link).toHaveAttribute('href', expect.stringContaining('user=scientist-a'));
        expect(context.reporting().listRows).toHaveBeenCalledWith(expect.objectContaining({snapshot_id: 'snapshot', table: 'user', paginator: {page_size: 25}}));
    });
    it.each(['REPORT_SNAPSHOT_EXPIRED', 'REPORT_EXPIRED', 'REPORT_SNAPSHOT_NOT_FOUND'])('reloads an expired snapshot only once for %s', async errorCode => {
        open('/costs/all?view=breakdown');
        vi.mocked(context.reporting().listRows).mockRejectedValue({errorCode});
        expect((await screen.findAllByText('The report is no longer available. Refresh to try again.')).length).toBeGreaterThan(0);
        // the current period's snapshot: once, then once more after it expired, never a loop
        expect(vi.mocked(context.reporting().getSummary).mock.calls.filter(([request]) => request.period === 'this_month')).toHaveLength(2);
    });
    it('exports every row from the server and says how many', async () => {
        open('/costs/all?view=breakdown');
        await screen.findByRole('link', {name: 'scientist-a'});
        const csv = vi.spyOn(context.reporting(), 'exportCsv').mockResolvedValue({filename: 'server.csv', content_type: 'text/csv;charset=utf-8', content: 'server content\r\n', row_count: 123, as_of: null});
        vi.stubGlobal('URL', Object.assign(URL, {createObjectURL: vi.fn().mockReturnValue('blob:report'), revokeObjectURL: vi.fn()}));
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        await userEvent.click(screen.getByRole('button', {name: 'Export'}));
        await userEvent.click(screen.getByRole('menuitem', {name: 'Breakdown by user (all rows, CSV)'}));
        expect(csv).toHaveBeenCalledWith(expect.objectContaining({snapshot_id: 'snapshot', table: 'user', sort_by: 'spend_total', descending: true}));
        expect(await screen.findByText('Downloaded 123 rows across all pages.')).toBeInTheDocument();
    });
    it('cancels an export when the selection changes during the request', async () => {
        open('/costs/all?view=breakdown');
        await screen.findByRole('link', {name: 'scientist-a'});
        const pending = deferred<Awaited<ReturnType<ReturnType<typeof context.reporting>['exportCsv']>>>();
        vi.spyOn(context.reporting(), 'exportCsv').mockReturnValueOnce(pending.promise);
        await userEvent.click(screen.getByRole('button', {name: 'Export'}));
        await userEvent.click(screen.getByRole('menuitem', {name: 'Breakdown by user (all rows, CSV)'}));
        await userEvent.click(screen.getByText('Previous period'));
        await act(async () => pending.resolve({filename: 'report.csv', content_type: 'text/csv;charset=utf-8', content: '', row_count: 0, as_of: null}));
        expect(screen.getByRole('status', {name: 'CSV download status'})).toHaveTextContent('CSV download cancelled because the report selection changed. Try again.');
    });
    it('validates custom dates in one place and fetches nothing for them', async () => {
        open('/costs/all?period=custom&start_date=2026-09-10&end_date=2026-09-01');
        expect((await screen.findAllByText('End date must be on or after start date.')).length).toBe(1);
        expect(context.reporting().getSummary).not.toHaveBeenCalled();
    });
});

describe('All costs scope', () => {
    it('shows the overview for one person instead of the breakdown of everyone', async () => {
        vi.spyOn(context.client().myCosts(), 'getUserCosts').mockResolvedValue({currency: 'USD', state: 'ready'} as never);
        vi.spyOn(context.client().myCosts(), 'getUserSummary').mockResolvedValue({currency: 'USD'} as never);
        open('/costs/all?view=breakdown&by=user&user=scientist-a');
        expect(await screen.findByRole('button', {name: 'Remove User: scientist-a'})).toBeInTheDocument();
        expect(screen.queryByRole('link', {name: 'Breakdown'})).toBeNull();
        expect(context.reporting().listRows).not.toHaveBeenCalledWith(expect.objectContaining({paginator: {page_size: 25}}));
    });
    it('scopes the insights to one person and shows a chip to clear it', async () => {
        vi.spyOn(context.client().myCosts(), 'getUserCosts').mockResolvedValue({currency: 'USD', state: 'ready'} as never);
        vi.spyOn(context.client().myCosts(), 'getUserSummary').mockResolvedValue({currency: 'USD'} as never);
        open('/costs/all?user=scientist-a');
        await waitFor(() => expect(context.reporting().getInsights).toHaveBeenLastCalledWith(expect.objectContaining({username: 'scientist-a'})));
        await userEvent.click(await screen.findByRole('button', {name: 'Remove User: scientist-a'}));
        expect(screen.getByTestId('query')).not.toHaveTextContent('user=');
    });
});

describe('All costs: one set of numbers per screen', () => {
    // 29 days at $50, billed through Sep 27: Sep 28 and 29 are estimates inside the $1,450
    const daily = () => {
        const insights = insightsFixture();
        insights.jobs.daily_by_project = [];
        insights.desktops.daily_top_users = [];
        insights.daily_by_facet = Array.from({length: 29}, (_, i) => ({date: `2026-09-${String(i + 1).padStart(2, '0')}`, facet: 'jobs', cost: '50'})) as never;
        insights.billed_through = '2026-09-27';
        insights.budgets = [{...insights.budgets[0], project_id: 'prj-cedar', time_unit: 'MONTHLY', monthly_limit: '2000', monthly_forecast: '1700'}];
        return insights;
    };
    it('quotes the same month-end forecast in the hero, on the chart and in the briefing, and the same month-to-date total', async () => {
        // a phone, where the briefing shows
        const restore = mockViewport(402);
        const {container} = open('/costs/all', summary('snapshot', '1450.00'), daily());
        // billed pace 1350 / 27 = $50 a day: $1,450 + one more day = $1,500 by Sep 30
        expect(await screen.findByLabelText('$1,450 including estimates for days not billed yet')).toBeInTheDocument();
        const paced = await screen.findAllByText(/On pace for \$1,500 by Sep 30/);
        expect(paced.length).toBeGreaterThanOrEqual(1);
        expect(screen.queryByText(/On pace for (?!\$1,500 by Sep 30)/)).toBeNull();
        expect(container.querySelector('[data-testid="burn-end"]')?.textContent).toBe('$1,500');
        // the range is kept on one line with no-break characters
        expect(screen.getByText(/^≈ \$100 of it for Sep\s28\u2060–\u206029, not billed yet$/)).toBeInTheDocument();
        expect(screen.queryByText(/more for Sep/)).toBeNull();
        // budgets are AWS's forecast, said as AWS's: the hero quotes one forecast, ours, and no second percentage
        expect(screen.getByText(/^AWS Budgets forecast 85% of \$2,000 a month/)).toBeInTheDocument();
        expect(screen.queryByText(/of \$2,000 in monthly project budgets/)).toBeNull();
        restore();
    });
});

describe('All costs hero and chart', () => {
    it('ends the burn line on the hero figure even when the daily detail is a little short of the total', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const insights = insightsFixture();
        insights.jobs.daily_by_project = [];
        insights.desktops.daily_top_users = [];
        insights.daily_by_facet = Array.from({length: 29}, (_, i) => ({date: `2026-09-${String(i + 1).padStart(2, '0')}`, facet: 'jobs', cost: '50'})) as never;
        insights.billed_through = '2026-09-29';
        // $1,450 by day under a $1,453 total: 0.2% apart, as desktops by top users were
        const {container} = open('/costs/all?period=last_month', {...summary('snapshot', '1453.00'), period: {...summary().period, period: 'last_month'}}, insights);
        expect(await screen.findByLabelText('$1,453 billed')).toBeInTheDocument();
        await waitFor(() => expect(container.querySelector('.costs-burn__readout')?.textContent).toMatch(/\$1,453 billed/));
    });
    it('names the comparison days up to the day the readout shows, not the whole earlier window', async () => {
        const insights = insightsFixture();
        insights.daily_by_facet = Array.from({length: 29}, (_, i) => ({date: `2026-09-${String(i + 1).padStart(2, '0')}`, facet: 'jobs', cost: '50'})) as never;
        insights.billed_through = '2026-09-29';
        const before = insightsFixture();
        before.period = {start: '2026-08-01', end: '2026-08-31', label: 'August'};
        before.daily_by_facet = Array.from({length: 31}, (_, i) => ({date: `2026-08-${String(i + 1).padStart(2, '0')}`, facet: 'jobs', cost: '10'})) as never;
        const {container} = open('/costs/all?period=last_month', {...summary('snapshot', '1450.00'), period: {...summary().period, period: 'last_month'}}, insights, before);
        await screen.findByLabelText('$1,450 billed');
        const chart = container.querySelector('.costs-burn__svg')!;
        await waitFor(() => expect(container.querySelector('.costs-burn__readout')?.textContent).toMatch(/· Aug\s1\u2060?–\u2060?29 \$290$/));
        fireEvent.keyDown(chart, {key: 'Home'});
        await waitFor(() => expect(container.querySelector('.costs-burn__readout')?.textContent).toMatch(/· Aug\s1 \$10\.00$/));
    });
});

describe('All costs reading order', () => {
    it('reads budgets, who drives spend, biggest changes, waste, daily, storage on a tablet and on a desktop', async () => {
        for (const width of [820, 1440]) {
            const restore = mockViewport(width);
            const insights = insightsFixture();
            insights.storage.by_category = [{category: 'files', cost: '5.50'}] as never;
            const {container, unmount} = open('/costs/all', summary(), insights);
            await waitFor(() => expect(container.querySelector('.costs-area--storage > *')).not.toBeNull());
            const order = [...container.querySelectorAll('.costs-flow > *')].map(panel => panel.className.replace('costs-area--', ''));
            expect(order, String(width)).toEqual(['burn', 'breakdown', 'movers', 'waste', 'daily', 'storage']);
            unmount();
            restore();
        }
    });
});

describe('All costs comparison window', () => {
    it('compares as many days as the period holds, even when the viewer\'s clock is a day behind its end', async () => {
        // 04:00 UTC on Dec 17 is still Dec 16 in Los Angeles; the period the server resolved runs Dec 1–17
        vi.useFakeTimers({toFake: ['Date'], now: Date.parse('2026-12-17T04:00:00Z')});
        try {
            const result = {...summary(), timezone: 'America/Los_Angeles', period: {...summary().period, start_date: '2026-12-01', end_date: '2026-12-17'}};
            const getInsights = vi.spyOn(context.reporting(), 'getInsights');
            open('/costs/all', result);
            await waitFor(() => expect(getInsights).toHaveBeenCalledWith(expect.objectContaining({period: 'custom', start_date: '2026-11-01', end_date: '2026-11-17'})));
            expect(getInsights).not.toHaveBeenCalledWith(expect.objectContaining({end_date: '2026-11-16'}));
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('All costs project scope', () => {
    const scoped = () => {
        const insights = insightsFixture();
        insights.budgets = [{...insights.budgets[0], project: 'Project Cedar', project_id: 'prj-cedar'}];
        insights.jobs.by_user = [{name: 'scientist-a', cost: '900', count: 3, share_pct: 100}];
        return insights;
    };
    it('finds the project budget by its key, reads its own row and never shows a share over 100%', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: [{project_id: 'prj-cedar', name: 'cedar', title: 'Project Cedar'}], paginator: {}} as never);
        open('/costs/all?project=prj-cedar', summary(), scoped());
        vi.mocked(context.reporting().listRows).mockImplementation(async request => request.project ? rows([{...row('prj-cedar', '1000.00'), label: 'Project Cedar'}]) : rows([row('scientist-a', '2350.00')]));
        expect(await screen.findByRole('button', {name: 'Remove Project: Project Cedar'})).toBeInTheDocument();
        await waitFor(() => expect(context.reporting().listRows).toHaveBeenCalledWith(expect.objectContaining({table: 'project', project: 'prj-cedar', paginator: {page_size: 1}})));
        expect(screen.queryByText(/This project has no AWS budget|No project has an AWS budget/)).toBeNull();
        expect(screen.getAllByText('Research').length).toBeGreaterThan(0);
        expect(screen.queryByText(/2\d\d%/)).toBeNull();
        expect(screen.queryByRole('radio', {name: 'Project'})).toBeNull();
    });
    it('calls a project total job spend and never shows $0 for spend no project carries', async () => {
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: [{project_id: 'prj-cedar', name: 'cedar', title: 'Project Cedar'}], paginator: {}} as never);
        open('/costs/all?project=prj-cedar', summary(), scoped());
        vi.mocked(context.reporting().listRows).mockImplementation(async request => request.project ? rows([{...row('prj-cedar', '1000.00'), label: 'Project Cedar'}]) : rows([row('scientist-a', '2350.00')]));
        expect(await screen.findByRole('heading', {name: /^Project Cedar: .*job spend/})).toBeInTheDocument();
        const mix = await screen.findByRole('region', {name: 'What the money paid for'});
        // desktops and storage are always listed; AI and disks only when the project row carries them
        expect(within(mix).getAllByText('Not attributed to projects')).toHaveLength(2);
        expect(within(mix).queryByText('$0.00')).toBeNull();
    });
    it('resolves a project named by its name or title to its id, and says so when no project matches', async () => {
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: [{project_id: 'prj-cedar', name: 'cedar', title: 'Project Cedar'}], paginator: {}} as never);
        const {unmount} = open('/costs/all?project=Project%20Cedar', summary(), scoped());
        await waitFor(() => expect(screen.getByTestId('query')).toHaveTextContent('project=prj-cedar'));
        await waitFor(() => expect(context.reporting().getInsights).toHaveBeenCalledWith(expect.objectContaining({project: 'prj-cedar'})));
        // never asked for a scope by its display name
        expect(context.reporting().getInsights).not.toHaveBeenCalledWith(expect.objectContaining({project: 'Project Cedar'}));
        unmount();
        vi.mocked(context.reporting().getInsights).mockClear();
        open('/costs/all?project=cfd-aero', summary(), scoped());
        expect(await screen.findByRole('heading', {name: 'No project called "cfd-aero"'})).toBeInTheDocument();
        expect(screen.queryByText(/No spend recorded|On pace for/)).toBeNull();
        expect(context.reporting().getInsights).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole('button', {name: 'Clear filter'}));
        expect(screen.getByTestId('query')).not.toHaveTextContent('project=');
    });
    // a project's job rows are at the cluster's rate and its total is its bill: an Adjustment to billed reconciles them
    const billed = (rowsCost: string, adjustment: string) => {
        const insights = scoped();
        const jobs = insights.jobs, rows = Number(rowsCost) > 0;
        insights.jobs = {...jobs, cost: '400.00', billed_adjustment: adjustment, efficiency_cost: rowsCost, wasted_cost: rows ? '1200.00' : '0.00', jobs_with_efficiency: rows ? 3 : 0, count: rows ? 3 : 0,
            by_user: rows ? [{name: 'scientist-a', cost: rowsCost, count: 3, share_pct: 100}] : [], costliest: rows ? jobs.costliest : [], least_efficient: rows ? jobs.least_efficient : []};
        insights.desktops = {...insights.desktops, cost: null, idle_cost: null, desktops_with_activity: 0, least_efficient: []};
        return insights;
    };
    const openProject = (insights: ReportingInsights) => {
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({listing: [{project_id: 'prj-cedar', name: 'cedar', title: 'Project Cedar'}], paginator: {}} as never);
        open('/costs/all?project=prj-cedar', summary(), insights);
        vi.mocked(context.reporting().listRows).mockImplementation(async request => request.project ? rows([{...row('prj-cedar', '400.00'), label: 'Project Cedar'}]) : rows([row('scientist-a', '2350.00')]));
    };
    it('takes the rows to the project bill with an Adjustment to billed, and reads waste as a share of the measured jobs', async () => {
        openProject(billed('1524.22', '-1124.22'));
        const split = (await screen.findByRole('table', {name: 'Who and what drives spend'}));
        expect(within(split).getByText('Adjustment to billed').closest('tr')).toHaveTextContent('\u2212$1,124');
        expect(within(split).getByText('Job spend').closest('tr')).toHaveTextContent('$400');
        const waste = (screen.getByRole('heading', {name: 'Waste'})).closest('section') as HTMLElement;
        // $1,200 of $1,524 measured, never 300% of the $400 billed
        expect(waste).toHaveTextContent('79% of measured job cost');
        expect(screen.queryByText(/\d{3,}% of/)).toBeNull();
    });
    it('shows a project billed for jobs none of which finished in the period as all adjustment', async () => {
        openProject(billed('0.00', '400.00'));
        const split = (await screen.findByRole('table', {name: 'Who and what drives spend'}));
        expect(within(split).getByText('Adjustment to billed').closest('tr')).toHaveTextContent('+$400');
        const waste = (screen.getByRole('heading', {name: 'Waste'})).closest('section') as HTMLElement;
        expect(waste).toHaveTextContent('No job of this project with efficiency figures finished in this period');
    });
    it('links a budget to the project key, so the drill lands on a populated scope', async () => {
        open('/costs/all', summary(), scoped());
        const links = await screen.findAllByRole('link', {name: 'Project Cedar'});
        expect(links.some(link => link.getAttribute('href')?.includes('project=prj-cedar'))).toBe(true);
        expect(links.every(link => !link.getAttribute('href')?.includes('project=Project'))).toBe(true);
    });
});

describe('All costs breakdown by a split the table lacks', () => {
    it('shows users and says where the queue split lives', async () => {
        open('/costs/all?view=breakdown&by=queue');
        await waitFor(() => expect(screen.getByTestId('query')).toHaveTextContent('by=user'));
        expect(await screen.findByText(/Spend by queue is on the Jobs view/)).toBeInTheDocument();
        expect(screen.getByRole('link', {name: 'Open Jobs'})).toHaveAttribute('href', expect.stringContaining('view=jobs'));
    });
});

describe('All costs waste', () => {
    it('names people from the listed jobs and says so, so a name is never read as that person\'s whole waste', async () => {
        open('/costs/all');
        const panel = (await screen.findByRole('heading', {name: 'Waste'})).closest('section') as HTMLElement;
        expect(within(panel).getByText('Most in the 1 listed job:', {exact: false})).toBeInTheDocument();
    });
});

describe('All costs user scope', () => {
    it("lists only that person's projects, compares them with their own projects' budgets and leaves out platform movers", async () => {
        vi.spyOn(context.client().myCosts(), 'getUserCosts').mockResolvedValue({currency: 'USD', state: 'ready', current: {start_date: '2026-09-01', end_date: '2026-09-29', total: 300, jobs: {amount: 200}, desktops: {amount: 0}, desktop_disks: {amount: 0}, shared_storage: {amount: 100, status: 'estimated_share'}, ai: {amount: 0}, disks: [{state: 'stopped', amount: 4.8}]}} as never);
        vi.spyOn(context.client().myCosts(), 'getUserSummary').mockResolvedValue({currency: 'USD'} as never);
        const insights = insightsFixture();
        insights.budgets = [{...insights.budgets[0], project: 'Project Cedar', project_id: 'prj-cedar', monthly_limit: '2000', monthly_forecast: '1800', time_unit: 'MONTHLY'}];
        const restore = mockViewport(402);
        open('/costs/all?user=scientist-a', summary(), insights);
        vi.mocked(context.reporting().listRows).mockImplementation(async request => request.username ? rows([row('scientist-a', '900.00')]) : rows([row('scientist-a', '900.00'), row('someone-else', '5000.00')]));
        expect(await screen.findByText(/Their projects' budgets: AWS forecast \$1,800 of \$2,000 a month/)).toBeInTheDocument();
        expect(screen.queryByText(/of monthly budgets/)).toBeNull();
        expect(screen.queryByText(/Biggest change/)).toBeNull();
        expect(screen.queryByText('someone-else')).toBeNull();
        expect(screen.getAllByText('Project Cedar').length).toBeGreaterThan(0);
        // storage carries the same basis as on their My costs: an estimated share
        const storage = screen.getByRole('link', {name: /^Storage:/});
        expect(storage).toHaveTextContent('≈');
        // the disks of the person's stopped desktop, as on their My costs
        expect((await screen.findAllByText(/\$4\.80/)).length).toBeGreaterThan(0);
        restore();
    });    it('says "your" when the person in scope is the one signed in', async () => {
        vi.spyOn(context.client().myCosts(), 'getUserCosts').mockResolvedValue({currency: 'USD', state: 'ready'} as never);
        vi.spyOn(context.client().myCosts(), 'getUserSummary').mockResolvedValue({currency: 'USD'} as never);
        vi.spyOn(context.auth(), 'getUsername').mockReturnValue('scientist-a');
        const insights = insightsFixture();
        insights.storage.by_category = [{category: 'files', cost: '5.50'}] as never;
        insights.budgets = [{...insights.budgets[0], project: 'Project Cedar', project_id: 'prj-cedar', monthly_limit: '2000', monthly_forecast: '1800', time_unit: 'MONTHLY'}];
        const restore = mockViewport(402);
        open('/costs/all?user=scientist-a', summary(), insights);
        expect(await screen.findByText(/Your projects' budgets: AWS forecast/)).toBeInTheDocument();
        expect(screen.queryByText(/Their projects' budgets/)).toBeNull();
        expect(screen.queryByText(/^Their share/)).toBeNull();
        expect(screen.getByText(/^Your share of each line is your quota bytes/)).toBeInTheDocument();
        restore();
    });
});
