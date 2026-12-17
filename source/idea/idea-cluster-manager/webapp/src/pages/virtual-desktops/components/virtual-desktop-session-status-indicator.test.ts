import { desktopStateLabel, STATE_GROUPS, waitedFor } from './virtual-desktop-session-status-indicator'

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60000).toISOString()

describe('desktop state words', () => {
    it('uses one word per state', () => {
        expect(desktopStateLabel('PROVISIONING')).toBe('Setting up');
        expect(desktopStateLabel('RESUMING')).toBe('Starting');
        expect(desktopStateLabel('STOPPING')).toBe('Stopping');
        expect(desktopStateLabel('DELETED')).toBe('Terminating');
        expect(desktopStateLabel('ERROR')).toBe('Failed');
    });

    it('counts states under the same words the rows show, each state once', () => {
        for (const group of STATE_GROUPS) {
            for (const state of group.states) expect(desktopStateLabel(state)).toBe(group.label);
        }
        const states = STATE_GROUPS.flatMap(group => group.states);
        expect(new Set(states).size).toBe(states.length);
        expect(STATE_GROUPS.map(group => group.label)).toEqual(['Ready', 'Setting up', 'Starting', 'Stopping', 'Stopped', 'Terminating', 'Failed']);
    });
});

describe('virtual desktop waiting time', () => {
    it('tells the user how long a desktop has been waiting', () => {
        expect(waitedFor({ state: 'PROVISIONING', hibernation_enabled: false, updated_on: minutesAgo(14) })).toBe(' · 14 min')
        expect(waitedFor({ state: 'INITIALIZING', hibernation_enabled: false, updated_on: minutesAgo(3) })).toBe(' · 3 min')
        expect(waitedFor({ state: 'RESUMING', hibernation_enabled: false, updated_on: minutesAgo(90) })).toBe(' · 1 h 30 min')
    })

    it('stays quiet for settled states and for the first minute', () => {
        expect(waitedFor({ state: 'READY', hibernation_enabled: false, updated_on: minutesAgo(14) })).toBe('')
        expect(waitedFor({ state: 'ERROR', hibernation_enabled: false, updated_on: minutesAgo(14) })).toBe('')
        expect(waitedFor({ state: 'PROVISIONING', hibernation_enabled: false, updated_on: minutesAgo(0) })).toBe('')
    })

    it('shows nothing rather than a broken number when the timestamp is missing or unusable', () => {
        expect(waitedFor({ state: 'PROVISIONING', hibernation_enabled: false })).toBe('')
        expect(waitedFor({ state: 'PROVISIONING', hibernation_enabled: false, updated_on: 'not a date' })).toBe('')
        expect(waitedFor({ state: 'PROVISIONING', hibernation_enabled: false, updated_on: '' })).toBe('')
    })
})
