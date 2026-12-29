import {beforeEach, describe, expect, it, vi} from 'vitest';
import {desktopRate, desktopSpend, rateKey, readDesktopCosts, readRatesForOwners, unreadCosts, withListRates} from './desktop-costs';
import {AppContext} from '../../common';
import {initTestAppContext} from '../../test-support';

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

describe('list prices', () => {
    const recorded = {currency: 'USD', window: 'last_30_days', desktops: {sessions: [
        {idea_session_id: 'a', instance_type: 'm5.large', base_os: 'rocky9', cost: 0.2, hours: 2},
    ]}};
    let ask: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.restoreAllMocks();
        initTestAppContext();
        ask = vi.spyOn(AppContext.get().client().myCosts(), 'getInstanceTypeRates')
            .mockImplementation(async ({base_os}) => {
                const rates: Record<string, number> = base_os?.startsWith('windows') ? {'g7e.2xlarge': 5} : {'g7e.2xlarge': 3.4, 'm5.large': 9};
                return {rates};
            });
    });

    it('fill only the sizes nothing is recorded for, per operating system, and ask once', async () => {
        const sizes = [{instance_type: 'm5.large', base_os: 'rocky9'}, {instance_type: 'g7e.2xlarge', base_os: 'rhel10'},
            {instance_type: 'g7e.2xlarge', base_os: 'windows2022'}, {instance_type: 'x9.odd', base_os: 'rhel10'}, {}];
        const [costs] = await withListRates([[readDesktopCosts(recorded), sizes]]);
        expect(sizes.map(size => desktopRate(costs, size))).toEqual([0.1, 3.4, 5, undefined, undefined]);
        expect(ask.mock.calls.map(([request]: any) => request.instance_types)).toEqual([['g7e.2xlarge'], ['g7e.2xlarge', 'x9.odd']]);
        // a size with no price is not asked for again
        const [again] = await withListRates([[costs, sizes]]);
        expect(again).toBe(costs);
        expect(ask).toHaveBeenCalledTimes(2);
    });

    it('are asked for again after a failed request', async () => {
        ask.mockRejectedValueOnce(new Error('down'));
        const size = {instance_type: 'g7e.2xlarge', base_os: 'rhel10'};
        const first = unreadCosts();
        const [failed] = await withListRates([[first, [size]]]);
        expect(failed).toBe(first);
        const [costs] = await withListRates([[failed, [size]]]);
        expect(desktopRate(costs, size)).toBe(3.4);
    });

    it('price an owner whose summary cannot be read', async () => {
        vi.spyOn(AppContext.get().client().myCosts(), 'getUserSummary').mockImplementation(async ({username}: any) => {
            if (username === 'bo') throw new Error('denied');
            return recorded as any;
        });
        const owners = await readRatesForOwners([{owner: 'ann', instance_type: 'm5.large', base_os: 'rocky9'}, {owner: 'bo', instance_type: 'g7e.2xlarge', base_os: 'rhel10'}, {instance_type: 'm5.large'}]);
        expect([...owners.keys()]).toEqual(['ann', 'bo']);
        expect(owners.get('bo')).toMatchObject({unread: true});
        expect(desktopRate(owners.get('bo'), {instance_type: 'g7e.2xlarge', base_os: 'rhel10'})).toBe(3.4);
    });

    it('estimate a new desktop\'s cost until its usage is recorded', () => {
        const costs = readDesktopCosts(recorded);
        const now = Date.parse('2026-12-29T12:00:00Z');
        const session = (idea_session_id: string, created_on: string) => ({idea_session_id, created_on, base_os: 'rocky9', server: {instance_type: 'm5.large'}}) as any;
        expect(desktopSpend(session('new', '2026-12-29T10:00:00Z'), costs, true, now)).toEqual({cost: 0.2, hours: 2, partial: false, estimate: true});
        expect(desktopSpend(session('a', '2026-12-29T02:00:00Z'), costs, true, now)).toMatchObject({cost: 0.2, estimate: false});
        // stopped, or older than usage takes to be recorded: not known
        expect(desktopSpend(session('new', '2026-12-29T10:00:00Z'), costs, false, now)).toBeUndefined();
        expect(desktopSpend(session('new', '2026-12-20T10:00:00Z'), costs, true, now)).toBeUndefined();
    });
});
