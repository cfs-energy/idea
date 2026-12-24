import {budgetPresentation, bytes, cappedSeries, colorByName, COMPUTE_NOTE, computeNote, partsLine, COSTS_DESCRIPTION, rankedColors, palette, calendarDays, steadyFirst, date, efficiencyLabel, efficiencyStatus, hours, columnHours, measuredTierPoints, money, percent, updated} from './reporting-format';

describe('human-readable report values', () => {
    it('formats decimal strings, zero and missing numbers', () => {
        expect(money('1524.22')).toBe('$1,524');
        expect(money('99.5')).toBe('$99.50');
        expect(money('0')).toBe('$0');
        expect(money('-2.5', 'EUR')).toBe('-€2.50');
        expect(hours('12.345')).toBe('12.3');
        expect(hours(0.03)).toBe('<0.1');
        expect(hours(0)).toBe('0');
        expect(hours(7)).toBe('7');
        expect(columnHours(7)).toBe('7.0');
        expect(columnHours(254)).toBe('254');
        expect(percent(69.7)).toBe('70%');
        // three significant figures, the same in a chart, a tile and a table
        expect(bytes(2 ** 30 * 1.25)).toBe('1.25 GiB');
        expect(bytes(9.96 * 2 ** 40)).toBe('9.96 TiB');
        expect(bytes(212 * 2 ** 40)).toBe('212 TiB');
        expect(bytes(2 ** 40)).toBe('1 TiB');
        expect(bytes(26204 * 2 ** 30)).toBe('25.6 TiB');
        for (const format of [money, hours, percent, bytes]) expect(format(null)).toBe('—');
    });
    it('uses the cluster timezone across midnight and daylight saving time', () => {
        expect(date('2026-09-29T00:33:00Z', 'America/New_York')).toBe('Sep 28, 2026');
        expect(date('2026-09-29', 'America/New_York')).toBe('Sep 29, 2026');
        expect(date('2026-09-29T20:33:00Z', 'America/New_York', true)).toBe('Sep 29, 4:33 PM');
        expect(updated('2026-09-29T20:33:00Z', 'America/New_York')).toBe('Updated 4:33 PM');
        expect(updated('2026-01-29T20:33:00Z', 'America/New_York')).toBe('Updated 3:33 PM');
    });
});
it('caps at seven named series and Other, sums duplicates and preserves totals', () => {
    const points = Array.from({length: 12}, (_, i) => ({name: `Project ${i}`, x: '2026-09-29', value: i + 1}));
    points.push({name: 'Project 0', x: '2026-09-28', value: 1});
    const result = cappedSeries(points);
    expect(result).toHaveLength(8);
    expect(result.at(-1)?.title).toBe('Other');
    expect(result.at(-1)?.data).toEqual([{x: '2026-09-28', y: 1}, {x: '2026-09-29', y: 15}]);
    expect(result.flatMap(s => s.data).reduce((total, p) => total + p.y, 0)).toBe(79);
    expect(cappedSeries([])).toEqual([]);
    expect(cappedSeries(points.slice(0, 7)).map(s => s.title)).not.toContain('Other');
    expect(cappedSeries(points.slice(0, 8)).at(-1)?.title).toBe('Other');
});
it('never repeats a color inside one chart, even when page ranks run past the palette', () => {
    const page = Array.from({length: 14}, (_, i) => ({name: `Project ${i}`, x: 'a', value: 100 - i}));
    const ranks = rankedColors(page);
    // this chart only has the page's 8th to 13th projects: their page ranks are 7..12, all past the palette
    const series = cappedSeries(page.slice(7, 13), ranks);
    const colors = series.map(s => s.color);
    expect(new Set(colors).size).toBe(colors.length);
    // a top project keeps its page color in every chart
    expect(cappedSeries([page[0], page[9]], ranks)[0].color).toBe(palette[0]);
});
it('assigns distinct categorical colors by page rank and keeps them across charts', () => {
    const points = [{name: 'Project Cedar', x: 'a', value: 5}, {name: 'Project Elm', x: 'a', value: 2}];
    const ranks = rankedColors(points);
    const first = cappedSeries(points, ranks);
    const second = cappedSeries([{name: 'Project Elm', x: 'b', value: 8}, {name: 'Project Cedar', x: 'b', value: 1}], ranks);
    expect(first[0].color).toBe(palette[0]);
    expect(first[1].color).toBe(palette[1]);
    expect(first.find(s => s.title === 'Project Cedar')?.color).toBe(second.find(s => s.title === 'Project Cedar')?.color);
    expect(rankedColors([...points].reverse())).toEqual(ranks);
    expect(colorByName('Last month')).not.toBe(colorByName('This month'));
});
it('maps budget and efficiency statuses to success, warning and error', () => {
    expect(Object.values(budgetPresentation).map(value => value.type)).toEqual(['success', 'warning', 'error']);

    expect([39, 40, 69, 70].map(v => efficiencyStatus(v))).toEqual(['warning', 'warning', 'warning', 'success']);
    expect([0.02, 0, 1].map(percent)).toEqual(['<1%', '0%', '1%']);
});

it('does not turn missing tier measurements into zero bytes', () => {
    const points = [{name: 'SSD', x: '2026-09-28', value: 10}, {name: 'SSD', x: '2026-09-29', value: 12}, {name: 'Capacity pool', x: '2026-09-29', value: 30}];
    expect(measuredTierPoints(points)).toEqual(points.slice(1));
    expect(measuredTierPoints(points.slice(0, 2))).toEqual(points.slice(0, 2));
});

it('fills every calendar day, including leap days, with zero money', () => {
    const days = calendarDays('2024-02-28', '2024-03-01');
    const series = cappedSeries([{name: 'Project Cedar', x: '2024-02-29', value: 2}], undefined, days);
    expect(series[0].data.map(p => p.y)).toEqual([0, 2, 0]);
    expect(hours(254)).toBe('254');
});


it.each([100.01, 150])('warns for efficiency above 100 percent: %s', value => {
    expect(efficiencyStatus(value)).toBe('warning');
    expect(efficiencyLabel(value, 'memory_efficiency_pct')).toBe('Used more than requested');
    expect(efficiencyLabel(value, 'walltime_efficiency_pct')).toBe('Ran longer than requested');
});

it('does not warn when a job finishes well under its requested time', () => {
    expect(efficiencyStatus(20, 'walltime_efficiency_pct')).toBe('info');
    expect(efficiencyStatus(20)).toBe('warning');
    expect(efficiencyStatus(150, 'walltime_efficiency_pct')).toBe('warning');
});

describe('compute note', () => {
    it('says totals are billed and rows are estimates, never that the rows match the totals', () => {
        expect(COMPUTE_NOTE).toBe('Totals are Cost Explorer amortized spend. Job and desktop rows are on-demand estimates.');
        expect(COMPUTE_NOTE).not.toMatch(/scaled to match/);
        expect(COSTS_DESCRIPTION).toBe(`Costs and resource use. ${COMPUTE_NOTE}`);
    });
    it('says how much of the job spend the listed jobs cover', () => {
        expect(computeNote('740', '27847')).toBe('Totals are Cost Explorer amortized spend. Job and desktop rows are on-demand estimates and cover $740 of $27,847.');
        expect(computeNote(null, '27847')).toBe(COMPUTE_NOTE);
        expect(computeNote('11617', '11617')).toBe('Totals are Cost Explorer amortized spend. Job and desktop rows are on-demand estimates, scaled so they add up to the $11,617 billed.');
    });
    it('with an adjustment, covers what the rows add up to and names the billed total', () => {
        // rows of $120 at the cluster's rate, billed $100: the note never says $120 of $100
        expect(computeNote('90', '100', 'USD', '-20')).toBe('Totals are Cost Explorer amortized spend. Job rows are on-demand estimates at one cluster-wide rate, so a job costs the same on every page. They add up to $120 ($90.00 of it with efficiency figures); Adjustment to billed takes them to the $100 billed to you.');
        expect(computeNote('120', '100', 'USD', '-20', 'them')).toMatch(/They add up to \$120; Adjustment to billed takes them to the \$100 billed to them\.$/);
        expect(computeNote('740', '27847', 'USD', '0.001')).toMatch(/cover \$740 of \$27,847\.$/);
    });
    it('lists the parts of a total so they add up to it', () => {
        expect(partsLine([{label: 'Jobs', value: 27847}, {label: 'AI', value: 278}, {label: 'Desktops', value: 300}, {label: 'Storage', value: 146}, {label: 'Disks', value: 0}]))
            .toBe('Jobs $27,847 · Desktops $300 + $424 other');
        expect(partsLine([{label: 'Jobs', value: 10}, {label: 'AI', value: 0}])).toBe('Jobs $10.00');
    });
});

it('stacks the steady series at the bottom, biggest first, then the rest by what they reliably add', () => {
    const series = (title: string, ys: number[]) => ({title, data: ys.map(y => ({y}))});
    // jobs and desktops cost more but swing with the week; storage and AI are the same every day
    const jobs = series('Jobs', [700, 900, 300, 1100, 650, 200, 0]);
    const desktops = series('Desktops', [400, 420, 380, 410, 150, 140, 0]);
    const storage = series('Storage', [100, 101, 99, 100, 100, 101, 0]);
    const ai = series('AI', [5, 5, 5, 5, 5, 5, 0]);
    // the last day has no spend anywhere (a day not reached yet), so it does not count against the steady series;
    // jobs (mean 642, sd 304) reliably add more than desktops (mean 317, sd 119), so they sit lower among the swingy ones
    expect(steadyFirst([desktops, jobs, ai, storage]).map(item => item.title)).toEqual(['Storage', 'AI', 'Jobs', 'Desktops']);
    // a series with nothing in it is never steady; nothing at all keeps the given order
    expect(steadyFirst([series('a', [0, 1]), series('b', [0, 0])]).map(item => item.title)).toEqual(['a', 'b']);
    expect(steadyFirst([series('a', [0, 0]), series('b', [0, 0])]).map(item => item.title)).toEqual(['a', 'b']);
});
