// What a desktop costs, from MyCosts.GetSummary: the same per-session figures My costs shows (hours x
// the on-demand rate with the cluster's compute multiplier). There is no price-list API for the
// browser, so an hourly rate is read back from recorded sessions of the same size: cost / hours.
// A size nobody has run yet has no rate, and an unknown cost is never shown as zero.
import {GetMyCostsSummaryResult, MyCostsDesktopSession} from '../../client/data-model';
import {AppContext} from '../../common';

export interface DesktopCost {
    cost: number
    hours: number
    // a record in the window had no price or no usage, so cost is a floor
    partial: boolean
}

export interface DesktopCosts {
    currency: string
    // the summary's trailing window, e.g. "last_30_days"
    window?: string
    bySession: Map<string, DesktopCost>
    // derived $/h by rateKey(instance type, base os); approximate because both inputs are rounded server side
    rates: Map<string, number>
}

/** Windows hours bill at the license-included rate, so a size's recorded rate is kept per OS family. */
export const rateKey = (instanceType?: string, baseOs?: string) => `${(baseOs ?? '').startsWith('windows') ? 'windows:' : ''}${instanceType ?? ''}`;

const usable = (s: MyCostsDesktopSession) => !s.price_unavailable && !s.usage_unknown && Number.isFinite(s.cost) && Number.isFinite(s.hours);

export function readDesktopCosts(summary: GetMyCostsSummaryResult | undefined): DesktopCosts {
    const bySession = new Map<string, DesktopCost>();
    const rateParts = new Map<string, {cost: number, hours: number}>();
    for (const record of summary?.desktops?.sessions ?? []) {
        if (record.idea_session_id) {
            const entry = bySession.get(record.idea_session_id) ?? {cost: 0, hours: 0, partial: false};
            if (usable(record)) {
                entry.cost += record.cost!;
                entry.hours += record.hours!;
            } else {
                entry.partial = true;
            }
            bySession.set(record.idea_session_id, entry);
        }
        if (record.instance_type && usable(record) && record.hours! > 0 && record.cost! > 0) {
            const key = rateKey(record.instance_type, record.base_os);
            const parts = rateParts.get(key) ?? {cost: 0, hours: 0};
            parts.cost += record.cost!;
            parts.hours += record.hours!;
            rateParts.set(key, parts);
        }
    }
    const rates = new Map<string, number>();
    rateParts.forEach((parts, type) => rates.set(type, parts.cost / parts.hours));
    return {currency: summary?.currency || 'USD', window: summary?.window, bySession, rates};
}

export {formatMoney} from '../../ui/format';

/** "last 30 days" from "last_30_days"; the window the per-desktop figure covers. */
// reads after an amount: "$12 this month", "$12 in the last 30 days"
export const windowLabel = (window?: string) => window === 'month' ? 'this month' : `in the ${(window || 'last_30_days').replace(/_/g, ' ')}`;

// shortcut: one cost summary per owner, as session detail reads it; an admin-wide per-desktop cost API would make this one call
/** Each owner's recorded rates and per-desktop costs; an owner whose summary cannot be read is left out. Sessions and the overview both price a desktop with this. */
export async function readRatesForOwners(owners: Iterable<string>): Promise<Map<string, DesktopCosts>> {
    const read = await Promise.all([...new Set(owners)].map(username => AppContext.get().client().myCosts().getUserSummary({username})
        .then(summary => [username, readDesktopCosts(summary)] as const).catch(() => undefined)));
    return new Map(read.filter((entry): entry is readonly [string, DesktopCosts] => !!entry));
}
