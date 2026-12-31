import {daysBetween, formatDateTime, parseIsoUtc} from './dates';
import maintenanceEndTimes from '../../../tests/fixtures/maintenance-end-times.json';

describe('date helpers', () => {
    it('reads an ISO timestamp without an offset as UTC', () => {
        expect(parseIsoUtc('2026-09-15T18:00:00')?.toISOString()).toBe('2026-09-15T18:00:00.000Z');
        expect(parseIsoUtc('2026-09-15 18:00')?.toISOString()).toBe('2026-09-15T18:00:00.000Z');
        expect(parseIsoUtc('2026-09-15')?.toISOString()).toBe('2026-09-15T00:00:00.000Z');
    });

    it('honours an explicit offset', () => {
        expect(parseIsoUtc('2026-09-15T18:00:00Z')?.toISOString()).toBe('2026-09-15T18:00:00.000Z');
        expect(parseIsoUtc('2026-09-15T18:00:00-04:00')?.toISOString()).toBe('2026-09-15T22:00:00.000Z');
    });

    it.each(['next tuesday', '', '15/09/2026', '2026-13-45T99:00:00Z'])('rejects %j', value => {
        expect(parseIsoUtc(value)).toBeNull();
    });

    // the same fixture the settings API is tested against: both sides accept and reject the same strings
    it.each(maintenanceEndTimes.valid)('reads %j as the instant the server does', (value, utc) => {
        expect(parseIsoUtc(value)?.toISOString()).toBe(new Date(utc).toISOString());
    });

    it.each(maintenanceEndTimes.invalid.map(value => [value]))('rejects %j as the server does', value => {
        expect(parseIsoUtc(value)).toBeNull();
    });

    it('formats in the reader locale and timezone', () => {
        const date = new Date('2026-09-15T18:00:00Z');
        expect(formatDateTime(date)).toBe(new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'}).format(date));
    });

    it('counts whole days and truncates toward zero', () => {
        expect(daysBetween(new Date(2026, 8, 20, 12), new Date(2026, 8, 15, 12))).toBe(5);
        expect(daysBetween(new Date(2026, 8, 15, 12), new Date(2026, 8, 20, 13))).toBe(-5);
        expect(daysBetween(new Date(2026, 8, 20, 11), new Date(2026, 8, 15, 12))).toBe(4);
        // across the US spring-forward change the local clock still says five days
        expect(daysBetween(new Date(2026, 2, 10, 12), new Date(2026, 2, 5, 12))).toBe(5);
    });
});
