import {ReportingBudget, ReportingCoverage, ReportingNumber, StorageCategory} from '../../client/reporting-model';
import {formatAxisMoney, formatBytes, formatCount, formatMoney, seriesColor} from '../../ui';

export const numeric = (value: ReportingNumber | null | undefined): number | null => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
export const money = (value: ReportingNumber | null | undefined, currency = 'USD') => formatMoney(numeric(value), currency);
/** @deprecated money already drops cents from $100 up; kept for existing callers. */
export const wholeMoney = money;
export const axisMoney = formatAxisMoney;
export const hours = (value: ReportingNumber | null | undefined) => numeric(value) == null ? '—' : Number(value) > 0 && Number(value) < 0.05 ? '<0.1' : formatCount(value);
/** hours in a table column: one rule, whole hours from 10 up and one decimal below ("7.5", "65", "123") */
export const columnHours = (value: ReportingNumber | null | undefined) => numeric(value) == null || Number(value) === 0 || Number(value) < 0.05 ? hours(value)
    : Number(value).toLocaleString('en-US', Math.abs(Number(value)) >= 10 ? {maximumFractionDigits: 0} : {minimumFractionDigits: 1, maximumFractionDigits: 1});
export const percent = (value: ReportingNumber | null | undefined) => numeric(value) == null ? '—' : Number(value) > 0 && Number(value) < 1 ? '<1%' : `${Math.round(Number(value))}%`;
const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
/** one size format for every costs chart, tile and table: three significant figures ("9.96 TiB", "212 TiB") */
export const bytes = (value: ReportingNumber | null | undefined) => {
    let size = numeric(value);
    if (size == null) return formatBytes(null);
    let unit = 0;
    while (Math.abs(size) >= 1024 && unit < BYTE_UNITS.length - 1) {size /= 1024; unit += 1;}
    return `${sig3(size)} ${BYTE_UNITS[unit]}`;
};
export const sig3 = (value: number) => new Intl.NumberFormat('en-US', {maximumSignificantDigits: 3}).format(value);
export function date(value: string, timezone: string, withTime = false): string {
    // API calendar dates are already cluster-local and must not shift to the previous day.
    const calendar = /^\d{4}-\d{2}-\d{2}$/.test(value);
    return new Intl.DateTimeFormat('en-US', {timeZone: calendar ? 'UTC' : timezone, month: 'short', day: 'numeric', ...(withTime && !calendar ? {hour: 'numeric', minute: '2-digit'} as const : {year: 'numeric'} as const)}).format(new Date(calendar ? `${value}T12:00:00Z` : value));
}
export const updated = (value: string, timezone: string) => `Updated ${new Intl.DateTimeFormat('en-US', {timeZone: timezone, hour: 'numeric', minute: '2-digit'}).format(new Date(value))}`;

export function metricInfo(details: ReportingCoverage | undefined, timezone: string, definition = 'Adds the amounts for this period.'): string {
    if (!details) return definition;
    const sentences = [definition];
    // A combined row keeps only the largest of its parts' missing-day counts, not which days: a floor.
    if (details.missing_days > 0 || details.missing_records > 0) sentences.push(`Missing ${details.missing_days > 0 ? `at least ${details.missing_days === 1 ? 'a day' : `${details.missing_days} days`}` : '0 days'} and ${details.missing_records} records.`);
    else if (details.total_count > 0) sentences.push(`Uses ${details.eligible_count} of ${details.total_count} records.`);
    if (details.available_start && details.available_end) sentences.push(`Data from ${date(details.available_start, timezone)} to ${date(details.available_end, timezone)}.`);
    else if (details.source_as_of) sentences.push(`${updated(details.source_as_of, timezone)}.`);
    return sentences.slice(0, 3).join(' ');
}

// Entity colors (projects, users, queues) come from the series tokens, ranked by total.
export const palette = Array.from({length: 7}, (_, i) => seriesColor(i));
// Everyone outside the named series: a quiet neutral, never a rank color.
export const OTHER_COLOR = 'var(--text-3)';
/** a colour slot from the name alone, so a project or person keeps its colour on every chart and tab (collisions fall to free slots) */
export function stableColors(names: string[]) {
    const slot = (name: string) => {let h = 2166136261; for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619); return (h >>> 0) % palette.length;};
    return new Map(names.map(name => [name, slot(name)]));
}
export function rankedColors(points: {name: string; value: number}[]) {
    const totals = new Map<string, number>();
    points.forEach(({name, value}) => totals.set(name, (totals.get(name) ?? 0) + value));
    return new Map(Array.from(totals.keys()).sort((a, b) => totals.get(b)! - totals.get(a)! || a.localeCompare(b)).map((name, i) => [name, i]));
}
export const colorByName = (name: string, ranks = new Map([['Last month', 0], ['This month', 1]])) => name === 'Other' ? OTHER_COLOR : palette[(ranks.get(name) ?? 0) % palette.length];
export function calendarDays(start: string, end: string): string[] {
    const days = [];
    for (let time = Date.parse(start); time <= Date.parse(end); time += 86400000) days.push(new Date(time).toISOString().slice(0, 10));
    return days;
}
export interface NamedPoint {name: string; x: string; value: number}
// Keep at most as many named series as there are colors (seven), then Other in its neutral.
export function cappedSeries(points: NamedPoint[], ranks = rankedColors(points), days?: string[]) {
    const totals = new Map<string, number>();
    const xs = days ?? Array.from(new Set(points.map(point => point.x))).sort();
    for (const point of points) totals.set(point.name, (totals.get(point.name) ?? 0) + point.value);
    const names = Array.from(totals.keys()).filter(name => name !== 'Other').sort((a, b) => totals.get(b)! - totals.get(a)! || a.localeCompare(b));
    const kept = names.slice(0, palette.length);
    const grouped = new Map<string, Map<string, number>>();
    for (const point of points) {
        const name = kept.includes(point.name) ? point.name : 'Other';
        if (!grouped.has(name)) grouped.set(name, new Map());
        const values = grouped.get(name)!;
        values.set(point.x, (values.get(point.x) ?? 0) + point.value);
    }
    const colors = chartColors(kept, ranks);
    return [...kept, ...(grouped.has('Other') ? ['Other'] : [])].map(title => ({title, color: colors.get(title) ?? OTHER_COLOR, data: xs.map(x => ({x, y: grouped.get(title)?.get(x) ?? 0}))}));
}
/** a series whose daily amounts stay within a fifth of their mean (coefficient of variation) reads as flat in a bar */
export const STEADY_CV = 0.2;
/**
 * Stacked series ordered bottom-up so the floor of the stack is flat: first the steady series (coefficient of
 * variation at most STEADY_CV over the days with any spend), biggest mean lowest; then the rest by how much each
 * reliably adds a day, its mean minus one standard deviation (floored at 0), then by mean. Storage, the same every
 * day, sits under spiky job spend even when jobs cost more, and the day-to-day change rides on top.
 */
export function steadyFirst<T extends {data: {y: number | null}[]}>(series: T[]): T[] {
    const days = (series[0]?.data ?? []).map((_, i) => i).filter(i => series.some(item => (item.data[i]?.y ?? 0) !== 0));
    const level = (item: T) => {
        const values = days.map(i => item.data[i]?.y ?? 0);
        const mean = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
        const sd = values.length ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length) : 0;
        return {steady: mean > 0 && sd / mean <= STEADY_CV, floor: Math.max(0, mean - sd), mean};
    };
    const levels = new Map(series.map(item => [item, level(item)]));
    return series.map((item, index) => ({item, index, ...levels.get(item)!})).sort((a, b) => Number(b.steady) - Number(a.steady)
        || (a.steady ? 0 : b.floor - a.floor) || b.mean - a.mean || a.index - b.index).map(entry => entry.item);
}
// A name keeps its page-wide color when that color is free in this chart; the rest take the colors
// this chart has not used, so no two series in one chart ever share a color.
export function chartColors(names: string[], ranks: Map<string, number>): Map<string, string> {
    const taken = new Map<string, number>();
    const used = new Set<number>();
    for (const name of names) {
        const rank = ranks.get(name);
        if (rank != null && rank < palette.length && !used.has(rank)) {
            taken.set(name, rank);
            used.add(rank);
        }
    }
    const free = palette.map((_, index) => index).filter(index => !used.has(index));
    for (const name of names) if (!taken.has(name) && free.length) taken.set(name, free.shift()!);
    return new Map(Array.from(taken, ([name, index]) => [name, palette[index]]));
}
// Compare tiers on aligned dates; missing tier measurements are not zero bytes.
export function measuredTierPoints(points: NamedPoint[]): NamedPoint[] {
    const names = new Set(points.map(point => point.name));
    const measured = new Map<string, Set<string>>();
    for (const point of points) {
        if (!measured.has(point.x)) measured.set(point.x, new Set());
        measured.get(point.x)!.add(point.name);
    }
    return points.filter(point => measured.get(point.x)!.size === names.size);
}
export const budgetPresentation = {
    ok: {type: 'success' as const, label: 'Within budget', tone: 'ok'},
    watch: {type: 'warning' as const, label: 'Near budget', tone: 'warn'},
    over: {type: 'error' as const, label: 'Over budget', tone: 'over'}
};
// A status the server adds later must not take the page down: it reads as unknown, in neutral.
export const budgetState = (status: ReportingBudget['status'] | string | null | undefined) =>
    budgetPresentation[status as ReportingBudget['status']] ?? {type: 'pending' as const, label: 'Status not known', tone: 'muted'};

// What the money is: one color per kind of spend, the same on every chart (DESIGN.md "Chart series").
export const FACET_COLORS = {jobs: 'var(--series-1)', desktops: 'var(--series-2)', shared_storage: 'var(--series-3)', storage: 'var(--series-3)',
    platform: 'var(--series-4)', desktop_disks: 'var(--series-5)', ai: 'var(--series-7)'} as const;
export const STORAGE_CATEGORIES: Record<StorageCategory, {label: string; color: string}> = {
    ssd: {label: 'SSD', color: 'var(--storage-ssd)'},
    backups: {label: 'Backups', color: 'var(--storage-backups)'},
    transfer: {label: 'Transfer', color: 'var(--storage-transfer)'},
    scratch: {label: 'Scratch (Lustre)', color: 'var(--storage-scratch)'},
    capacity_pool: {label: 'Capacity pool', color: 'var(--storage-capacity-pool)'},
    throughput: {label: 'Throughput', color: 'var(--storage-throughput)'},
    other: {label: 'Other', color: 'var(--storage-other)'}
};
export const storageCategory = (category: string) => STORAGE_CATEGORIES[category as StorageCategory] ?? STORAGE_CATEGORIES.other;
// Low efficiency is something to act on, not a failure; red stays reserved for over-budget.
// finishing early is not a problem for walltime (cost follows elapsed time), so only an overrun warns.
export const efficiencyStatus = (value: number, metric = 'cpu_efficiency_pct') =>
    value >= 70 && value <= 100 ? 'success' : metric === 'walltime_efficiency_pct' && value < 70 ? 'info' : 'warning';
export const efficiencyLabel = (value: number, metric = 'cpu_efficiency_pct') => {
    if (value > 100 && metric === 'memory_efficiency_pct') return 'Used more than requested';
    if (value > 100 && metric === 'walltime_efficiency_pct') return 'Ran longer than requested';
    const labels = metric === 'memory_efficiency_pct' ? ['Well sized', 'Some memory unused', 'Most memory unused']
        : metric === 'walltime_efficiency_pct' ? ['Close to requested', 'Finished early', 'Finished well under requested']
        : ['Well sized', 'Some cores sat idle', 'Most cores sat idle'];
    return labels[value >= 70 ? 0 : value >= 40 ? 1 : 2];
};

// totals come from Cost Explorer (amortized) where the cluster collects it; job and desktop rows
// stay on-demand list-price estimates.
/** shown where the server marked figures fallback_estimate: list-price estimates in place of the bill */
export const ESTIMATE_LABEL = 'Estimate: Cost Explorer data unavailable';
export const COMPUTE_NOTE = 'Totals are Cost Explorer amortized spend. Job and desktop rows are on-demand estimates.';
/** the note with what the listed jobs cover: "… on-demand estimates and cover $740 of $27,847." */
/** the gap between a person's billed total and their rows, when it shows in cents; null otherwise */
export function billedAdjustment(value: ReportingNumber | null | undefined) {
    const amount = numeric(value);
    return amount != null && Math.abs(amount) >= 0.005 ? amount : null;
}
export const ADJUSTMENT_LABEL = 'Adjustment to billed';
/** a signed amount: "+$12.40", "−$3.10" */
export const signedMoney = (value: number, currency = 'USD') => `${value < 0 ? '\u2212' : '+'}${money(Math.abs(value), currency)}`;
/**
 * The note over job rows. With an adjustment, the rows are a person's jobs at the cluster's rate and
 * "cover" is of what the rows add up to, not of the billed total they are adjusted to.
 */
export function computeNote(covered: ReportingNumber | null | undefined, total: ReportingNumber | null | undefined, currency = 'USD', adjustment?: ReportingNumber | null, who = 'you') {
    const part = numeric(covered), whole = numeric(total), gap = billedAdjustment(adjustment);
    if (part == null || whole == null || !(whole > 0)) return COMPUTE_NOTE;
    if (gap != null) {
        const rows = Math.max(0, whole - gap), measured = Math.max(0, Math.min(part, rows));
        return `Totals are Cost Explorer amortized spend. Job rows are on-demand estimates at one cluster-wide rate, so a job costs the same on every page. They add up to ${money(rows, currency)}${rows - measured >= 0.005 ? ` (${money(measured, currency)} of it with efficiency figures)` : ''}; ${ADJUSTMENT_LABEL} takes them to the ${money(whole, currency)} billed to ${who}.`;
    }
    // rows that cover the whole total add nothing by naming the same amount twice ("cover $11,617 of $11,617")
    if (whole - part < 0.005) return `Totals are Cost Explorer amortized spend. Job and desktop rows are on-demand estimates, scaled so they add up to the ${money(whole, currency)} billed.`;
    return `Totals are Cost Explorer amortized spend. Job and desktop rows are on-demand estimates and cover ${money(Math.min(part, whole), currency)} of ${money(whole, currency)}.`;
}
/**
 * The parts of a total in one line that adds up to it: the largest two, then what the rest come to
 * ("Jobs $27,847 · AI $278 + $446 other"). Zero parts are left out.
 */
export function partsLine(parts: {label: string; value: number}[], currency = 'USD', shown = 2) {
    const sorted = parts.filter(part => part.value > 0).sort((a, b) => b.value - a.value);
    const rest = sorted.slice(shown).reduce((sum, part) => sum + part.value, 0);
    return [sorted.slice(0, shown).map(part => `${part.label} ${money(part.value, currency)}`).join(' · '), rest > 0 ? `+ ${money(rest, currency)} other` : ''].filter(Boolean).join(' ');
}
export const STORAGE_EXCLUSIONS = 'Storage is the Cost Explorer storage bill, backups, Lustre scratch and data transfer included, split by quota share.';
export const COSTS_DESCRIPTION = `Costs and resource use. ${COMPUTE_NOTE}`;
