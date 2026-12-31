import {clusterMinutes, clusterWeekday, hhmm, spanText} from './cluster-time';
import {readDesktopCosts} from './desktop-costs';
import {idleStopIn} from './components/virtual-desktop-session-card';

// 2026-03-02 is a Monday; 23:30 UTC is already Tuesday in Tokyo
const NOW = new Date('2026-03-02T23:30:00Z');

describe('cluster clock', () => {
    it('reads the weekday and minutes on the cluster clock, not the viewer clock', () => {
        expect(clusterWeekday('UTC', NOW)).toBe('monday');
        expect(clusterWeekday('Asia/Tokyo', NOW)).toBe('tuesday');
        expect(clusterMinutes('UTC', NOW)).toBe(23 * 60 + 30);
        expect(clusterMinutes('Not/AZone', NOW)).toBe(23 * 60 + 30);
    });

    it('parses and prints spans', () => {
        expect(hhmm('17:05')).toBe(17 * 60 + 5);
        expect(hhmm('nonsense')).toBeUndefined();
        expect(spanText(82)).toBe('1 h 22 min');
        expect(spanText(5)).toBe('5 min');
        expect(spanText(119.7)).toBe('1 h 59 min');
    });

    it('counts down to the end of today\'s hours, and not past it', () => {
        const at = new Date('2026-03-02T15:40:00Z');
        expect(idleStopIn({schedule_type: 'CUSTOM_SCHEDULE', start_up_time: '08:00', shut_down_time: '17:00'}, undefined, 'UTC', at)).toBe(80);
        expect(idleStopIn({schedule_type: 'WORKING_HOURS'}, {start_up_time: '09:00', shut_down_time: '16:00'}, 'UTC', at)).toBe(20);
        expect(idleStopIn({schedule_type: 'CUSTOM_SCHEDULE', start_up_time: '08:00', shut_down_time: '15:00'}, undefined, 'UTC', at)).toBeUndefined();
        expect(idleStopIn({schedule_type: 'START_ALL_DAY'}, undefined, 'UTC', at)).toBeUndefined();
    });
});

describe('desktop costs', () => {
    it('sums per desktop, marks a partial figure, and derives a rate only from priced usage', () => {
        const costs = readDesktopCosts({currency: 'USD', window: 'last_30_days', desktops: {sessions: [
            {idea_session_id: 'a', instance_type: 'g5.xlarge', cost: 10, hours: 10},
            {idea_session_id: 'a', instance_type: 'g5.xlarge', cost: 5, hours: 2},
            {idea_session_id: 'b', instance_type: 'm6i.large', price_unavailable: true},
        ]}} as any);
        expect(costs.bySession.get('a')).toEqual({cost: 15, hours: 12, partial: false});
        expect(costs.bySession.get('b')!.partial).toBe(true);
        expect(costs.rates.get('g5.xlarge')).toBeCloseTo(1.25);
        expect(costs.rates.has('m6i.large')).toBe(false);
    });
});
