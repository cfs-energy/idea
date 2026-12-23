import {afterEach, describe, expect, it, vi} from 'vitest';
import {insightsFixture} from '../reporting/insights-fixture';
import {budgetLabelX, budgetLabelY} from './costs-hero';
import {budgetRollup, anchoredDaily, budgetKey, burnLine, delta, idleHours, monthPace, paceText, pendingText, personalWaste, rowsBase, shareOf, budgetPeriodText, budgetSourceGap, monthBilledThrough, shareText, waste} from './costs-data';

afterEach(() => vi.restoreAllMocks());
const days = (count: number) => Array.from({length: count}, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
const month = days(31);

describe('one month-end forecast', () => {
    // 15 days at $100, billed through the 12th: the pace comes from billed days only, never from a total that already holds the estimates
    const line = burnLine(days(15), days(15).map(() => 100), '2026-12-12', {forecastTo: month});
    it('is the burn line end, dated the last day of the month', () => {
        expect(monthPace(line)).toEqual({total: 1500 + 100 * 16, through: '2026-12-31'});
        expect(paceText(monthPace(line)!, 'USD').replace(/\u00a0/g, ' ')).toBe('On pace for $3,100 by Dec 31');
        expect(line.forecast.at(-1)).toBe(monthPace(line)!.total);
    });
    it('has none outside a calendar month', () => {
        expect(monthPace(burnLine(days(15), days(15).map(() => 100), '2026-12-12'))).toBeNull();
    });
});

describe('the burn line adds up to the headline', () => {
    it('spreads spend with no daily detail over the days, so the chart, forecast and headline agree', () => {
        const anchored = anchoredDaily({days: days(3), values: [100, null, 100]}, 300);
        expect(anchored.values).toEqual([150, null, 150]);
        expect(anchoredDaily({days: days(2), values: [100, 100]}, 200).values).toEqual([100, 100]);
    });
});

describe('a total that includes estimated days says so', () => {
    it('names the estimate as part of the total, not on top of it', () => {
        const line = burnLine(days(15), days(15).map(() => 100), '2026-12-12', {forecastTo: month});
        expect(pendingText(line.pending, 'USD')?.replace(/\u00a0/g, ' ').replace(/\u2060/g, '')).toBe('≈ $300 of it for Dec 13–15, not billed yet');
        expect(pendingText(null, 'USD')).toBeNull();
    });
});

describe('scope shares and keys', () => {
    it('never reads more than 100%', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(shareOf(2350, 1000)).toBe(100);
        expect(warn).toHaveBeenCalled();
        expect(shareOf(250, 1000)).toBe(25);
        expect(shareOf(5, 0)).toBeNull();
    });
    it('takes shares of the rows, the adjustment off, in either sign', () => {
        expect(rowsBase([600, 500], 1000, -100)).toBe(1100);
        expect(rowsBase([600, 200], 1000, 200)).toBe(800);
        // spend no row names stays in the base, as its own row
        expect(rowsBase([600, 137, 300], 1389)).toBe(1389);
        expect(rowsBase([600, 400], null)).toBe(1000);
    });
    it('matches a budget by its project id, not its title', () => {
        expect(budgetKey({...insightsFixture().budgets[0], project: 'CFD Aero', project_id: 'prj-1'})).toBe('prj-1');
        expect(budgetKey({...insightsFixture().budgets[0], project: 'CFD Aero'})).toBeNull();
    });
});

describe("one person's waste", () => {
    it('counts only disks of stopped desktops, the same on both tabs (a resuming or deleted desktop is not stopped)', () => {
        const result = personalWaste(insightsFixture(), 1500, [{state: 'STOPPED', amount: 3}, {state: 'stopping', amount: 2}, {state: 'running', amount: 50}, {state: 'resuming', amount: 7}, {state: 'deleted', cost: 1.8}]);
        expect(result.orphaned).toMatchObject({cost: 5, count: 2});
        expect(result.total).toBeCloseTo((result.cores?.cost ?? 0) + (result.idle?.cost ?? 0) + 5);
    });
    it('drops platform orphaned storage for a person with no idle disks', () => {
        const insights = insightsFixture();
        insights.storage.orphaned = {cost: '99', items: [{kind: 'desktop_disk', name: 'vol', cost: '99', owner: 'someone-else', bytes: null, estimate: true}]} as never;
        expect(personalWaste(insights, 1500, []).orphaned).toBeUndefined();
    });
});

describe('idle desktop hours', () => {
    it('can never pass desktop hours', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const desktops = insightsFixture().desktops;
        expect(idleHours({...desktops, hours: 30, idle_hours: 12})).toBe(12);
        expect(idleHours({...desktops, hours: 239, idle_hours: 511})).toBeNull();
        expect(warn).toHaveBeenCalled();
    });
});

it('calls a comparison window with under 80% of its days on record not comparable, instead of a percentage', () => {
    expect(delta(200, 100, 'Oct 18 – Nov 16', {known: 15, days: 30}).text).toBe('Not comparable: Oct 18 – Nov 16 has 15 of 30 days on record');
    expect(delta(200, 100, 'October', {known: 0, days: 31}).text).toBe('No October spend on record');
    expect(delta(200, 100, 'Oct 18 – Nov 16', {known: 30, days: 30}).text).toBe('+100% vs Oct 18 – Nov 16');
});

it('draws no comparison line before the comparison period has a record, so a readout never says $0 for a missing day', () => {
    const line = burnLine(['2026-12-01', '2026-12-02', '2026-12-03'], [10, 10, 10], '2026-12-03', {ghost: [null, 5, 5]});
    expect(line.ghost).toEqual([null, 5, 10]);
});

describe('budgets read as AWS Budgets reports them, and say what they are', () => {
    const base = {project: 'CFD Aero', project_id: 'prj-cfd', budget_name: 'cfd', limit: '40000', spent: '25200', forecast: '29736', pct_at_forecast: 74, headroom: '10264', status: 'ok' as const};
    it('sets a monthly budget beside its Cost Explorer spend when the two differ by more than 10%', () => {
        expect(budgetSourceGap({...base, time_unit: 'MONTHLY'}, 12023)).toEqual({budgets: 25200, costExplorer: 12023});
        expect(budgetSourceGap({...base, time_unit: 'MONTHLY'}, 24000)).toBeNull();
        // an annual budget's spent covers the year: no month to compare with
        expect(budgetSourceGap({...base, time_unit: 'ANNUALLY'}, 12023)).toBeNull();
        expect(budgetSourceGap({...base, time_unit: 'MONTHLY'}, null)).toBeNull();
    });
    it('scales what an annual budget has spent to a month while it has no forecast', () => {
        const rollup = budgetRollup([{...base, limit: '120000', spent: '60000', forecast: null, time_unit: 'ANNUALLY', monthly_limit: '10000', monthly_forecast: null}]);
        expect(rollup).toMatchObject({limit: 10000, forecast: 5000, pct: 50});
    });
    it('names the period of each budget and its monthly equivalent', () => {
        expect(budgetPeriodText({...base, time_unit: 'MONTHLY', monthly_limit: '40000'}, 'USD')).toBe('monthly budget');
        expect(budgetPeriodText({...base, limit: '30000', time_unit: 'ANNUALLY', monthly_limit: '2500'}, 'USD')).toBe('annual budget · ≈ $2,500 a month');
        expect(budgetPeriodText({...base, time_unit: null}, 'USD')).toBeNull();
    });
});

describe('idle desktops are counted by the server, not by the length of its top-25 list', () => {
    it('says 40 desktops when the list holds one', () => {
        const insights = insightsFixture();
        insights.desktops.idle_desktops = 40;
        expect(waste(insights, 1500).idle?.count).toBe(40);
    });
});

describe('the costs cache says which days are billed', () => {
    it('ends billing the day before the first estimated day', () => {
        const day = (date: string, status: string) => ({date, day: Number(date.slice(8)), amount: 1, status});
        const line = {amount: 3, daily: [day('2026-12-01', 'ready'), day('2026-12-02', 'ready'), day('2026-12-03', 'estimated')]};
        const month = {start_date: '2026-12-01', end_date: '2026-12-03', jobs: line, desktops: {}, desktop_disks: {}, shared_storage: {}, ai: {}};
        expect(monthBilledThrough(month)).toBe('2026-12-02');
        expect(monthBilledThrough({...month, jobs: {amount: 1, daily: [day('2026-12-01', 'ready')]}})).toBeNull();
    });
    it('reads a small share as <1%, never 0%', () => {
        expect(shareText(22.17, 28571)).toBe('<1%');
        expect(shareText(0, 100)).toBe('');
    });
});

describe('the budget label on the hero chart', () => {
    it('goes under its line when the line is near the top and the billed-through marker is there', () => {
        // marker text sits at top - 10; a label 6px above a line at top + 6 would overlap it
        expect(budgetLabelY(34, 22, true)).toBe(48);
        expect(budgetLabelY(34, 22, false)).toBe(28);
        expect(budgetLabelY(120, 22, true)).toBe(114);
    });
});

it('moves the budget label to the right end when the billed-through line would cross it', () => {
    // a 375 phone plot: the label at the left spans about 50 to 150, and Dec 13 of 31 falls at about 130
    expect(budgetLabelX(46, 340, 'Budgets $90.8K', 130)).toEqual({x: 336, anchor: 'end'});
    expect(budgetLabelX(46, 900, 'Budgets $90.8K', 500)).toEqual({x: 50, anchor: 'start'});
    expect(budgetLabelX(46, 340, 'Budgets $90.8K', null)).toEqual({x: 50, anchor: 'start'});
});
