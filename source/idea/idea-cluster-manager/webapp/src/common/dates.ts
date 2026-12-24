// Date helpers on Intl and Date (no moment). Cluster-timezone schedule maths stays with the desktop pages.

// The grammar cluster_settings_api.py accepts for maintenance.ends_at (the forms Moment's ISO_8601
// parser and Python's fromisoformat share): calendar or week dates, extended or basic, an optional
// time with an optional offset. tests/fixtures/maintenance-end-times.json holds both sides to it.
const OFFSET = '(Z|[+-](?:[01]\\d|2[0-3])(?::?[0-5]\\d)?)?';
const ISO_8601 = new RegExp(
    `^(?:(\\d{4})-(?:(\\d{2})-(\\d{2})|W(\\d{2})-([1-7]))(?:[T ](\\d{2})(?::(\\d{2})(?::(\\d{2})(?:[.,](\\d+))?)?)?${OFFSET})?` +
    `|(\\d{4})(?:(\\d{2})(\\d{2})|W(\\d{2})([1-7]))(?:[T ](\\d{2})(?:(\\d{2})(?:(\\d{2})(?:[.,](\\d+))?)?)?${OFFSET})?` +
    `|(\\d{4})-?W(\\d{2}))$`);

const DAY_MS = 86400000;
// ISO 8601: a year has 53 weeks when it starts on a Thursday, or on a Wednesday in a leap year
const weekday = (year: number) => (year + Math.floor(year / 4) - Math.floor(year / 100) + Math.floor(year / 400)) % 7;
const weeksIn = (year: number) => 52 + (weekday(year) === 4 || weekday(year - 1) === 3 ? 1 : 0);
// Date.UTC reads years 0-99 as 1900-1999, so the year is set on its own
const utc = (year: number, month: number, day: number) => new Date(0).setUTCFullYear(year, month - 1, day);

/**
 * Parses an ISO 8601 timestamp strictly; one without an offset is read as UTC. Null when it is not
 * ISO 8601, names a date or time that does not exist, or carries an offset outside -12:00..+14:00.
 */
export function parseIsoUtc(value: unknown): Date | null {
    if (typeof value !== 'string') return null;
    const m = ISO_8601.exec(value.trim());
    if (!m) return null;
    const num = (text?: string) => text == null ? undefined : Number(text);
    const at = m[1] != null ? 1 : m[11] != null ? 11 : 21;
    const year = Number(m[at]);
    const [month, day, week, weekDay] = at === 21 ? [undefined, undefined, Number(m[22]), 1] : [num(m[at + 1]), num(m[at + 2]), num(m[at + 3]), num(m[at + 4])];
    const [hour, minute, second] = at === 21 ? [0, 0, 0] : [num(m[at + 5]) ?? 0, num(m[at + 6]) ?? 0, num(m[at + 7]) ?? 0];
    const fraction = at === 21 ? undefined : m[at + 8];
    const offset = at === 21 ? undefined : m[at + 9];
    if (year < 1 || hour > 23 || minute > 59 || second > 59) return null;
    // Moment's float parser: a fraction that rounds up to a whole second is rejected
    const seconds = fraction ? Number(`0.${fraction}`) : 0;
    if (seconds >= 1) return null;

    let dayStart: number;
    if (week != null) {
        if (week < 1 || week > weeksIn(year)) return null;
        const jan4 = new Date(utc(year, 1, 4));
        dayStart = jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * DAY_MS + ((week - 1) * 7 + (weekDay! - 1)) * DAY_MS;
    } else {
        dayStart = utc(year, month!, day!);
        const check = new Date(dayStart);
        // 02-30 would roll into March
        if (month! < 1 || month! > 12 || check.getUTCMonth() !== month! - 1 || check.getUTCDate() !== day) return null;
    }

    let offsetMinutes = 0;
    if (offset && offset !== 'Z') {
        const digits = offset.slice(1).replace(':', '');
        offsetMinutes = (offset[0] === '-' ? -1 : 1) * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0));
        if (offsetMinutes < -720 || offsetMinutes > 840) return null;
    }
    const instant = new Date(dayStart + hour * 3600000 + minute * 60000 + second * 1000 + Math.trunc(seconds * 1000) - offsetMinutes * 60000);
    // the server stores years 1 to 9999
    return instant.getUTCFullYear() < 1 || instant.getUTCFullYear() > 9999 ? null : instant;
}

const dateTime = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});

/** "Sep 15, 2026, 6:00 PM" in the reader's locale and timezone. */
export const formatDateTime = (date: Date): string => dateTime.format(date);

/** Whole days from date2 to date1, by the local calendar clock (a daylight-saving change is not a short day). */
export function daysBetween(date1: Date, date2: Date): number {
    const zoneDelta = (date1.getTimezoneOffset() - date2.getTimezoneOffset()) * 60000;
    return Math.trunc((date1.getTime() - date2.getTime() - zoneDelta) / 86400000);
}
