import {render, screen} from '@testing-library/react';
import {ReportLoading} from './insights-table';
import {CostBars, DailyChart} from './insights-components';
import {DesktopsView, JobsView, StorageView} from '../costs/costs-views';
import {insightsFixture} from './insights-fixture';

const charts = vi.hoisted(() => ({bar: vi.fn(), line: vi.fn()}));
vi.mock('../../ui', async importOriginal => {
    const actual = await importOriginal<typeof import('../../ui')>();
    return {...actual, BarChart: (props: unknown) => {charts.bar(props); return <div data-testid="bar-chart"/>;},
        LineChart: (props: unknown) => {charts.line(props); return <div data-testid="line-chart"/>;}};
});
beforeEach(() => {vi.clearAllMocks(); localStorage.clear();});
it.each([[], [{name: 'Project Cedar', cost: '0', count: 1, share_pct: 0}], [{name: 'Project Cedar', cost: '2', count: 1, share_pct: 100}]].map(rows => ({rows})))('uses a tile below two nonzero bars', ({rows}) => {
    render(<CostBars title="Job cost by project" rows={rows} entity="Project" currency="USD"/>);
    expect(screen.queryByTestId('bar-chart')).toBeNull();
    expect(screen.getByRole('heading', {level: 3, name: /Job cost by project/})).toBeInTheDocument();
});
it('uses one series without a legend and drops zero bars', () => {
    render(<CostBars title="Job cost by project" rows={['0', '2', '3'].map((cost, i) => ({name: `Project ${i}`, cost, count: 1, share_pct: 0}))} entity="Project" currency="USD"/>);
    const props = charts.bar.mock.calls[0][0];
    expect(props.series).toHaveLength(1);
    expect(props.series[0].data).toHaveLength(2);
    expect(props.hideLegend).toBe(true);
});
it('uses real dates, stacked bars and zero fills the selected daily money period', () => {
    render(<DailyChart title="Daily job cost by project" points={[{name: 'Project Cedar', x: '2026-09-02', value: 2}]} currency="USD" timezone="America/New_York" empty="No jobs finished in this period" period={{start: '2026-09-01', end: '2026-09-03', label: 'September'}} billedThrough="2026-09-02"/>);
    const props = charts.bar.mock.calls[0][0];
    expect(props.stackedBars).toBe(true);
    expect(props.billedThrough).toEqual(new Date('2026-09-02T12:00:00Z'));
    expect(props.xScaleType).toBe('time');
    expect(props.series[0].data.map((p: {y: number}) => p.y)).toEqual([0, 2, 0]);
    expect(props.series[0].data[0].x).toBeInstanceOf(Date);
    expect(props.xTickFormatter(props.series[0].data[0].x)).toBe('Sep 1');
});
it('stacks only the rows and ticks each billed day, never stacking an adjustment below zero', () => {
    render(<DailyChart title="Daily job cost by project" currency="USD" timezone="UTC" empty="None" period={{start: '2026-09-01', end: '2026-09-03', label: 'September'}} billedThrough="2026-09-02" points={[
        {name: 'Project Cedar', x: '2026-09-01', value: 100}, {name: 'Adjustment to billed', x: '2026-09-01', value: -60},
        {name: 'Project Cedar', x: '2026-09-02', value: 50}, {name: 'Project Cedar', x: '2026-09-03', value: 70}]}/>);
    const props = charts.bar.mock.calls[0][0];
    expect(props.series.map((series: {title: string}) => series.title)).toEqual(['Project Cedar']);
    // the billed tick is rows plus adjustment; the pending day (after billed through) has none
    expect(props.overlay.title).toBe('Billed');
    expect(props.overlay.data.map((p: {x: Date; y: number}) => [p.x.toISOString().slice(0, 10), p.y])).toEqual([['2026-09-01', 40], ['2026-09-02', 50]]);
    expect(props.hideLegend).toBe(false);
});
it('draws no billed tick where there is no adjustment', () => {
    render(<DailyChart title="Daily job cost by project" points={[{name: 'Project Cedar', x: '2026-09-02', value: 2}]} currency="USD" timezone="UTC" empty="None"/>);
    expect(charts.bar.mock.calls[0][0].overlay).toBeUndefined();
});
it('uses a line chart from zero with distinct storage ticks', () => {
    render(<DailyChart title="Storage by tier" points={[{name: 'SSD', x: '2026-09-01', value: 6.78}]} storage currency="USD" timezone="UTC" empty="No storage measurements in this period"/>);
    const props = charts.line.mock.calls[0][0];
    expect(props.yDomain).toEqual([0, 7]);
    expect(props.yTickFormatter(6.78)).toBe('6.78 GiB');
    expect(props.yTickFormatter(6.79)).toBe('6.79 GiB');
});
it('keeps one colour per series within a chart and one storage unit per chart', () => {
    const data = insightsFixture();
    const daily = () => charts.bar.mock.calls.filter(([chart]) => (chart as {ariaLabel: string}).ariaLabel === 'Daily job cost by project');
    const {rerender} = render(<JobsView insights={data} timezone="UTC" sort="cost" onSort={() => undefined}/>);
    const projectColor = daily()[0][0].series[0].color;
    rerender(<DesktopsView insights={data} timezone="UTC"/>);
    rerender(<JobsView insights={data} timezone="UTC" sort="cost" onSort={() => undefined}/>);
    expect(daily().at(-1)![0].series[0].color).toBe(projectColor);
    rerender(<StorageView insights={data} timezone="UTC"/>);
    expect(screen.getAllByText('1 TiB').length).toBeGreaterThan(0);
});

it('suppresses chart and tile empty states during refresh', () => {
    render(<ReportLoading.Provider value={true}><CostBars title="Job cost by queue" rows={[]} entity="Queue" currency="USD"/>
        <DailyChart title="Daily job cost by project" points={[]} currency="USD" timezone="UTC" empty="No jobs finished in this period"/>
    </ReportLoading.Provider>);
    expect(screen.queryByText('No costs in this period')).toBeNull();
    expect(charts.bar.mock.calls[0][0].statusType).toBe('loading');
    expect(charts.bar.mock.calls[0][0].empty).toBeNull();
});
