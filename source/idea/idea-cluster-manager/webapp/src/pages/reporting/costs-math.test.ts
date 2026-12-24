import {compareNote, forecastMonth, previousRange} from './costs-math';

it('compares a month to date with the same days of the month before', () => {
    expect(previousRange('this_month', '2026-12-01', '2026-12-13')).toEqual({start: '2026-11-01', end: '2026-11-13', label: 'Nov 1–13'});
    // March 31 to date has no February 31: stop at the end of February
    expect(previousRange('this_month', '2026-03-01', '2026-03-31')).toMatchObject({start: '2026-02-01', end: '2026-02-28'});
    expect(previousRange('last_month', '2026-11-01', '2026-11-30')).toEqual({start: '2026-10-01', end: '2026-10-31', label: 'October'});
    expect(previousRange('this_month', '2026-01-01', '2026-01-05')).toMatchObject({start: '2025-12-01', end: '2025-12-05'});
});
it('compares any other window with the same number of days before it', () => {
    expect(previousRange('last_30_days', '2026-11-15', '2026-12-14')).toMatchObject({start: '2026-10-16', end: '2026-11-14'});
    expect(previousRange('custom', '2026-12-10', '2026-12-10')).toMatchObject({start: '2026-12-09', end: '2026-12-09'});
});
it('projects the month at the billed pace', () => {
    expect(forecastMonth(1300, '2026-12-01', '2026-12-13')).toEqual({total: 3100, billedDays: 13, monthDays: 31});
    expect(forecastMonth(100, '2026-12-01', '2026-11-30')).toBeNull();
    expect(forecastMonth(100, '2026-11-01', '2026-12-02')).toBeNull();
});
it('words the change and never divides by zero', () => {
    expect(compareNote(106.2, '100', 'Nov 1–13')).toBe('+6.2% vs Nov 1–13');
    expect(compareNote(90, 100, 'October')).toBe('−10.0% vs October');
    expect(compareNote(90, '0', 'October')).toBe('No total for October to compare with');
    expect(compareNote(90, null, 'October')).toBe('No total for October to compare with');
});
