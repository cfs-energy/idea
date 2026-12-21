import {describe, expect, it} from 'vitest';
import {rateKey, readDesktopCosts} from './desktop-costs';

describe('readDesktopCosts', () => {
    it('keeps a size\'s windows rate apart from its linux rate', () => {
        const costs = readDesktopCosts({desktops: {sessions: [
            {idea_session_id: 'a', instance_type: 'm5.large', base_os: 'rocky9', cost: 0.2, hours: 2},
            {idea_session_id: 'b', instance_type: 'm5.large', base_os: 'windows2022', cost: 0.38, hours: 2},
        ]}});
        expect(costs.rates.get(rateKey('m5.large', 'rocky9'))).toBeCloseTo(0.1);
        expect(costs.rates.get(rateKey('m5.large', 'windows2022'))).toBeCloseTo(0.19);
    });
});
