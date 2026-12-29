// What a desktop costs, from MyCosts.GetSummary: the same per-session figures My costs shows (hours x
// the on-demand rate with the cluster's compute multiplier). An hourly rate is read back from recorded
// sessions of the same size (cost / hours); a size with none yet takes its list price, so a person sees
// the rate the launch panel quoted. An unknown cost is never shown as zero.
import {GetMyCostsSummaryResult, MyCostsDesktopSession, VirtualDesktopSession} from '../../client/data-model';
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
    // list prices by rateKey for sizes with no recorded rate; undefined where the price list has none
    listed?: Map<string, number | undefined>
    // the summary could not be read, so a missing cost says nothing about the desktop
    unread?: boolean
}

export interface DesktopSize {
    instance_type?: string
    base_os?: string
}

export const sizeOf = (session: VirtualDesktopSession): DesktopSize => ({instance_type: session.server?.instance_type, base_os: session.base_os});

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

/** What is known when the summary cannot be read: nothing recorded, so sizes take their list price. */
export const unreadCosts = (): DesktopCosts => ({currency: 'USD', bySession: new Map(), rates: new Map(), unread: true});

/** The best hourly rate known for a size: its recorded rate, else its list price. */
export function desktopRate(costs: DesktopCosts | undefined, {instance_type, base_os}: DesktopSize): number | undefined {
    const key = rateKey(instance_type, base_os);
    return costs?.rates.get(key) ?? costs?.listed?.get(key);
}

/** The same costs for each entry, with list prices filled in for the sizes that have no rate yet. Entries
 *  come back unchanged (the same objects) when there is nothing to ask or no answer. */
export async function withListRates(entries: [DesktopCosts, DesktopSize[]][]): Promise<DesktopCosts[]> {
    const wanted = new Map<string, DesktopSize>();
    const missing = entries.map(([costs, sizes]) => sizes
        .filter(size => size.instance_type && !costs.rates.has(rateKey(size.instance_type, size.base_os)) && !costs.listed?.has(rateKey(size.instance_type, size.base_os)))
        .map(size => {
            const key = rateKey(size.instance_type, size.base_os);
            wanted.set(key, size);
            return key;
        }));
    if (wanted.size === 0) return entries.map(([costs]) => costs);
    const listed = new Map<string, number | undefined>();
    await Promise.all([true, false].map(async windows => {
        const sizes = [...wanted.values()].filter(size => (size.base_os ?? '').startsWith('windows') === windows);
        if (sizes.length === 0) return;
        const answer = await AppContext.get().client().myCosts().listRates(sizes.map(size => size.instance_type!), sizes.find(size => size.base_os)?.base_os);
        answer.forEach((rate, type) => listed.set(rateKey(type, sizes[0].base_os), rate));
    }));
    return entries.map(([costs], index) => {
        const answered = missing[index].filter(key => listed.has(key));
        return answered.length === 0 ? costs : {...costs, listed: new Map([...(costs.listed ?? []), ...answered.map(key => [key, listed.get(key)] as const)])};
    });
}

export interface DesktopSpend extends DesktopCost {
    // worked out here from the rate and the desktop's age, because nothing is recorded yet
    estimate: boolean
}

const DAY_MS = 86400e3;

/** What a desktop has cost in the window. Usage is recorded some hours after it happens, so a running desktop
 *  created in the last day with nothing recorded is estimated: its age x its rate. Undefined when not known. */
// shortcut: age counts any time it was stopped that first day, use the session's running hours if the API gains them
export function desktopSpend(session: VirtualDesktopSession, costs: DesktopCosts, running: boolean, now = Date.now()): DesktopSpend | undefined {
    const own = costs.bySession.get(session.idea_session_id ?? '');
    if (own && own.hours > 0) return {...own, estimate: false};
    const rate = desktopRate(costs, sizeOf(session));
    const age = now - Date.parse(session.created_on ?? '');
    if (!running || rate === undefined || !(age >= 0 && age < DAY_MS)) return undefined;
    const hours = age / 3600e3;
    return {cost: rate * hours, hours, partial: false, estimate: true};
}

export {formatMoney} from '../../ui/format';

/** "last 30 days" from "last_30_days"; the window the per-desktop figure covers. */
// reads after an amount: "$12 this month", "$12 in the last 30 days"
export const windowLabel = (window?: string) => window === 'month' ? 'this month' : `in the ${(window || 'last_30_days').replace(/_/g, ' ')}`;

// shortcut: one cost summary per owner, as session detail reads it; an admin-wide per-desktop cost API would make this one call
/** Each owner's rates and per-desktop costs. An owner whose summary cannot be read still gets list prices. Sessions and the overview both price a desktop with this. */
export async function readRatesForOwners(desktops: (DesktopSize & {owner?: string})[]): Promise<Map<string, DesktopCosts>> {
    const sizes = new Map<string, DesktopSize[]>();
    for (const {owner, ...size} of desktops) {
        if (owner) sizes.set(owner, [...(sizes.get(owner) ?? []), size]);
    }
    const owners = [...sizes.keys()];
    const read = await Promise.all(owners.map(username => AppContext.get().client().myCosts().getUserSummary({username})
        .then(readDesktopCosts).catch(unreadCosts)));
    const priced = await withListRates(owners.map((owner, index) => [read[index], sizes.get(owner)!]));
    return new Map(owners.map((owner, index) => [owner, priced[index]]));
}
