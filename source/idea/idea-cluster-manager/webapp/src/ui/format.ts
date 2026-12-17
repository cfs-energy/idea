// Number formats shared by every page (DESIGN.md "Numbers"): money shows cents only under $100,
// sizes are binary (GiB, TiB) everywhere, and chart axes use one compact money format.

const finite = (value: unknown): number | null => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);

function currencyFormat(value: number, currency: string, options: Intl.NumberFormatOptions): string {
    try {
        return new Intl.NumberFormat('en-US', {style: 'currency', currency, ...options}).format(value);
    } catch {
        // an unknown currency code still shows the amount
        return `${value.toFixed(options.maximumFractionDigits ?? 2)} ${currency}`;
    }
}

/** $12.40, $1,524: cents mean something under $100 and are noise above it. Empty values read "—". */
export function formatMoney(value: unknown, currency = 'USD'): string {
    const amount = finite(value);
    if (amount == null) return '—';
    // nothing spent reads "$0": "$0.00" suggests a measured amount that rounded away
    const cents = Math.abs(amount) < 100 && amount !== 0;
    return currencyFormat(amount, currency, {minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0});
}

/** Axis ticks: $0, $500, $1K, $1.5K, never "$500.00" beside "$1K". Small ranges keep cents ($0.25). */
export function formatAxisMoney(value: number, currency = 'USD'): string {
    const amount = Math.abs(value);
    if (amount >= 1000) return currencyFormat(value, currency, {notation: 'compact', maximumFractionDigits: 1});
    return currencyFormat(value, currency, {minimumFractionDigits: 0, maximumFractionDigits: amount > 0 && amount < 10 && !Number.isInteger(value) ? 2 : 0});
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
/** 1.3 GiB, 25.6 TiB, 212 TiB: binary units, one decimal under 100, grouped digits. Empty values read "—". */
export function formatBytes(value: unknown): string {
    let size = finite(value);
    if (size == null) return '—';
    let unit = 0;
    while (Math.abs(size) >= 1024 && unit < BYTE_UNITS.length - 1) {
        size /= 1024;
        unit += 1;
    }
    const digits = unit === 0 || Math.abs(size) >= 100 ? 0 : 1;
    return `${new Intl.NumberFormat('en-US', {maximumFractionDigits: digits}).format(size)} ${BYTE_UNITS[unit]}`;
}

const UNIT_BYTES: Record<string, number> = {b: 1, kb: 2 ** 10, kib: 2 ** 10, mb: 2 ** 20, mib: 2 ** 20, gb: 2 ** 30, gib: 2 ** 30, tb: 2 ** 40, tib: 2 ** 40};
/** A size the API gives as a value and a unit ("40", "gb"): AWS memory and volume "GB" are GiB. */
export const formatSize = (value: unknown, unit = 'gib'): string => {
    const amount = finite(value);
    const scale = UNIT_BYTES[unit.toLowerCase()];
    return amount == null || scale == null ? (amount == null ? '—' : `${amount} ${unit}`) : formatBytes(amount * scale);
};

const UNIT_LABELS: Record<string, string> = {b: 'B', kb: 'KB', kib: 'KiB', mb: 'MB', mib: 'MiB', gb: 'GB', gib: 'GiB', tb: 'TB', tib: 'TiB', usd: 'USD'};
/** A unit as the API spells it ("gb") the way people read it ("GB"). */
export const unitLabel = (unit: string): string => UNIT_LABELS[unit.toLowerCase()] ?? unit;

/** Counts and hours: whole numbers from 100 up, one decimal below, grouped digits. */
export function formatCount(value: unknown): string {
    const amount = finite(value);
    if (amount == null) return '—';
    return new Intl.NumberFormat('en-US', {maximumFractionDigits: Math.abs(amount) >= 100 ? 0 : 1}).format(amount);
}

// figures with their units ("40 GiB", "$1.32/h", "7 h 56 min", "12:00:00", "93%"), dates and times as the portal
// prints them ("Dec 16, 2026, 11:44 AM", "2026-10-24 11:44"), and cloud ids ("i-05c0000aa", "ami-…", UUIDs)
const UNIT = String.raw`(?:[KMGTPE]i?B|B|%|h|hrs?|min|mins|s|ms|days?|weeks?|months?|vCPUs?|CPUs?|cores?|GPUs?|nodes?|jobs?|AM|PM|UTC|\/h|\/hr|\/mo)`;
const FIGURE = String.raw`(?:[-+≈~]?\s?[$€£]?\d[\d.,:/-]*(?:\s?${UNIT})?)`;
const MONTH = String.raw`(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?`;
const DATA_TEXT = new RegExp(String.raw`^(?:${FIGURE}(?:\s*(?:·|,|–|-|to)?\s*${FIGURE})*`
    + String.raw`|(?:[A-Z][a-z]{2},?\s)?${MONTH}\s\d{1,2}(?:,?\s\d{4})?(?:,?\s(?:at\s)?\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?)?(?:\s(?:UTC|GMT[+-]?\d*))?`
    + String.raw`|(?:i|ami|vol|snap|subnet|sg|vpc|eni|fs|fsvol|rtb|igw|nat|lt)-[0-9a-f]{6,}`
    + String.raw`|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|arn:[\w-]+:\S+)$`);

/** True for a value that is data, not words: a figure with its unit, a date or time, or a cloud id. Such values are
 *  set in the mono face with tabular figures (DESIGN.md), so a detail grid lines its numbers up like a table does. */
export const isDataText = (value: unknown): boolean =>
    typeof value === 'number' ? Number.isFinite(value) : typeof value === 'string' && value.trim() !== '' && DATA_TEXT.test(value.trim());
