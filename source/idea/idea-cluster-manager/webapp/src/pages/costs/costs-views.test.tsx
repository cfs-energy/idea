import {ReactElement} from 'react';
import {render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import {vi} from 'vitest';
import {initTestAppContext, mockViewport} from '../../test-support';
import {insightsFixture} from '../reporting/insights-fixture';
import {GetMyCostsSummaryResult} from '../../client/data-model';
import {AiView, DesktopsView, JobsView, StorageView} from './costs-views';
import {BreakdownPanel, BudgetBurn} from './costs-panels';
import {CostsCrumb} from './costs-chrome';
import {ReportingMetric} from '../reporting/reporting-table';
import {ReportingBudget} from '../../client/reporting-model';

// one person's sessions, jobs and AI, as Costs.GetUserSummary and MyCosts.GetSummary return them
const summary = (): GetMyCostsSummaryResult => ({
    currency: 'USD',
    ai: {invocations: 3, total_tokens: 300, cost: 12.5, projects: [{project_id: 'project-1', project_title: 'Project A', invocations: 3, total_tokens: 300, cost: 12.5,
        by_model: [{model_id: 'vendor-a.model-1', invocations: 3, total_tokens: 300, cost: 12.5}]}]},
    jobs: {job_count: 3, cost: 8.25, unpriced_jobs: 1, recent_jobs: [{job_id: '101', name: 'solve', queue: 'normal', project: 'project-a', end_time: '2026-08-30T10:00:00+00:00', cost: 4.5}]},
    desktops: {session_count: 3, hours: 6.5, cost: 0.65, unpriced_sessions: 2, usage_unknown_sessions: 1, sessions: [
        {idea_session_id: 'sess-1', name: 'desktop-one', instance_type: 'm5.large', state: 'STOPPED', hours: 4.5, cost: 0.45, stop_time_estimated: true},
        {idea_session_id: 'sess-2', name: 'desktop-two', instance_type: 'zz.unknown', state: 'STOPPED', hours: 2, price_unavailable: true},
        {idea_session_id: 'sess-3', name: 'desktop-three', instance_type: 'm5.large', state: 'TERMINATED', hours: 0, usage_unknown: true}
    ]}
} as GetMyCostsSummaryResult);
const view = (ui: ReactElement) => {initTestAppContext(); return render(<MemoryRouter>{ui}</MemoryRouter>);};

it('lists sessions with inferred stop times, missing prices and unknown usage, and says what the total leaves out', () => {
    view(<DesktopsView insights={insightsFixture()} timezone="UTC" personal scoped summary={summary()}/>);
    const table = screen.getByRole('table', {name: 'Desktop sessions'});
    expect(within(table).getByRole('row', {name: /desktop-one/})).toHaveTextContent('(estimated)');
    expect(within(table).getByRole('row', {name: /desktop-two/})).toHaveTextContent('Price not available');
    expect(within(table).getByRole('row', {name: /desktop-three/})).toHaveTextContent('Not priced');
    expect(screen.getByText('2 of 3 sessions could not be priced and are not in this total (1 deleted before usage history existed).')).toBeInTheDocument();
});

it('lists the most recent jobs and the jobs that could not be priced', () => {
    view(<JobsView insights={insightsFixture()} timezone="UTC" personal scoped sort="cost" onSort={() => undefined} summary={summary()}/>);
    expect(within(screen.getByRole('table', {name: 'Most recent jobs'})).getByText('solve')).toBeInTheDocument();
    expect(screen.getByText('1 of 3 jobs could not be priced and are not in this total.')).toBeInTheDocument();
});

it('expands an AI project to its models', async () => {
    view(<AiView summary={summary()} currency="USD"/>);
    const grid = screen.getByRole('treegrid', {name: 'AI by project and model'});
    expect(within(grid).queryByText('vendor-a.model-1')).toBeNull();
    await userEvent.click(within(grid).getByRole('button', {name: 'Show models for Project A'}));
    expect(within(grid).getByText('vendor-a.model-1')).toBeInTheDocument();
});

it('never shows more idle hours than desktop hours', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const insights = insightsFixture();
    insights.desktops = {...insights.desktops, hours: 239, idle_hours: 511};
    view(<DesktopsView insights={insights} timezone="UTC"/>);
    expect(screen.getByRole('heading', {level: 3, name: /Desktop hours/})).toBeInTheDocument();
    expect(screen.queryByRole('heading', {level: 3, name: /Idle hours/})).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
});

it('lists recent jobs newest first with readable dates, and states in words', () => {
    const data = summary();
    data.jobs!.recent_jobs = [
        {job_id: '1', name: 'older', end_time: '2026-08-01T10:00:00+00:00', cost: 1},
        {job_id: '2', name: 'newer', end_time: '2026-08-30T10:00:00+00:00', cost: 2}
    ];
    view(<JobsView insights={insightsFixture()} timezone="UTC" personal scoped sort="cost" onSort={() => undefined} summary={data}/>);
    const rows = within(screen.getByRole('table', {name: 'Most recent jobs'})).getAllByRole('row').slice(1);
    expect(rows.map(row => row.querySelector('th')?.textContent)).toEqual(['newer', 'older']);
    expect(rows[0]).not.toHaveTextContent('T10:00:00');
    expect(within(rows[0]).getByRole('link', {name: 'newer'})).toHaveAttribute('href', '#/home/completed-jobs?job_id=2');
    view(<DesktopsView insights={insightsFixture()} timezone="UTC" personal scoped summary={summary()}/>);
    expect(within(screen.getByRole('table', {name: 'Desktop sessions'})).getAllByText('Stopped').length).toBe(2);
});

it('ranks AI by cost and totals it', () => {
    view(<AiView currency="USD" users={[
        {username: 'small', ai_cost: 1, ai_requests: 10, ai_tokens: 100},
        {username: 'big', ai_cost: 9, ai_requests: 5, ai_tokens: 50}
    ] as never}/>);
    const rows = within(screen.getByRole('table', {name: 'AI by user'})).getAllByRole('row');
    expect(rows.map(row => row.querySelector('th')?.textContent)).toEqual(['User', 'big', 'small', 'Total']);
    expect(rows.at(-1)).toHaveTextContent('15');
});

it('summarises budgets without rows when the full table sits elsewhere, naming the budgets that need attention', () => {
    const budget = (spent: number, forecast: number) => ({limit: '100.00', spent: String(spent), forecast: String(forecast), pct_at_forecast: forecast, headroom: String(100 - forecast)});
    // the status follows the figures the row shows, whatever the server's word: a 114% forecast is over, not near
    view(<BudgetBurn currency="USD" rows={false} more={<a href="#budget-table">All 3 budgets</a>} budgets={[
        {...budget(110, 130), project: 'Cedar', budget_name: 'Cedar', status: 'over'},
        {...budget(97, 114), project: 'Dogwood', budget_name: 'Dogwood', status: 'watch'},
        {...budget(50, 90), project: 'Birch', budget_name: 'Birch', status: 'watch'},
        {...budget(40, 50), project: 'Aspen', budget_name: 'Aspen', status: 'ok'},
    ] as ReportingBudget[]}/>);
    expect(screen.getByText('Over: Cedar · Forecast over: Dogwood · Near: Birch')).toBeVisible();
    expect(screen.getByText('2 over or forecast over · 1 near')).toBeVisible();
    expect(screen.queryByText('Aspen')).not.toBeInTheDocument();
    expect(screen.getByRole('link', {name: 'All 3 budgets'})).toHaveAttribute('href', '#budget-table');
});

it('adds up to its total: a server Other row goes last and spend no row names is shown as Not attributed', () => {
    view(<BreakdownPanel title="Who" options={[{id: 'user', text: 'User'}]} selected="user" onSelect={() => undefined} currency="USD" totalLabel="Job spend" total={1389}
        rows={[{key: 'Other', name: 'Other', value: 300}, {key: 'a', name: 'Ada', value: 600}, {key: 'b', name: 'Ben', value: 137}]}/>);
    const rows = within(screen.getByRole('table', {name: 'Who'})).getAllByRole('row').map(row => row.textContent);
    expect(rows.slice(1, 4).map(text => text?.split('$')[0].replace(/\d+%$/, ''))).toEqual(['Ada', 'Ben', 'Other']);
    expect(rows.at(-2)).toContain('Not attributed');
    expect(rows.at(-2)).toContain('$352');
    expect(rows.at(-1)).toContain('$1,389');
});

it('reconciles a person\'s rows at the cluster rate to their bill with an Adjustment to billed row, either sign', () => {
    view(<BreakdownPanel title="Where" options={[{id: 'project', text: 'Project'}]} selected="project" onSelect={() => undefined} currency="USD" totalLabel="Job spend" total={1000} adjustment={-100}
        rows={[{key: 'a', name: 'Ada', value: 600}, {key: 'b', name: 'Ben', value: 500}]}/>);
    const rows = within(screen.getByRole('table', {name: 'Where'})).getAllByRole('row').map(row => row.textContent ?? '');
    expect(rows.some(text => text.includes('Not attributed'))).toBe(false);
    expect(rows.at(-2)).toContain('Adjustment to billed');
    expect(rows.at(-2)).toContain('\u2212$100');
    expect(rows.at(-1)).toContain('$1,000');
});

it('gives every row a share of the rows, never of the bill, and the adjustment none', () => {
    view(<BreakdownPanel title="Where" options={[{id: 'project', text: 'Project'}]} selected="project" onSelect={() => undefined} currency="USD" totalLabel="Job spend" total={1000} adjustment={200}
        rows={[{key: 'a', name: 'Ada', value: 600}, {key: 'b', name: 'Ben', value: 200}]}/>);
    const rows = within(screen.getByRole('table', {name: 'Where'})).getAllByRole('row').map(row => row.textContent ?? '');
    expect(rows[1]).toContain('75%');
    expect(rows[2]).toContain('25%');
    expect(rows.at(-2)).toContain('Adjustment to billed');
    expect(rows.at(-2)).not.toMatch(/%/);
    expect(screen.getByText(/Shares are of the \$800 the rows add up to/)).toBeVisible();
});

it('ranks by a menu on a phone, so no switch is cut off at the card edge', () => {
    const restore = mockViewport(375);
    try {
        view(<JobsView insights={insightsFixture()} timezone="UTC" sort="cost" onSort={() => undefined}/>);
        expect(screen.queryByRole('group', {name: 'Rank by'})).toBeNull();
        expect(screen.getByRole('button', {name: /Rank by/})).toBeInTheDocument();
    } finally { restore(); }
});

it('shows the jobs adjustment under the bars and says the rows are at one cluster-wide rate', () => {
    const insights = insightsFixture();
    insights.jobs = {...insights.jobs, cost: '1500.00', billed_adjustment: '-24.22', efficiency_cost: '1524.22'};
    view(<JobsView insights={insights} timezone="UTC" personal scoped sort="cost" onSort={() => undefined}/>);
    expect(screen.getByText('Adjustment to billed').closest('p')).toHaveTextContent('\u2212$24.22');
    expect(screen.getByText(/one cluster-wide rate/)).toHaveTextContent('They add up to $1,524; Adjustment to billed takes them to the $1,500 billed to you.');
});

it('says rows are at list price while the cluster-wide rate is not ready', () => {
    const insights = insightsFixture();
    insights.unavailable = ['cluster_rate'];
    view(<JobsView insights={insights} timezone="UTC" personal scoped sort="cost" onSort={() => undefined}/>);
    const alert = screen.getByText(/at list price while the cluster-wide rate is worked out/);
    expect(alert).not.toHaveTextContent("couldn't read");
});

it('shows no adjustment where there is none', () => {
    view(<JobsView insights={insightsFixture()} timezone="UTC" sort="cost" onSort={() => undefined}/>);
    expect(screen.queryByText('Adjustment to billed')).toBeNull();
});

describe('one figure, one word, on every surface', () => {
    it("says desktop spend split by project is not part of project totals, which hold job spend only", () => {
        view(<DesktopsView insights={insightsFixture()} timezone="UTC" personal scoped/>);
        expect(screen.getByText("Desktop cost by the desktop's project")).toBeInTheDocument();
        expect(screen.getByText(/Not counted in project totals, which hold job spend only\./)).toBeInTheDocument();
        expect(screen.queryByText('Desktop cost by project')).toBeNull();
    });
    it("says 'their share' about another person's storage and 'your share' about the viewer's", () => {
        const insights = insightsFixture();
        insights.storage.by_category = [{category: 'ssd', cost: '3'}, {category: 'capacity_pool', cost: '2.5'}] as never;
        const {unmount} = view(<StorageView insights={insights} timezone="UTC" scoped/>);
        expect(screen.getByText(/^Their share of each line is their quota bytes/)).toBeInTheDocument();
        expect(screen.queryByText(/Your share/)).toBeNull();
        unmount();
        view(<StorageView insights={insights} timezone="UTC" personal scoped/>);
        expect(screen.getByText(/^Your share of each line is your quota bytes/)).toBeInTheDocument();
    });
    it("gives a desktop disk its desktop's state as Desktop sessions says it", () => {
        const sessions = summary();
        sessions.desktops!.sessions![0] = {...sessions.desktops!.sessions![0], name: 'Design desktop', state: 'RESUMING'};
        view(<DesktopsView insights={insightsFixture()} timezone="UTC" personal scoped summary={sessions}
            disks={[{volume_id: 'vol-1', desktop: 'Design desktop', state: 'stopped', size_gb: 100, volume_type: 'gp3', amount: 8, gb_month_rate: 0.08}]}/>);
        const disks = screen.getByRole('table', {name: 'Desktop disks'});
        expect(within(disks).getByText('Resuming')).toBeInTheDocument();
        expect(within(disks).queryByText('Stopped')).toBeNull();
    });
    it('says how many idle desktops there are when the list is the top 25', () => {
        const insights = insightsFixture();
        insights.desktops.idle_desktops = 40;
        view(<DesktopsView insights={insights} timezone="UTC"/>);
        expect(screen.getByText('Top 1 of 40 by idle time.')).toBeInTheDocument();
    });
    it('says what the listed jobs cover instead of claiming they match the total', () => {
        const insights = insightsFixture();
        insights.jobs.cost = '27847';
        insights.jobs.efficiency_cost = '740';
        view(<JobsView insights={insights} timezone="UTC" sort="cost" onSort={() => undefined}/>);
        expect(screen.getByText(/cover \$740 of \$27,847\./)).toBeInTheDocument();
        expect(screen.queryByText(/scaled to match/)).toBeNull();
    });
    it('calls the budget sum a monthly equivalent and names each budget period', () => {
        const budget = (unit: ReportingBudget['time_unit'], limit: string, monthly: string) => ({project: `P ${unit}`, budget_name: `P ${unit}`, limit, spent: '10', forecast: '20',
            pct_at_forecast: 10, headroom: '0', status: 'ok' as const, time_unit: unit, monthly_limit: monthly, monthly_forecast: '5'});
        view(<BudgetBurn currency="USD" budgets={[budget('MONTHLY', '1000', '1000'), budget('ANNUALLY', '30000', '2500'), budget('QUARTERLY', '7500', '2500')]}/>);
        expect(screen.getByText(/^Monthly equivalent: AWS Budgets forecast \$15\.00 of \$6,000 a month/)).toBeInTheDocument();
        expect(screen.getByText('Annual and quarterly budgets count as 1/12 and 1/3.')).toBeInTheDocument();
        expect(screen.getByText('annual budget · ≈ $2,500 a month')).toBeInTheDocument();
        expect(screen.getByText('monthly budget')).toBeInTheDocument();
    });
    it('lists every budget its counts line names, even past the short list', () => {
        const budget = (name: string, spent: string, forecast: string) => ({project: name, budget_name: name, limit: '1000', spent, forecast, pct_at_forecast: Number(forecast) / 10,
            headroom: null, status: 'ok' as const, time_unit: 'MONTHLY' as const, monthly_limit: '1000', monthly_forecast: forecast});
        view(<BudgetBurn currency="USD" max={3} budgets={[budget('A', '1200', '1500'), budget('B', '900', '1300'), budget('C', '700', '1100'), budget('D', '600', '900'), budget('E', '100', '200')]}/>);
        expect(screen.getByText('3 over or forecast over · 1 near')).toBeInTheDocument();
        ['A', 'B', 'C', 'D'].forEach(name => expect(screen.getByText(name)).toBeInTheDocument());
        expect(screen.queryByText('E')).toBeNull();
    });
    it("sets a monthly budget's AWS figure beside the project's Cost Explorer spend when they differ", () => {
        view(<BudgetBurn currency="USD" costExplorer={12023} budgets={[{project: 'CFD Aero', budget_name: 'cfd', limit: '40000', spent: '25200', forecast: '29736', pct_at_forecast: 74,
            headroom: '10264', status: 'ok', time_unit: 'MONTHLY', monthly_limit: '40000', monthly_forecast: '29736'}]}/>);
        expect(screen.getByText(/^AWS Budgets counts \$25,200; Cost Explorer shows \$12,023 for this project\./)).toBeInTheDocument();
    });
    it('says a period that ends before the bill is billed through its last day, never "fully billed"', () => {
        view(<CostsCrumb start="2026-11-01" end="2026-11-30" billedThrough="2026-12-13"/>);
        expect(screen.getByText(/Nov 1 – Nov 30, 2026 · Billed through Nov 30/)).toBeInTheDocument();
        expect(screen.queryByText(/Billed through Dec 13/)).toBeNull();
    });
});

it('marks an estimated breakdown cell with ≈, but not an exact zero', () => {
    const {container, rerender} = render(<ReportingMetric value="44.75" estimate/>);
    expect(container).toHaveTextContent('≈ $44.75');
    rerender(<ReportingMetric value="0" estimate/>);
    expect(container.textContent).toBe('$0');
});
