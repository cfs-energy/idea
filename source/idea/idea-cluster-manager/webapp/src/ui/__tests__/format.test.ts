import {describe, expect, it} from 'vitest';
import {formatAxisMoney, formatBytes, formatCount, formatMoney, formatSize, isDataText} from '../format';

describe('shared number formats', () => {
    it('shows cents only under $100', () => {
        expect(formatMoney(12.4)).toBe('$12.40');
        expect(formatMoney(99.99)).toBe('$99.99');
        expect(formatMoney(100)).toBe('$100');
        expect(formatMoney(25200)).toBe('$25,200');
        expect(formatMoney(-1524.6)).toBe('-$1,525');
        expect(formatMoney(null)).toBe('—');
        expect(formatMoney(0)).toBe('$0');
        expect(formatMoney('12', 'EUR')).toBe('€12.00');
        expect(formatMoney(5, 'NOPE')).toBe('5.00 NOPE');
    });
    it('keeps one compact format on an axis', () => {
        expect([0, 500, 1000, 1500, 12000].map(value => formatAxisMoney(value))).toEqual(['$0', '$500', '$1K', '$1.5K', '$12K']);
        expect(formatAxisMoney(0.25)).toBe('$0.25');
    });
    it('uses binary units everywhere', () => {
        expect(formatBytes(26204 * 2 ** 30)).toBe('25.6 TiB');
        expect(formatBytes(212 * 2 ** 40)).toBe('212 TiB');
        expect(formatBytes(512)).toBe('512 B');
        expect(formatBytes(undefined)).toBe('—');
        expect(formatSize(40, 'gb')).toBe('40 GiB');
        expect(formatSize(8, 'GIB')).toBe('8 GiB');
        expect(formatSize(1000, 'gib')).toBe('1,000 GiB');
    });
    it('drops the decimal on large counts', () => {
        expect(formatCount(40437.9)).toBe('40,438');
        expect(formatCount(12.34)).toBe('12.3');
    });
});

describe('isDataText', () => {
    it.each(['40 GiB', '$1.32/h', '7 h 56 min', '12:00:00', '93%', '31211', 'Dec 16, 2026, 11:44 AM', '2026-10-24 11:44',
        'i-05c0000aa', 'ami-0123456789abcdef0', '1b4e28ba-2fa1-11d2-883f-0016d3cca427', '$9.93 · $1.32/h', '64 vCPUs', 'Dec 16'])('%s is data', value => {
        expect(isDataText(value)).toBe(true);
    });
    it.each(['Yes', 'Amazon Linux 2023', 'Running', 'demo@example.com', 'Default', 'g4dn.xlarge desktop', 'Not set', '', 'Decide later'])('%s is words', value => {
        expect(isDataText(value)).toBe(false);
    });
});
