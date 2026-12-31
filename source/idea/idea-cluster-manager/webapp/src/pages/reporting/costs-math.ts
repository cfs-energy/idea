// Period arithmetic for the cost views. Calendar dates are cluster-local YYYY-MM-DD strings; all
// arithmetic is in UTC days so a date never shifts.
import {ReportingNumber, ReportingPeriod} from '../../client/reporting-model';

const DAY = 86400000;
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
const short = (day: string) => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', month: 'short', day: 'numeric'}).format(new Date(`${day}T12:00:00Z`));
export const daysInMonth = (day: string) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).getUTCDate();
export const dayCount = (start: string, end: string) => Math.round((Date.parse(end) - Date.parse(start)) / DAY) + 1;

/**
 * The stretch to compare with, the one definition every costs view uses. A month to date compares with
 * the same days of the month before (Dec 1-13 with Nov 1-13); a whole month with the month before; any
 * other window with the same number of days just before it. It counts the period's own days, never the
 * browser's clock: a viewer a day behind the period's end must not compare 17 days with 16.
 */
export function previousRange(period: ReportingPeriod, start: string, end: string): {start: string; end: string; label: string} {
    const last = end;
    if (period === 'this_month' || period === 'last_month') {
        const from = Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 2, 1);
        const monthEnd = Date.parse(start) - DAY;
        const to = period === 'last_month' ? monthEnd : Math.min(from + (dayCount(start, last) - 1) * DAY, monthEnd);
        return {start: iso(from), end: iso(to), label: period === 'last_month'
            ? new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', month: 'long'}).format(new Date(from))
            : `${short(iso(from))}–${new Date(to).getUTCDate()}`};
    }
    const length = dayCount(start, last);
    const from = iso(Date.parse(start) - length * DAY), to = iso(Date.parse(start) - DAY);
    return {start: from, end: to, label: `${short(from)} – ${short(to)}`};
}

/** The month at the billed pace so far. Null until a day is billed, and once the whole month is. */
export function forecastMonth(billed: number, monthStart: string, billedThrough: string) {
    const monthDays = daysInMonth(monthStart);
    const billedDays = Math.min(monthDays, dayCount(monthStart, billedThrough));
    if (!Number.isFinite(billed) || billedDays < 1 || billedDays >= monthDays) return null;
    return {total: billed / billedDays * monthDays, billedDays, monthDays};
}

/** "+6.2% vs Nov 1–13"; a dash when the earlier total is missing or zero. */
export function compareNote(current: number, previous: ReportingNumber | null | undefined, label: string) {
    const before = Number(previous);
    if (previous == null || previous === '' || !Number.isFinite(before) || before === 0 || !Number.isFinite(current)) return `No total for ${label} to compare with`;
    const change = (current - before) / Math.abs(before) * 100;
    return `${change >= 0 ? '+' : '−'}${Math.abs(change).toFixed(1)}% vs ${label}`;
}
