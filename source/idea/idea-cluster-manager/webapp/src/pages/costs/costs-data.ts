// The arithmetic behind the Costs panels. No React here, so every rule has a plain test.
import {MyCostsMonth} from '../../client/data-model';
import {JobRow, ReportingBudget, ReportingFacet, ReportingInsights, ReportingNumber, ReportingRow} from '../../client/reporting-model';
import {calendarDays, FACET_COLORS, money, numeric, percent} from '../reporting/reporting-format';

export const FACET_ORDER: {key: ReportingFacet; label: string; view: string; color: string}[] = [
    {key: 'jobs', label: 'Jobs', view: 'jobs', color: FACET_COLORS.jobs},
    {key: 'desktops', label: 'Desktops', view: 'desktops', color: FACET_COLORS.desktops},
    {key: 'desktop_disks', label: 'Desktop disks', view: 'desktops', color: FACET_COLORS.desktop_disks},
    {key: 'shared_storage', label: 'Storage', view: 'storage', color: FACET_COLORS.shared_storage},
    {key: 'ai', label: 'AI', view: 'ai', color: FACET_COLORS.ai}
];
export type FacetAmounts = Partial<Record<ReportingFacet, number | null>>;

const sum = (values: (number | null | undefined)[]) => values.reduce<number>((total, value) => total + (value ?? 0), 0);

/** A period's spend by facet from a report: disks and AI come from their daily list. */
export function insightFacets(insights: ReportingInsights): FacetAmounts {
    const daily = insights.daily_by_facet ?? [];
    const facet = (key: 'desktop_disks' | 'ai') => daily.some(row => row.facet === key) ? sum(daily.filter(row => row.facet === key).map(row => numeric(row.cost))) : null;
    return {jobs: numeric(insights.jobs.cost), desktops: numeric(insights.desktops.cost), desktop_disks: facet('desktop_disks'), shared_storage: numeric(insights.storage.cost), ai: facet('ai')};
}
export const facetTotal = (amounts: FacetAmounts) => Object.values(amounts).some(value => value != null) ? sum(Object.values(amounts)) : null;

/** "Dec 13–15", "Dec 13", "Nov 30 – Dec 2" */
export function dayRange(first: string, last: string) {
    const label = (day: string) => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', month: 'short', day: 'numeric'}).format(new Date(`${day}T12:00:00Z`));
    if (first === last) return label(first);
    return first.slice(0, 7) === last.slice(0, 7) ? `${label(first)}–${Number(last.slice(8))}` : `${label(first)} – ${label(last)}`;
}
export const shortDay = (day: string) => dayRange(day, day);
export const monthLabel = (day: string) => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', month: 'long'}).format(new Date(`${day}T12:00:00Z`));

/** money with its basis: an estimate reads "≈ $1,240", never as a billed figure */
export const basisMoney = (value: ReportingNumber | null | undefined, currency: string, estimate = false) => {
    const text = money(value, currency);
    return estimate && numeric(value) != null ? `≈\u00a0${text}` : text; // the sign never wraps away from its amount
};

/** a part's share of a whole, in the words every table uses: a small part reads "<1%", never "0%" */
export const shareText = (value: number | null | undefined, total: number | null | undefined) => total != null && total > 0 && value ? percent(value / total * 100) : '';

/** a calendar month's facet is an estimate: disks and AI always, storage when it is a share, everything when Cost Explorer is missing */
export const monthFacetEstimate = (key: string, month?: MyCostsMonth | null) => !!month?.fallback_estimate || key === 'desktop_disks' || key === 'ai'
    || (key === 'shared_storage' && month?.shared_storage?.status === 'estimated_share');

/** the last day the costs cache marks billed: the day before the first estimated day, null when none is marked */
export function monthBilledThrough(month?: MyCostsMonth | null): string | null {
    if (!month) return null;
    const keys = ['jobs', 'desktops', 'desktop_disks', 'shared_storage', 'ai'] as const;
    const estimated = keys.flatMap(key => (month[key]?.daily ?? []).filter(day => day.status === 'estimated').map(day => day.date)).sort()[0];
    if (!estimated) return null;
    const before = new Date(Date.parse(`${estimated}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    return before >= month.start_date ? before : null;
}

/** "+12% vs Nov 1–12", neutral words: spend going up is not a failure. */
export function delta(current: number | null | undefined, previous: number | null | undefined, label: string, record?: {known: number; days: number} | null): {text: string; direction: 'up' | 'down' | 'flat' | null} {
    // a comparison window mostly without data would print a big, false change
    if (record && record.days > 0 && record.known === 0) return {text: `No ${label} spend on record`, direction: null};
    if (record && record.days > 0 && record.known / record.days < 0.8) return {text: `Not comparable: ${label} has ${record.known} of ${record.days} days on record`, direction: null};
    if (current == null || previous == null || !Number.isFinite(previous) || previous === 0) return {text: `No ${label} total to compare`, direction: null};
    const change = (current - previous) / Math.abs(previous) * 100;
    if (Math.abs(change) < 0.5) return {text: `About the same as ${label}`, direction: 'flat'};
    return {text: `${change > 0 ? '+' : '−'}${Math.abs(change) >= 10 ? Math.round(Math.abs(change)) : Math.abs(change).toFixed(1)}% vs ${label}`, direction: change > 0 ? 'up' : 'down'};
}

export type BudgetStatusKey = 'over' | 'forecast_over' | 'near' | 'ok' | 'unknown';
export const BUDGET_STATUS: Record<BudgetStatusKey, {type: 'error' | 'warning' | 'success' | 'pending'; label: string; tone: string}> = {
    over: {type: 'error', label: 'Over budget', tone: 'over'},
    forecast_over: {type: 'error', label: 'Forecast over', tone: 'over'},
    near: {type: 'warning', label: 'Near budget', tone: 'warn'},
    ok: {type: 'success', label: 'Within budget', tone: 'ok'},
    unknown: {type: 'pending', label: 'Status not known', tone: 'muted'}
};
/**
 * One rule for a budget's status, read from the figures the row shows (the bar, the percentage and the
 * column are the forecast): spent past the limit is over, a forecast past it is forecast over, a
 * forecast at 85% or more is near (the server's threshold). Every list, count and briefing uses it.
 */
export function budgetStatus(budget: ReportingBudget): BudgetStatusKey {
    const limit = numeric(budget.limit), spent = numeric(budget.spent), forecast = numeric(budget.forecast);
    if (limit == null || !(limit > 0) || spent == null) return budget.status === 'over' ? 'over' : budget.status === 'watch' ? 'near' : budget.status === 'ok' ? 'ok' : 'unknown';
    if (spent >= limit) return 'over';
    const pct = forecast != null ? forecast / limit * 100 : spent / limit * 100;
    if (forecast != null && pct >= 100) return 'forecast_over';
    return pct >= 85 ? 'near' : 'ok';
}
/** limit minus the forecast (the table's stated definition); minus spent only when there is no forecast */
export function budgetHeadroom(budget: ReportingBudget): number | null {
    const limit = numeric(budget.limit), forecast = numeric(budget.forecast) ?? numeric(budget.spent);
    return limit == null || forecast == null ? numeric(budget.headroom) : limit - forecast;
}

/** a month of the budget's forecast; with none yet, what was spent, scaled to a month as the server scales the limit */
function monthlyForecast(budget: ReportingBudget): number | null {
    const limit = numeric(budget.limit), monthly = numeric(budget.monthly_limit), spent = numeric(budget.spent);
    return numeric(budget.monthly_forecast) ?? (spent != null && monthly != null && limit != null && limit > 0 ? spent * monthly / limit : spent);
}

export interface BudgetRollup {
    limit: number;
    forecast: number;
    pct: number | null;
    /** budgets in the sums, and those left out because their unit doesn't convert to a month */
    counted: number;
    excluded: ReportingBudget[];
    /** spent or forecast past the limit, and forecast at 85% or more (budgetStatus) */
    over: number;
    near: number;
}
/** Only like-for-like budgets add up: each budget's monthly equivalent, as the server gives it. */
export function budgetRollup(budgets: ReportingBudget[]): BudgetRollup {
    const counted = budgets.filter(budget => numeric(budget.monthly_limit) != null && numeric(budget.monthly_forecast ?? budget.monthly_limit) != null);
    const limit = sum(counted.map(budget => numeric(budget.monthly_limit)));
    const forecast = sum(counted.map(monthlyForecast));
    return {limit, forecast, pct: limit > 0 ? forecast / limit * 100 : null, counted: counted.length, excluded: budgets.filter(budget => !counted.includes(budget)),
        over: budgets.filter(budget => ['over', 'forecast_over'].includes(budgetStatus(budget))).length, near: budgets.filter(budget => budgetStatus(budget) === 'near').length};
}
export const UNIT_WORDS: Record<string, string> = {DAILY: 'daily', MONTHLY: 'monthly', QUARTERLY: 'quarterly', ANNUALLY: 'annual', CUSTOM: 'custom period'};
/** "monthly budget", "annual budget · ≈ $2,500 a month": what a budget row's figures cover */
export function budgetPeriodText(budget: ReportingBudget, currency: string) {
    if (!budget.time_unit) return null;
    const word = `${UNIT_WORDS[budget.time_unit] ?? budget.time_unit.toLowerCase()} budget`;
    const monthly = numeric(budget.monthly_limit);
    return budget.time_unit !== 'MONTHLY' && monthly != null ? `${word} · ≈ ${money(monthly, currency)} a month` : word;
}
/**
 * AWS Budgets and Cost Explorer read the same month differently (Budgets count spend tagged outside IDEA):
 * the two figures when a monthly budget's spent differs from the project's Cost Explorer spend by more than 10%.
 */
export function budgetSourceGap(budget: ReportingBudget, costExplorer: number | null | undefined): {budgets: number; costExplorer: number} | null {
    const spent = numeric(budget.spent);
    if (budget.time_unit !== 'MONTHLY' || spent == null || costExplorer == null || !(Math.max(spent, costExplorer) > 0)) return null;
    return Math.abs(spent - costExplorer) > 0.1 * Math.max(spent, costExplorer) ? {budgets: spent, costExplorer} : null;
}

export interface Mover {key: string; label: string; before: number; now: number; change: number}
/** The biggest changes by size, either way, between two listings of the same table. */
export function movers(now: ReportingRow[], before: ReportingRow[], limit = 5): Mover[] {
    const rows = new Map<string, Mover>();
    const take = (row: ReportingRow, side: 'now' | 'before') => {
        const entry = rows.get(row.key) ?? {key: row.key, label: row.label, before: 0, now: 0, change: 0};
        entry[side] = numeric(row.spend_total) ?? 0;
        if (side === 'now') entry.label = row.label;
        rows.set(row.key, entry);
    };
    before.forEach(row => take(row, 'before'));
    now.forEach(row => take(row, 'now'));
    return Array.from(rows.values()).map(entry => ({...entry, change: entry.now - entry.before}))
        .filter(entry => Math.abs(entry.change) >= 1)
        .sort((a, b) => Math.abs(b.change) - Math.abs(a.change) || a.label.localeCompare(b.label)).slice(0, limit);
}

/** sample: the names come from this many listed jobs, not every job (the server has no per-person waste) */
export interface WasteRow {cost: number; covered: number | null; count: number; top: {name: string; cost: number}[]; sample?: number}
/** basis: what spend is (the hero's total, or a project's measured job cost, which its unused cores are a share of) */
export interface Waste {cores?: WasteRow; idle?: WasteRow; orphaned?: WasteRow; total: number; spend: number | null; basis?: string}

const unusedShare = (job: JobRow) => job.cost == null || job.cpu_efficiency_pct == null ? 0 : (numeric(job.cost) ?? 0) * Math.max(0, 1 - job.cpu_efficiency_pct / 100);
function topBy<T>(rows: T[], name: (row: T) => string, cost: (row: T) => number, limit = 3) {
    const totals = new Map<string, number>();
    rows.forEach(row => totals.set(name(row), (totals.get(name(row)) ?? 0) + cost(row)));
    return Array.from(totals, ([key, value]) => ({name: key, cost: value})).filter(row => row.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, limit);
}
/**
 * The money that bought nothing, from the same fields as the Jobs and Desktops tiles. A ratio that
 * can't be true (unused cores at 98% of what the jobs cost, idle time over desktop spend) is left
 * out and logged, so a bad measurement never reaches a reader as a finding.
 */
export function waste(insights: ReportingInsights, spend: number | null, basis?: string): Waste {
    const result: Waste = {total: 0, spend, basis};
    const jobs = insights.jobs;
    const wasted = numeric(jobs.wasted_cost), covered = numeric(jobs.efficiency_cost ?? jobs.cost);
    if (wasted != null && wasted > 0 && jobs.jobs_with_efficiency > 0) {
        if (covered != null && wasted >= 0.98 * covered) console.warn('Costs: unused core cost is at least 98% of the measured job cost; left out', {wasted, covered});
        else {
            const jobsWithWaste = [...jobs.least_efficient, ...jobs.costliest].filter((job, index, all) => all.findIndex(other => other.job_id === job.job_id) === index);
            // a name's part can't pass the whole it is part of
            result.cores = {cost: wasted, covered, count: jobs.jobs_with_efficiency, sample: jobsWithWaste.length,
                top: topBy(jobsWithWaste, job => job.owner, unusedShare).map(row => ({...row, cost: Math.min(row.cost, wasted)}))};
        }
    }
    const desktops = insights.desktops;
    const idle = numeric(desktops.idle_cost), desktopCost = numeric(desktops.cost);
    if (idle != null && idle > 0 && desktops.desktops_with_activity > 0) {
        if (desktopCost != null && idle > desktopCost) console.warn('Costs: idle desktop cost is more than desktop spend; left out', {idle, desktopCost});
        // the count comes from the server before its list is cut to 25, never from the list's length
        else result.idle = {cost: idle, covered: desktopCost, count: desktops.idle_desktops ?? (desktops.least_efficient.filter(row => (numeric(row.idle_cost) ?? 0) > 0).length || desktops.desktops_with_activity),
            top: (desktops.idle_by_user?.length ? desktops.idle_by_user.map(row => ({name: row.name, cost: numeric(row.cost) ?? 0})) : topBy(desktops.least_efficient, row => row.name ?? row.owner, row => numeric(row.idle_cost) ?? 0))
                .filter(row => row.name !== 'Other' && row.cost > 0).slice(0, 3)};
    }
    const orphaned = insights.storage.orphaned;
    const orphanedCost = numeric(orphaned?.cost);
    if (orphaned && orphanedCost != null && orphanedCost > 0) result.orphaned = {cost: orphanedCost, covered: null, count: orphaned.items.length,
        top: topBy(orphaned.items, item => item.owner ?? item.name, item => numeric(item.cost) ?? 0)};
    result.total = sum([result.cores?.cost, result.idle?.cost, result.orphaned?.cost]);
    return result;
}

/** cumulative sums, null where a day has no amount and nothing came before */
export function runningTotal(values: (number | null)[]) {
    let total = 0;
    return values.map(value => total += value ?? 0);
}

/** Every day of a report's period with its spend, all five facets summed; null where no part has the day. */
export function insightDaily(insights: ReportingInsights): {days: string[]; values: (number | null)[]} {
    const totals = new Map<string, number>();
    const add = (day: string, cost: ReportingNumber | null | undefined) => totals.set(day, (totals.get(day) ?? 0) + (numeric(cost) ?? 0));
    insights.jobs.daily_by_project.forEach(row => add(row.date, row.cost));
    insights.desktops.daily_top_users.forEach(row => add(row.date, row.cost));
    (insights.storage.daily_by_category ?? []).forEach(row => add(row.date, row.cost));
    (insights.daily_by_facet ?? []).forEach(row => add(row.date, row.cost));
    const days = calendarDays(insights.period.start, insights.period.end);
    return {days, values: days.map(day => totals.has(day) ? totals.get(day)! : null)};
}

/**
 * The burn line from daily amounts: billed days solid, days with amounts after billed_through as
 * estimates, then the pace to the end of a calendar month. The ghost is the period before, day for day.
 */
export function burnLine(days: string[], values: (number | null)[], billedThrough: string | null | undefined, options: {forecastTo?: string[]; ghost?: (number | null)[]; ghostLabel?: string; ghostStart?: string; budget?: number | null; budgetLabel?: string; estimateOnly?: boolean} = {}) {
    const all = [...days, ...(options.forecastTo ?? []).filter(day => day > (days.at(-1) ?? ''))];
    const lastKnown = values.findLastIndex(value => value != null);
    const billedIndex = billedThrough ? days.findLastIndex(day => day <= billedThrough) : lastKnown;
    const running = runningTotal(values);
    const billed = all.map((_, i) => i <= billedIndex && i < days.length ? running[i] : null);
    const estimate = all.map((_, i) => i >= billedIndex && i <= lastKnown && lastKnown > billedIndex ? running[i] : null);
    const known = lastKnown >= 0 ? running[lastKnown] : 0;
    const pace = billedIndex >= 0 ? running[billedIndex] / (billedIndex + 1) : 0;
    const forecastable = !!options.forecastTo && lastKnown >= 0 && lastKnown < all.length - 1 && billedIndex >= 0;
    const forecast = all.map((_, i) => forecastable && i >= lastKnown ? known + pace * (i - lastKnown) : null);
    // a comparison day before its period has any record is no data, not $0
    const firstGhost = options.ghost ? options.ghost.findIndex(value => value != null) : -1;
    const ghost = options.ghost ? runningTotal(options.ghost).slice(0, all.length).map((value, i) => firstGhost < 0 || i < firstGhost ? null : value) : undefined;
    const top = forecast.at(-1) ?? known;
    const crossAt = options.budget && options.budget > 0 ? [...billed.map((value, i) => value ?? estimate[i] ?? forecast[i])].findIndex(value => value != null && value >= options.budget!) : -1;
    return {days: all, billed, estimate, forecast, ghost, ghostLabel: options.ghostLabel, ghostStart: options.ghostStart, budget: options.budget, budgetLabel: options.budgetLabel,
        billedThrough: billedIndex >= 0 ? days[billedIndex] : null, crossing: crossAt >= 0 && top >= (options.budget ?? Infinity) ? all[crossAt] : null, estimateOnly: options.estimateOnly,
        pending: lastKnown > billedIndex ? {days: days.slice(billedIndex + 1, lastKnown + 1), cost: known - (billedIndex >= 0 ? running[billedIndex] : 0)} : null,
        forecastTotal: forecastable ? forecast.at(-1)! : null};
}

/**
 * The one month-end forecast every surface quotes (hero, chart end label, briefing, budget
 * sentence): the burn line's last point and the day it lands on. Null when there is nothing to
 * forecast (another period, the month fully billed, or nothing billed yet).
 */
export function monthPace(line?: {days: string[]; forecastTotal: number | null} | null): {total: number; through: string} | null {
    return line?.forecastTotal != null && line.days.length ? {total: line.forecastTotal, through: line.days.at(-1)!} : null;
}
/** "On pace for $93,329 by Dec 31" */
// no-break spaces inside a date ("Dec\u00a031", "Dec\u00a014–16"), so a line never breaks inside one
const keep = (text: string) => text.replace(/ /g, '\u00a0').replace(/–/g, '\u2060–\u2060');
export const paceText = (pace: {total: number; through: string}, currency: string) => `On pace for ${money(pace.total, currency)} by ${keep(shortDay(pace.through))}`;
/** "≈ $7,000 of it for Dec 13–15, not billed yet": the headline includes these days, and says so */
export const pendingText = (pending: {days: string[]; cost: number} | null | undefined, currency: string) =>
    pending && pending.cost > 0 && pending.days.length ? `≈ ${money(pending.cost, currency)} of it for ${keep(dayRange(pending.days[0], pending.days.at(-1)!))}, not billed yet` : null;

/** a budget's project key: its project id, the key of the project row and of the project filter */
export const budgetKey = (budget: ReportingBudget) => budget.project_id ?? null;

/** The scoped project's or person's share of a total, never past 100%: a larger part means the scopes differ. */
export function shareOf(value: number, total: number | null | undefined) {
    if (total == null || !(total > 0)) return null;
    if (value > total * 1.0005) {
        console.warn('Costs: a part is larger than its total; share capped at 100%', {value, total});
        return 100;
    }
    return Math.max(0, value / total * 100);
}

/**
 * What every share on the costs pages is of: the rows' own sum (measured jobs, desktops, people) plus any spend in the
 * total that no row names, so the rows add to 100% in every scope. A person's or project's total is their bill, the rows
 * plus an adjustment of either sign: the adjustment is taken off and never gets a share. The server's share_pct agrees.
 */
export function rowsBase(values: number[], total: number | null | undefined, adjustment?: number | null) {
    const listed = values.reduce((sum, value) => sum + Math.max(0, value), 0);
    const rest = total == null ? 0 : total - (adjustment ?? 0) - listed;
    return listed + (rest >= 0.5 ? rest : 0);
}

const STOPPED_DISK_STATES = ['stopped', 'stopping'];
/**
 * One person's waste, the same on My costs and on All costs scoped to them: unused cores and idle
 * desktops from their insights, and disks of their stopped desktops from their costs (a deleted desktop's disk is
 * orphaned storage, on All costs).
 */
export function personalWaste(insights: ReportingInsights, spend: number | null, disks?: {state?: string; amount?: number; cost?: number}[] | null): Waste {
    const result = waste(insights, spend);
    const idle = (disks ?? []).filter(disk => STOPPED_DISK_STATES.includes(disk.state?.toLowerCase() ?? ''));
    const cost = idle.reduce((total, disk) => total + (disk.amount ?? disk.cost ?? 0), 0);
    result.orphaned = cost > 0 ? {cost, covered: null, count: idle.length, top: []} : undefined;
    result.total = sum([result.cores?.cost, result.idle?.cost, result.orphaned?.cost]);
    return result;
}

/** Idle hours are checks taken while a desktop runs, so they can't pass its running hours; null (and logged) when they do. */
export function idleHours(desktops: ReportingInsights['desktops']): number | null {
    const idle = numeric(desktops.idle_hours), running = numeric(desktops.hours);
    if (idle == null) return null;
    if (running != null && idle > running) {
        console.warn('Costs: idle desktop hours are more than desktop hours; left out', {idle, running});
        return null;
    }
    return idle;
}

/**
 * Daily amounts scaled so they add up to the headline total. The daily detail can cover less than the
 * total (a project's daily rows are job spend only; desktops are by top users), and the burn line,
 * its forecast and the "of it not billed yet" figure must agree with the number above them.
 * shortcut: spreads the undetailed spend in proportion to the detailed days; upgrade when every facet is reported by day for every scope.
 */
export function anchoredDaily(series: {days: string[]; values: (number | null)[]}, total: number | null | undefined) {
    const known = series.values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
    if (total == null || !(known > 0) || Math.abs(total - known) < 0.5) return series;
    if (Math.abs(total - known) > total * 0.005) console.warn('Costs: the daily detail differs from the total by more than 0.5%; scaled to the total', {total, known});
    const scale = total / known;
    return {days: series.days, values: series.values.map(value => value == null ? null : value * scale)};
}

const MONTH_FACETS = ['jobs', 'desktops', 'desktop_disks', 'shared_storage', 'ai'] as const;
/** a month's spend per day from the costs cache, all facets summed; null where no facet has the day */
export function monthDaily(month: MyCostsMonth) {
    const days = calendarDays(month.start_date, month.end_date);
    const values = days.map(day => {
        const amounts = MONTH_FACETS.map(key => month[key]?.daily?.find(point => point.date === day)?.amount).filter((value): value is number => value != null);
        return amounts.length ? amounts.reduce((total, value) => total + value, 0) : null;
    });
    return {days, values};
}
/** the days of a month from its first to its last */
export const wholeMonth = (start: string) => calendarDays(start, new Date(Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)), 0)).toISOString().slice(0, 10));
/**
 * A person's calendar month as a burn line, the one My costs, All costs for that person and Home
 * all draw: so "On pace for" is one figure wherever it appears.
 */
export const monthBurn = (month: MyCostsMonth, billedThrough: string | null | undefined, options: Parameters<typeof burnLine>[3] = {}) => {
    const series = monthDaily(month);
    return burnLine(series.days, series.values, billedThrough, {forecastTo: series.days.length ? wholeMonth(month.start_date) : undefined, ...options});
};

/** how many days of a period's daily series have any amount: the comparison window's record */
export const dayRecord = (insights?: ReportingInsights | null) => {
    if (!insights) return null;
    const {values} = insightDaily(insights);
    return {known: values.filter(value => value != null).length, days: values.length};
};
