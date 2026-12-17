// Desktop schedules run on the cluster's clock, not the viewer's. Intl reads any IANA zone, so this
// Intl.DateTimeFormat covers the four things the desktop pages need from it.
import {VirtualDesktopWeekSchedule} from '../../client/data-model';

const WEEKDAYS: (keyof VirtualDesktopWeekSchedule)[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// an unknown zone name throws in Intl; the cluster setting is free text, so fall back to UTC
function format(timezone: string | undefined, options: Intl.DateTimeFormatOptions, now: Date): Intl.DateTimeFormatPart[] {
    try {
        return new Intl.DateTimeFormat('en-US', {...options, timeZone: timezone || 'UTC'}).formatToParts(now);
    } catch {
        return new Intl.DateTimeFormat('en-US', {...options, timeZone: 'UTC'}).formatToParts(now);
    }
}

const part = (parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? '';

/** Today's schedule key ('monday'...) on the cluster's clock. */
export function clusterWeekday(timezone: string | undefined, now: Date = new Date()): keyof VirtualDesktopWeekSchedule {
    const day = part(format(timezone, {weekday: 'long'}, now), 'weekday').toLowerCase();
    return (WEEKDAYS as string[]).includes(day) ? day as keyof VirtualDesktopWeekSchedule : WEEKDAYS[now.getUTCDay()];
}

/** The zone's short name, e.g. EST; Intl gives GMT+1 where no abbreviation is in common use. */
export function clusterZoneAbbr(timezone: string | undefined, now: Date = new Date()): string {
    return timezone ? part(format(timezone, {timeZoneName: 'short'}, now), 'timeZoneName') : '';
}

/** Minutes since midnight on the cluster's clock. */
export function clusterMinutes(timezone: string | undefined, now: Date = new Date()): number {
    const parts = format(timezone, {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}, now);
    return Number(part(parts, 'hour')) * 60 + Number(part(parts, 'minute'));
}

/** "December 15, 2026 at 3:04 PM" on the cluster's clock. */
export function clusterClock(timezone: string | undefined, now: Date = new Date()): string {
    return format(timezone, {dateStyle: 'long', timeStyle: 'short'}, now).map(p => p.value).join('');
}

/** 'HH:MM' as minutes since midnight, or undefined. */
export function hhmm(value?: string): number | undefined {
    const match = /^(\d{1,2}):(\d{2})$/.exec(value ?? '');
    return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

/** "1 h 22 min", "45 min": a span of minutes, in the same words as the time a desktop has been setting up. */
export function spanText(minutes: number): string {
    const whole = Math.floor(minutes);
    const h = Math.floor(whole / 60);
    return h > 0 ? `${h} h ${whole % 60} min` : `${whole} min`;
}

/** "2026-10-23 20:29": one date format for desktop tables and detail pages, local time; "—" when empty or unreadable. */
export function clusterDateTime(value?: string | number | null): string {
    if (value === undefined || value === null || value === '') return '—'
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return String(value)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
