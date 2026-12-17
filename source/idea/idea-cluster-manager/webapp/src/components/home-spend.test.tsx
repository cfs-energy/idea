import {render, screen} from '@testing-library/react';
import {HomeSpend, monthSpend} from './home-spend';
import {shareText} from '../pages/costs/costs-data';
import {initTestAppContext} from '../test-support';
import {insightsFixture} from '../pages/reporting/insights-fixture';
import {GetMyCostsResult, MyCostsMonth} from '../client/data-model';

const daily = (amounts: (number | null)[]) => amounts.map((amount, i) => ({date: `2026-12-${String(i + 1).padStart(2, '0')}`, day: i + 1, amount: amount ?? undefined, status: amount == null ? 'missing' : 'ready'}));
const empty = {amount: 0, daily: []};
const december = (jobs: (number | null)[], desktops: (number | null)[]): MyCostsMonth => ({start_date: '2026-12-01', end_date: '2026-12-31', total: 0,
    jobs: {amount: 40, daily: daily(jobs)}, desktops: {amount: 20, daily: daily(desktops)}, desktop_disks: empty, shared_storage: {amount: 20}, ai: empty});

it('counts billed days only and carries the pace to the end of the month', () => {
    const spend = monthSpend(december([10, 10, 10, 10, null], [5, 5, 5, 5, 99]), '2026-12-04');
    expect(spend.total).toBe(60);
    expect(spend.pendingDays[0]).toBe('2026-12-05');
    // the shared burn line's pace: everything known (Dec 5's estimate too), then the billed pace for Dec 6–31
    expect(spend.forecast).toBe(60 + 99 + 60 / 4 * 26);
    expect(spend.pending).toEqual({days: ['2026-12-05'], cost: 99});
    // no billed-through: the last day with an amount stands in for it
    expect(monthSpend(december([1, 1], [1, null])).billedThrough).toBe('2026-12-02');
});
it('marks the day the forecast passes a budget, and none without one', () => {
    const month = december([10, 10, 10, 10], [0, 0, 0, 0]);
    expect(monthSpend(month, '2026-12-04', 100).crossing).toBe('2026-12-10');
    expect(monthSpend(month, '2026-12-04').crossing).toBeNull();
    expect(monthSpend(month, '2026-12-04', 10000).crossing).toBeNull();
});
it('shows the month, the pending days and the split, and leaves the charts to Costs', async () => {
    const context = initTestAppContext();
    const costs: GetMyCostsResult = {currency: 'USD', state: 'ready', timezone: 'UTC', current: {...december([10, 10, 10, 10], [5, 5, 5, 5]), total: 60}};
    vi.spyOn(context.client().myCosts(), 'getCosts').mockResolvedValue(costs);
    const insights = insightsFixture();
    insights.billed_through = '2026-12-03';
    insights.storage.by_category = [{category: 'backups', cost: '12'}, {category: 'ssd', cost: '30'}];
    vi.spyOn(context.client().myCosts(), 'getInsights').mockResolvedValue(insights);
    render(<HomeSpend/>);
    expect(await screen.findByText('$60.00', {selector: '.costs-home__total'})).toBeInTheDocument();
    // the total includes Dec 4's estimate, and says so
    expect(await screen.findByText(/^Includes ≈ \$15\.00 estimated for Dec\s4 \(AWS has billed through Dec 3\)\.$/)).toBeInTheDocument();
    expect(screen.getByRole('img', {name: 'Split: Jobs 50%, Desktops 25%, Storage 25%'})).toBeInTheDocument();
    // one way on: the panel is a glance, Costs has the charts and the storage breakdown
    expect(screen.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(['#/costs']);
    expect(screen.queryByRole('heading', {name: 'Month so far'})).toBeNull();
});
it('says why there is nothing to show when costs cannot be read', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.client().myCosts(), 'getCosts').mockRejectedValue(new Error('down'));
    vi.spyOn(context.client().myCosts(), 'getInsights').mockRejectedValue(new Error('down'));
    render(<HomeSpend/>);
    expect(await screen.findByText(/Couldn't load your costs/)).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Retry'})).toBeInTheDocument();
});
it('reads a small share as <1%, never 0%', () => {
    expect(shareText(22, 6000)).toBe('<1%');
    expect(shareText(202, 400)).toBe('51%');
    // a zero part is filtered out of the legend before it is drawn; the shared helper prints nothing for it
    expect(shareText(0, 400)).toBe('');
});
it('labels the month an estimate when Cost Explorer had no bill for it', async () => {
    const context = initTestAppContext();
    const costs: GetMyCostsResult = {currency: 'USD', state: 'ready', timezone: 'UTC', current: {...december([10], [5]), total: 15, fallback_estimate: true}};
    vi.spyOn(context.client().myCosts(), 'getCosts').mockResolvedValue(costs);
    vi.spyOn(context.client().myCosts(), 'getInsights').mockResolvedValue({...insightsFixture(), fallback_estimate: true});
    render(<HomeSpend/>);
    expect(await screen.findByText('Estimate: Cost Explorer data unavailable')).toBeInTheDocument();
    expect(screen.queryByText(/Billed by AWS/)).toBeNull();
});
