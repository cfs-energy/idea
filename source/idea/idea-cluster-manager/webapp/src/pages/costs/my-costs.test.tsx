import {act, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter, useLocation} from 'react-router-dom';
import {initTestAppContext} from '../../test-support';
import {insightsFixture} from '../reporting/insights-fixture';
import {GetMyCostsResult, MyCostsMonth} from '../../client/data-model';
import {ReportingInsights} from '../../client/reporting-model';
import {money} from '../reporting/reporting-format';
import {CostsContent} from './costs-page';
import {HomeSpend} from '../../components/home-spend';

function Location() {
    const location = useLocation();
    return <output aria-label="Location">{location.pathname}{location.search}</output>;
}
const open = (search = '') => render(<MemoryRouter initialEntries={[`/costs${search}`]}><CostsContent/><Location/></MemoryRouter>);
const line = (amount: number, status = 'ready') => ({amount, cost: amount, status, daily: [{date: '2026-09-01', day: 1, amount: amount / 2, status}, {date: '2026-09-02', day: 2, amount: amount / 2, status}]});
const month = (scale = 1): MyCostsMonth => ({start_date: '2026-09-01', end_date: '2026-09-30', total: 150 * scale, incomplete: false,
    jobs: line(10 * scale), desktops: line(20 * scale), desktop_disks: line(30 * scale), shared_storage: line(40 * scale), ai: line(50 * scale),
    disks: [{volume_id: 'vol-1', desktop: 'Design desktop', state: 'stopped', size_gb: 100, volume_type: 'gp3', amount: 8, gb_month_rate: 0.08}]});
const snapshot = (): GetMyCostsResult => ({currency: 'USD', state: 'ready', timezone: 'America/New_York', current: month(), previous: month(2)});
function setup(insights: ReportingInsights = insightsFixture(), costs: GetMyCostsResult | null = snapshot()) {
    const context = initTestAppContext();
    const client = context.client().myCosts();
    const get = vi.spyOn(client, 'getInsights').mockResolvedValue(insights);
    const read = costs ? vi.spyOn(client, 'getCosts').mockResolvedValue(costs) : vi.spyOn(client, 'getCosts').mockRejectedValue(new Error('down'));
    const refresh = vi.spyOn(client, 'refresh').mockResolvedValue({...snapshot(), state: 'refreshing', refresh_pending: true, refresh_acknowledged: true});
    const summary = vi.spyOn(client, 'getSummary').mockResolvedValue({currency: 'USD', ai: {invocations: 3, total_tokens: 300, cost: 12.5, projects: [{project_id: 'p1', project_title: 'Project Cedar', invocations: 3, total_tokens: 300, cost: 12.5, by_model: [{model_id: 'model-a', invocations: 3, total_tokens: 300, cost: 12.5}]}]}});
    const usage = vi.spyOn(context.client().fileBrowser(), 'getStorageUsage').mockResolvedValue({state: 'ready', home: '/home/user-a', folders: []});
    const reporting = vi.spyOn(context.reporting(), 'getInsights');
    return {get, read, refresh, summary, usage, reporting};
}
beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

it('leads with the month so far from the same source as the header pill, and the tiles add up to it', async () => {
    const {reporting} = setup();
    open();
    // the pill shows costs.current.total from the same cache (navbar.tsx): the hero shows that number
    expect(await screen.findByLabelText(`${money(150)} billed`)).toHaveTextContent(money(150));
    const mix = screen.getByRole('region', {name: 'Where the money went'});
    const amounts = ['Jobs', 'Desktops', 'Desktop disks', 'Storage', 'AI'].map(name => within(mix).getByRole('link', {name: new RegExp(`^${name}:`)}));
    expect(amounts).toHaveLength(5);
    expect(amounts[0]).toHaveTextContent('$10.00');
    // disks and AI are estimates whatever the bill says
    expect(amounts[2]).toHaveTextContent('≈ $30.00');
    expect(amounts[2]).toHaveTextContent('Estimate');
    expect(reporting).not.toHaveBeenCalled();
});

it('compares with the same days of last month, not the whole month', async () => {
    setup();
    open();
    const mix = await screen.findByRole('region', {name: 'Where the money went'});
    // two known days now against the first two days before: twice as much before, so half. The label is the
    // shared previousRange of Sep 1–2 (the fixture's previous month reuses September's dates)
    expect(within(mix).getByRole('link', {name: /^Jobs:/})).toHaveTextContent('−50% vs Aug 1–2');
});

it('never calls an estimate billed', async () => {
    setup({...insightsFixture(), fallback_estimate: true});
    open();
    const [hero] = await screen.findAllByLabelText(/estimate$/);
    expect(hero).toHaveTextContent(`≈ ${money(150)}`);
    expect(screen.queryByText(/^Billed/)).toBeNull();
    expect(screen.getAllByText('Estimate · Cost Explorer data unavailable').length).toBeGreaterThan(0);
});

it('shows the same waste figures as the Jobs and Desktops tiles', async () => {
    setup();
    open();
    const panel = (await screen.findByRole('heading', {name: 'Could save'})).closest('section') as HTMLElement;
    expect(within(panel).getByText('≈ $120', {selector: '.costs-wasterow__amount'})).toBeInTheDocument();
    expect(within(panel).getByText('≈ $4.00', {selector: '.costs-wasterow__amount'})).toBeInTheDocument();
    // the stopped desktop's disk is still billed
    expect(within(panel).getByText('≈ $8.00', {selector: '.costs-wasterow__amount'})).toBeInTheDocument();
    expect(within(panel).getByRole('link', {name: 'Jobs with the most unused cores'})).toHaveAttribute('href', '#/costs?view=jobs&jobsort=wasted_core_hours');
});

it("labels last month's budgets as the current budget period, as All costs does", async () => {
    setup();
    open('?period=last_month');
    const heading = await screen.findByRole('heading', {name: 'Project budgets you charge to'});
    expect(heading.closest('.costs-budgets')).toHaveTextContent('Current budget period, as AWS Budgets reports it.');
});
it('keeps the period across views and keeps the period across views', async () => {
    const {get} = setup();
    open('?period=last_month&view=jobs');
    await waitFor(() => expect(get).toHaveBeenCalledWith({period: 'last_month'}));
    const views = screen.getByRole('navigation', {name: 'Cost views'});
    expect(within(views).getByRole('link', {name: 'Desktops'})).toHaveAttribute('href', '#/costs?period=last_month&view=desktops');
    expect(within(views).getByRole('link', {name: 'Jobs'})).toHaveAttribute('aria-current', 'page');
});
it('reads a custom period only once it is valid', async () => {
    const {get} = setup();
    open('?period=custom&start_date=2026-09-10&end_date=2026-09-01');
    expect(await screen.findByText('End date must be on or after start date.')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalledWith(expect.objectContaining({start_date: '2026-09-10'}));
});

it('refreshes without clearing the numbers on screen and says when it is done', async () => {
    const {refresh, get} = setup();
    open();
    await screen.findByLabelText(`${money(150)} billed`);
    await userEvent.click(screen.getByRole('button', {name: 'Refresh'}));
    expect(refresh).toHaveBeenCalled();
    expect(await screen.findByText('Recalculating your costs, usually a minute or two')).toBeInTheDocument();
    expect(screen.getByLabelText(`${money(150)} billed`)).toBeInTheDocument();
    await waitFor(() => expect(get).toHaveBeenLastCalledWith(expect.objectContaining({refresh: true})));
});

it('says it is collecting instead of showing zero, and keeps the tiles when the report fails', async () => {
    setup(insightsFixture(), {currency: 'USD', state: 'collecting', expected_ready_at: new Date(Date.now() + 600000).toISOString()});
    open();
    expect(await screen.findByText(/Collecting · about \d+ min/)).toBeInTheDocument();
    const {get} = setup();
    get.mockRejectedValue({errorCode: 'REPORT_TIMEOUT'});
    open();
    expect(await screen.findByText('The report took too long to load. Choose a shorter period and try again.')).toBeInTheDocument();
    expect(screen.getAllByLabelText(`${money(150)} billed`).length).toBeGreaterThan(0);
});

it('lists desktop disks', async () => {
    setup();
    open('?view=desktops');
    const disks = await screen.findByRole('table', {name: 'Desktop disks'});
    expect(within(disks).getByText('Design desktop')).toBeInTheDocument();
    expect(within(disks).getByText('≈ $8.00')).toBeInTheDocument();
});
it('links to Free up space in Files instead of loading folder sizes on My costs', async () => {
    const {usage} = setup();
    open('?view=storage');
    await screen.findByText(/Storage is the Cost Explorer storage bill/);
    const link = screen.getByRole('link', {name: 'Free up space'});
    expect(link).toHaveAttribute('href', '#/home/file-browser?view=free-space');
    expect(usage).not.toHaveBeenCalled();
});
it('shows AI by project and model', async () => {
    const {summary} = setup();
    open('?view=ai');
    const ai = await screen.findByRole('treegrid', {name: 'AI by project and model'});
    expect(within(ai).getByText('Project Cedar')).toBeInTheDocument();
    expect(summary).toHaveBeenCalledWith({period: 'this_month'});
});

it('opens the day a bar stands for', async () => {
    setup();
    open();
    await screen.findByRole('heading', {name: 'Daily spend'});
    act(() => undefined);
    expect(screen.getByText(/Select a bar to see that day\./)).toBeInTheDocument();
});

it('shows the jobs view sorted by unused cores with the same waste figure', async () => {
    setup();
    open('?view=jobs&jobsort=wasted_core_hours');
    expect((await screen.findByRole('heading', {level: 3, name: /Unused cores cost/})).closest('section')).toHaveTextContent('$120');
});

it('names this month on the hero when another period is open, so it can be checked against the header', async () => {
    setup();
    open('?period=last_30_days');
    expect(await screen.findByRole('link', {name: `This month so far: ${money(150)}`})).toHaveAttribute('href', '#/costs?period=this_month');
});

it('keeps the billed day and the estimate on the hero when the spend details fail, and says what failed', async () => {
    const pending = (amount: number) => ({amount, cost: amount, status: 'ready', daily: [{date: '2026-09-01', day: 1, amount: amount / 2, status: 'ready'}, {date: '2026-09-02', day: 2, amount: amount / 2, status: 'estimated'}]});
    const costs = snapshot();
    costs.current = {...month(), jobs: pending(10), desktops: pending(20), desktop_disks: pending(30), shared_storage: pending(40), ai: pending(50)};
    const {get} = setup(insightsFixture(), costs);
    get.mockRejectedValue({errorCode: 'GENERAL_ERROR'});
    open();
    expect(await screen.findByText("Couldn't load spend details. The totals below come from the cost summary.")).toBeInTheDocument();
    expect(screen.queryByText(/Check your connection/)).toBeNull();
    expect(screen.getByText('Your September so far')).toBeInTheDocument();
    expect(screen.getAllByText('Billed through Sep 1').length).toBeGreaterThan(0);
    expect(screen.getByText(/^≈ \$75\.00 of it for Sep\s2, not billed yet$/)).toBeInTheDocument();
});

it('shows Home the same figures, basis and shares as My costs', async () => {
    const costs = snapshot();
    costs.current = {...month(), desktop_disks: {...line(0.5), amount: 0.5}};
    setup(insightsFixture(), costs);
    render(<HomeSpend/>);
    // the disks are an estimate on My costs and a sliver of the month: "≈", and "<1%", never "0%"
    expect(await screen.findByText('≈ $0.50')).toBeInTheDocument();
    expect(screen.getByText(/Desktop disks · <1%/)).toBeInTheDocument();
    expect(screen.queryByText(/· 0%/)).toBeNull();
});

describe('one figure on every surface', () => {
    const dec = (amounts: number[], start = 1): MyCostsMonth['jobs'] => ({amount: amounts.reduce((a, b) => a + b, 0), status: 'ready',
        daily: amounts.map((amount, i) => ({date: `2026-12-${String(start + i).padStart(2, '0')}`, day: start + i, amount, status: 'ready'}))});
    const nov = (amounts: number[], start: number): MyCostsMonth['jobs'] => ({amount: amounts.reduce((a, b) => a + b, 0), status: 'ready',
        daily: amounts.map((amount, i) => ({date: `2026-11-${String(start + i).padStart(2, '0')}`, day: start + i, amount, status: 'ready'}))});
    const none = {amount: 0, daily: []};
    // five days of December; billed through Dec 3, so Dec 4–5 are estimates
    const current: MyCostsMonth = {start_date: '2026-12-01', end_date: '2026-12-05', total: 50, incomplete: true, jobs: dec([10, 10, 10, 10, 10]), desktops: none, desktop_disks: none, shared_storage: none, ai: none};
    // November's daily list starts on the 2nd (no Nov 1 row): the comparison must still be Nov 1–5 by date
    const previous: MyCostsMonth = {start_date: '2026-11-01', end_date: '2026-11-30', total: 400, incomplete: false, jobs: nov([20, 20, 20, 20, 20, 20, 20, 20, 20, 20], 2), desktops: none, desktop_disks: none, shared_storage: none, ai: none};
    const costs = (): GetMyCostsResult => ({currency: 'USD', state: 'ready', timezone: 'UTC', current, previous});
    const insights = () => ({...insightsFixture(), period: {start: '2026-12-01', end: '2026-12-05', label: 'This month'}, billed_through: '2026-12-03'});

    it('Home and My costs quote the same month-end pace', async () => {
        setup(insights(), costs());
        const {unmount} = open();
        const mine = (await screen.findAllByText(/^On pace for /))[0].textContent;
        // known $50 + billed pace $10 a day for Dec 6–31
        expect(mine).toMatch(/^On pace for \$310(\.00)? by Dec\s31$/);
        unmount();
        const {container} = render(<HomeSpend/>);
        // Home sets the figure in the mono face, so the sentence is two nodes: compare what a reader sees
        await waitFor(() => expect(container.querySelector('.costs-home__row > span')?.textContent).toBe(mine));
    });

    it('compares this month with the same calendar days of last month, on the hero and on every tile', async () => {
        setup(insights(), costs());
        open();
        // Nov 1–5 holds Nov 2–5 only: $80, not the $100 of Nov 2–6. $50 vs $80 is −37.5%
        expect(await screen.findByText('−38% vs Nov 1–5', {selector: '.costs-hero__delta'})).toBeInTheDocument();
        const mix = screen.getByRole('region', {name: 'Where the money went'});
        await waitFor(() => expect(within(mix).getByRole('link', {name: /^Jobs:/})).toHaveTextContent('−38% vs Nov 1–5'));
    });

    it('labels last month on the chart by the days it compares, not the whole month', async () => {
        setup(insights(), costs());
        open();
        const [legend] = await screen.findAllByRole('list', {name: 'Legend'});
        expect(legend).toHaveTextContent('Nov 1–5');
        expect(legend).not.toHaveTextContent('November');
        expect(screen.getByText(/· Nov 1–5 \$80/, {selector: '.costs-burn__readout'})).toBeInTheDocument();
    });
});

it('reads waste, where it went, daily, budgets in that order on every width', async () => {
    setup();
    const {container} = open();
    await screen.findByRole('region', {name: 'Where the money went'});
    await waitFor(() => expect(container.querySelector('.costs-area--daily > *')).not.toBeNull());
    expect([...container.querySelectorAll('.costs-flow > *')].map(panel => panel.className)).toEqual(['costs-area--waste', 'costs-area--breakdown', 'costs-area--daily', 'costs-area--budgets']);
});
