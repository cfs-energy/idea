import {expect, it} from 'vitest';
import Utils from './utils';

it('sends a custom range as the moment the local date inputs name', () => {
    const range = Utils.convertToDateRange({type: 'absolute', startDate: '2026-12-01T09:00:00', endDate: '2026-12-02T15:00:00'})!;
    expect(range.start).toMatch(/Z$/);
    expect(new Date(range.start!)).toEqual(new Date(2026, 11, 1, 9));
    expect(new Date(range.end!)).toEqual(new Date(2026, 11, 2, 15));
});
