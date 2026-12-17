import {render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {readPreferences, savePreferences} from './insights-table';
import {csvCell} from '../../common/csv';
import {DailySpend, desktopHint, EfficiencyTiles, JobsTable, jobHint, MetricTile, mergeJobs, StorageByType} from './insights-components';
import {BudgetsTable} from '../costs/costs-panels';
import {DesktopsView, JobsView, StorageView} from '../costs/costs-views';
import {waste} from '../costs/costs-data';
import {ReportingInsights} from '../../client/reporting-model';

// the views a tab of either Costs page renders
function InsightTab({tab, insights, timezone, personal = false}: {tab: string; insights: ReportingInsights; timezone: string; personal?: boolean}) {
    if (tab === 'jobs') return <JobsView insights={insights} timezone={timezone} personal={personal} scoped={personal} sort="cost" onSort={() => undefined}/>;
    if (tab === 'desktops') return <DesktopsView insights={insights} timezone={timezone} personal={personal} scoped={personal}/>;
    return <StorageView insights={insights} timezone={timezone} personal={personal} scoped={personal}/>;
}
import {exampleDesktop, exampleJob, insightsFixture} from './insights-fixture';
import {money} from './reporting-format';

// the word follows the figures the row shows (spent, and the forecast the bar and percentage show), not a separate server word
it.each([
    ['1000.00', '1200.00', 60, 'Within budget', '800'],
    ['1500.00', '1800.00', 90, 'Near budget', '200'],
    ['1940.00', '2280.00', 114, 'Forecast over', '-280'],
    ['2100.00', '2400.00', 120, 'Over budget', '-400']
] as const)('spent %s with a forecast of %s (%i%%) reads %s, with headroom as limit minus forecast', (spent, forecast, pct, label, headroom) => {
    render(<BudgetsTable budgets={[{...insightsFixture().budgets[0], spent, forecast, pct_at_forecast: pct, status: 'ok', headroom: '999.00'}]} currency="USD"/>);
    expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('meter', {name: 'Project Cedar budget'})[0]).toHaveAttribute('aria-valuenow', String(pct));
    expect(screen.getAllByText(money(headroom, 'USD')).length).toBeGreaterThan(0);
});
it('shows a budget status it does not know as unknown instead of failing the page', () => {
    render(<BudgetsTable budgets={[{...insightsFixture().budgets[0], limit: null as never, status: 'paused' as 'ok'}]} currency="USD"/>);
    expect(screen.getAllByText('Status not known').length).toBeGreaterThan(0);
});
it('hides the budget table without budgets and shows a dash for a missing forecast', () => {
    const {rerender} = render(<BudgetsTable budgets={[]} currency="USD"/>);
    expect(screen.queryByText('Project budgets')).toBeNull();
    rerender(<BudgetsTable budgets={[{...insightsFixture().budgets[0], forecast: null, pct_at_forecast: null, headroom: null}]} currency="USD"/>);
    expect(screen.getAllByRole('img', {name: 'No data'}).length).toBeGreaterThan(0);
});
it('hides efficiency tiles with no data and keeps measured zero', () => {
    render(<EfficiencyTiles jobs={{...insightsFixture().jobs, cpu_efficiency_pct: 0, cpu_efficiency_weighted_pct: null, memory_efficiency_pct: null, walltime_efficiency_pct: null, wasted_core_hours: null, wasted_cost: null}} currency="USD"/>);
    expect(screen.getByText('0%')).toBeInTheDocument();
    expect(screen.queryByText('Memory use')).toBeNull();
    expect(screen.queryByText('Unused core-hours')).toBeNull();
});
it('sorts job costs numerically, filters, and paginates at 25 rows', async () => {
    const rows = Array.from({length: 30}, (_, i) => ({...exampleJob, job_id: `job-${i}`, cost: String(i), name: `Study ${i}`}));
    render(<JobsTable title="Costliest jobs" rows={rows} currency="USD" timezone="America/New_York"/>);
    const table = screen.getByRole('table', {name: 'Costliest jobs'});
    expect(within(table).getAllByRole('row')).toHaveLength(26);
    expect(within(table).getAllByRole('row')[1]).toHaveTextContent('Study 29');
    // a list longer than a screen repeats its pager under the rows: either one pages
    expect(screen.getAllByRole('button', {name: 'Next page'})).toHaveLength(2);
    await userEvent.click(screen.getAllByRole('button', {name: 'Next page'})[0]);
    expect(within(table).getAllByRole('row')).toHaveLength(6);
    await userEvent.type(screen.getByRole('searchbox', {name: 'Find in Costliest jobs'}), 'Study 28');
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText('Study 28')).toBeInTheDocument();
});

it('exports numeric corrections and safely quotes text cells', () => {
    expect(csvCell(-2.5)).toBe('"-2.5"');
    expect(csvCell('Study "A"')).toBe('"Study ""A"""');
    expect(csvCell('=2+2')).toBe('"\'=2+2"');
});

beforeEach(() => localStorage.clear());
it.each([
    [0, 36, 'Requested 36 cores, used less than 1. Try ncpus=1.'],
    [1, 36, 'Requested 36 cores, used about 1. Try ncpus=2.'],
    [2.41, 36, 'Requested 36 cores, used about 2.4. Try ncpus=4.'],
    [17.99, 36, 'Requested 36 cores, used about 18. Try ncpus=23.'],
    [18, 36, null], [19, 36, null], [null, 36, null], [1, null, null], [0, 0, null]
])('coaches CPU use %s of %s cores at the strict threshold', (used, requested, hint) => {
    expect(jobHint({...exampleJob, used_cores: used as number | null, requested_cores: requested as number | null, peak_memory_gib: null})).toBe(hint);
});
it('coaches memory only with both values and low use', () => {
    expect(jobHint({...exampleJob, used_cores: null})).toBe('Requested 64 GiB, peak 3 GiB.');
    expect(jobHint({...exampleJob, used_cores: null, peak_memory_gib: 32})).toBeNull();
    expect(jobHint({...exampleJob, used_cores: null, requested_memory_gib: null})).toBeNull();
    expect(jobHint({...exampleJob, used_cores: null, requested_memory_gib: null, instance_memory_gib: 72, instance_type: 'c5.9xlarge'})).toBe('Peak 3 GiB of 72 GiB on c5.9xlarge. A smaller instance type would do.');
    expect(jobHint({...exampleJob, used_cores: null, requested_memory_gib: null, instance_memory_gib: 4})).toBeNull();
});
it('says what unused cores cost, against the measured jobs, and leaves out an impossible ratio', () => {
    const data = insightsFixture();
    expect(waste({...data, jobs: {...data.jobs, cost: '3.46', wasted_cost: '2.23'}}, 100).cores?.cost).toBe(2.23);
    expect(waste({...data, jobs: {...data.jobs, jobs_with_efficiency: 0}}, 100).cores).toBeUndefined();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // the same population on both sides: unused at 98% or more of it is a broken measurement, not a finding
    expect(waste({...data, jobs: {...data.jobs, efficiency_cost: '0.48', wasted_cost: '0.48'}}, 100).cores).toBeUndefined();
    expect(warn).toHaveBeenCalled();
});
it('uses a heading for the tile label and ordinary text for its value', () => {
    render(<MetricTile title="Job spend" value="$3.46" info="Costs for this period."/>);
    expect(screen.getByRole('heading', {level: 3, name: /Job spend/})).toBeInTheDocument();
    expect(screen.queryByRole('heading', {name: '$3.46'})).toBeNull();
});
it('keeps job columns in coaching order and links to the existing completed-job detail panel', () => {
    render(<JobsTable title="My top jobs" rows={[exampleJob]} currency="USD" timezone="UTC" personal/>);
    expect(screen.getAllByRole('columnheader').map(cell => cell.textContent?.trim())).toEqual(['Job name', 'Cost', 'CPU efficiency', 'Unused core-hours', 'Hint', 'Elapsed hours', 'Queue', 'Instance type', 'Finished']);
    const link = screen.getByRole('link', {name: exampleJob.name!});
    expect(link).toHaveAttribute('href', '#/home/completed-jobs?job_id=job-1');
    expect(link.parentElement).toHaveAttribute('title', exampleJob.name);
    expect(mergeJobs(insightsFixture().jobs)).toHaveLength(1);
});
it('sorts the single job table by unused cores and retains preferences on remount', async () => {
    const rows = [exampleJob, {...exampleJob, job_id: 'job-2', name: 'Study Elm', cost: '1', wasted_core_hours: 100}];
    const {unmount} = render(<JobsTable title="Top jobs" rows={rows} currency="USD" timezone="UTC"/>);
    await userEvent.click(screen.getByRole('button', {name: 'Sort jobs'}));
    await userEvent.click(screen.getByRole('option', {name: 'Most unused cores'}));
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('Study Elm');
    await userEvent.click(screen.getByRole('button', {name: 'Table preferences'}));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('checkbox', {name: 'Job ID'}));
    await userEvent.click(within(dialog).getByRole('button', {name: 'Confirm'}));
    expect(screen.getByRole('columnheader', {name: 'Job ID'})).toBeInTheDocument();
    unmount();
    render(<JobsTable title="Top jobs" rows={rows} currency="USD" timezone="UTC"/>);
    expect(screen.getByRole('columnheader', {name: 'Job ID'})).toBeInTheDocument();
    expect(localStorage.getItem('reporting.table.my-jobs')).toBeNull();
});
it('tolerates unavailable browser storage', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {throw new Error('Disabled');});
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {throw new Error('Disabled');});
    expect(readPreferences('table', [])).toEqual([]);
    expect(() => savePreferences('table', [])).not.toThrow();
    get.mockRestore(); set.mockRestore();
});


it('suggests CPU per node and compares against the per-node request', () => {
    expect(jobHint({...exampleJob, nodes: 4, requested_cores: 32, used_cores: 8, peak_memory_gib: null})).toBe('Requested 32 cores, used about 8. Try ncpus=3 per node.');
    expect(jobHint({...exampleJob, nodes: 4, requested_cores: 4, used_cores: 0, peak_memory_gib: null})).toBeNull();
});
it('compares peak memory with total instance memory across nodes', () => {
    expect(jobHint({...exampleJob, nodes: 2, used_cores: null, requested_memory_gib: null, instance_memory_gib: 16, peak_memory_gib: 12})).toBe('Peak 12 GiB of 32 GiB total across 2 nodes on c6i.large. A smaller instance type would do.');
    expect(jobHint({...exampleJob, nodes: 2, used_cores: null, requested_memory_gib: null, instance_memory_gib: 16, peak_memory_gib: 16})).toBeNull();
});
it.each([
    [70, 'Well sized', 'Well sized', 'Close to requested'],
    [40, 'Some cores sat idle', 'Some memory unused', 'Finished early'],
    [0, 'Most cores sat idle', 'Most memory unused', 'Finished well under requested']
])('uses metric-specific efficiency labels at %s percent', (value, cpu, memory, walltime) => {
    render(<EfficiencyTiles jobs={{...insightsFixture().jobs, cpu_efficiency_pct: Number(value), memory_efficiency_pct: Number(value), walltime_efficiency_pct: Number(value)}} currency="USD"/>);
    for (const label of [cpu, memory, walltime]) expect(screen.getAllByText(label).length).toBeGreaterThan(0);
});
it('says cost follows elapsed time, not the requested time', async () => {
    render(<EfficiencyTiles jobs={insightsFixture().jobs} currency="USD"/>);
    await userEvent.click(screen.getByRole('button', {name: 'About Walltime use'}));
    expect(screen.getByText(/Cost follows the time a job actually ran, not the time requested\. A closer time limit helps the scheduler and stops stuck jobs sooner\./)).toBeInTheDocument();
});
it('defines unused cost against requested cores', async () => {
    render(<EfficiencyTiles jobs={insightsFixture().jobs} currency="USD"/>);
    await userEvent.click(screen.getByRole('button', {name: 'About Unused cores cost'}));
    expect(screen.getByText("Estimated from jobs that finished in this period as job cost multiplied by the unused share of requested core time.")).toBeInTheDocument();
});


it.each([false, true])('links Reporting jobs only with scheduler access: %s', canOpenJobs => {
    render(<JobsTable title="Top jobs" rows={[exampleJob]} currency="USD" timezone="UTC" canOpenJobs={canOpenJobs}/>);
    expect(screen.getByText(exampleJob.name!)).toBeInTheDocument();
    const link = screen.queryByRole('link', {name: exampleJob.name!});
    if (canOpenJobs) expect(link).toHaveAttribute('href', '#/soca/completed-jobs?job_id=job-1');
    else expect(link).toBeNull();
});
it('labels memory and walltime overruns separately', () => {
    render(<EfficiencyTiles jobs={{...insightsFixture().jobs, memory_efficiency_pct: 150, walltime_efficiency_pct: 101}} currency="USD"/>);
    expect(screen.getByText('Used more than requested')).toBeInTheDocument();
    expect(screen.getByText('Ran longer than requested')).toBeInTheDocument();
});

it('distinguishes stored desktop costs from session hours', async () => {
    render(<InsightTab tab="desktops" insights={insightsFixture()} timezone="UTC"/>);
    await userEvent.click(screen.getByRole('button', {name: 'About Desktop spend'}));
    expect(screen.getByText('Recorded desktop costs from stored daily costs for this period. Totals are Cost Explorer amortized spend. Job and desktop rows are on-demand estimates.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', {name: 'About Desktop hours'}));
    expect(screen.getByText('Estimated desktop hours from sessions overlapping this period.')).toBeInTheDocument();
});

it('counts idle desktop time as waste only when it can be true', () => {
    const data = insightsFixture();
    expect(waste(data, 100).idle?.cost).toBe(4);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const hidden of [{desktops_with_activity: 0}, {idle_cost: null}, {idle_cost: '11.00'}]) expect(waste({...data, desktops: {...data.desktops, ...hidden}}, 100).idle).toBeUndefined();
});
it.each([
    [20, 12, 60, 'Idle 12 of 20 checked hours. Shorten its idle timeout in the desktop schedule.'],
    [2, 1, 50, 'Idle 1 of 2 checked hours. Shorten its idle timeout in the desktop schedule.'],
    [1.5, 1.5, 100, null], [20, 9.5, 47.5, null]
])('hints at the idle stop delay for %s checked hours, %s idle', (checked, idle, pct, hint) => {
    expect(desktopHint({...exampleDesktop, checked_hours: checked, idle_hours: idle, idle_pct: pct})).toBe(hint);
});
it('shows idle desktop time, its cost and the idle desktops', async () => {
    render(<InsightTab tab="desktops" insights={insightsFixture()} timezone="UTC"/>);
    expect(screen.getByRole('heading', {level: 3, name: /Idle hours/})).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', {name: 'About Idle hours'})[0]);
    expect(screen.getByText('Hours a desktop ran with nobody connected and CPU under the idle stop threshold, out of 20 hours checked. Uses 1 of 1 desktops.')).toBeInTheDocument();
    const table = screen.getByRole('table', {name: 'Idle desktops'});
    expect(within(table).getAllByRole('columnheader').map(cell => cell.textContent?.trim())).toEqual(['Desktop', 'Cost of idle time', 'Idle hours', 'Idle share', 'Hint', 'User', 'Instance type']);
    expect(within(table).getByText('Design desktop')).toBeInTheDocument();
    expect(within(table).getByText('60%')).toBeInTheDocument();
});
it('hides idle desktop time without idle checks', () => {
    const insights = insightsFixture();
    insights.desktops = {...insights.desktops, desktops_with_activity: 0, checked_hours: null, idle_hours: null, idle_cost: null, idle_by_user: [], idle_by_project: [], least_efficient: []};
    render(<InsightTab tab="desktops" insights={insights} timezone="UTC"/>);
    expect(screen.queryByText(/Idle hours|Cost of idle time|idle desktop time/)).toBeNull();
    expect(screen.queryByRole('table', {name: 'Idle desktops'})).toBeNull();
    expect(screen.getByText('Desktop hours')).toBeInTheDocument();
});
it.each(['jobs', 'desktops'])('says %s totals are billed and rows are scaled estimates', tab => {
    render(<InsightTab tab={tab} insights={insightsFixture()} timezone="UTC"/>);
    expect(screen.getAllByText(/^Totals are Cost Explorer amortized spend/).length).toBeGreaterThan(0);
});
it('says what storage cost leaves out', () => {
    render(<InsightTab tab="storage" insights={insightsFixture()} timezone="UTC"/>);
    expect(screen.getByText('Storage is the Cost Explorer storage bill, backups, Lustre scratch and data transfer included, split by quota share.')).toBeInTheDocument();
});

it('says which days are not billed yet and offers every chart as a table and a CSV', async () => {
    const data = insightsFixture();
    data.billed_through = '2026-09-27';
    data.storage.daily_by_category = [{date: '2026-09-29', category: 'backups', cost: '3'}];
    data.storage.by_category = [{category: 'backups', cost: '30'}, {category: 'ssd', cost: '70'}];
    render(<><DailySpend insights={data}/><StorageByType insights={data} share="Your"/></>);
    expect(screen.getByText(/Sep 28 to Sep 29 are estimates until AWS bills them; included in the total, marked ≈\./)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', {name: 'Show Daily spend as a table'}));
    const daily = screen.getByRole('table', {name: 'Daily spend values'});
    expect(within(daily).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Date', 'Jobs', 'Desktops', 'Storage']);
    expect(within(daily).getByRole('row', {name: /2026-09-29/})).toHaveTextContent('$1,524$10.00$3.00');
    // storage by type, largest first, with each line's share
    const storage = screen.getByRole('list', {name: 'Storage by type'});
    expect(within(storage).getAllByRole('listitem').map(item => item.textContent)).toEqual(['SSD70%$70.00', 'Backups30%$30.00']);
    expect(screen.getByRole('button', {name: 'Download Storage by type as CSV'})).toBeEnabled();
});
