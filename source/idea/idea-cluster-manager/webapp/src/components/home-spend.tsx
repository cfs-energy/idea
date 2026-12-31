// A person's spend this month, a glance for the home cockpit: the total, the forecast and the split.
// The charts, each day and the storage breakdown live on Costs, one link away. Amounts come from the
// personal costs cache (MyCosts.GetCosts); the billed-through day comes from MyCosts.GetInsights for
// this month. Budgets in IDEA belong to projects,
// so there is no personal budget to draw unless a caller passes one.
import {CSSProperties, useEffect, useState} from 'react';
import {Box, Button, Container, Header, Link, Spinner, StatusIndicator} from '../ui';
import {AppContext} from '../common';
import {GetMyCostsResult, MyCostsMonth} from '../client/data-model';
import {ReportingInsights} from '../client/reporting-model';
import {personalCostsCache} from '../client/personal-costs-cache';
import {FACETS, facetAmount} from './cost-charts';
import {collectingLabel} from './monthly-costs';
import {calendarDays, ESTIMATE_LABEL, FACET_COLORS, money, wholeMoney} from '../pages/reporting/reporting-format';
import {dayCount} from '../pages/reporting/costs-math';
import {basisMoney, dayRange, monthBurn, monthFacetEstimate, monthPace, paceText, shareText} from '../pages/costs/costs-data';
import '../pages/reporting/costs.css';

const MY_COSTS = '#/costs';
const toDate = (day: string) => new Date(`${day}T12:00:00Z`);
const shortDay = (day: string) => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', month: 'short', day: 'numeric'}).format(toDate(day));
const monthName = (day: string) => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', month: 'long'}).format(toDate(day));
const FACET_SHORT: Record<string, string> = {jobs: 'Jobs', desktops: 'Desktops', desktop_disks: 'Desktop disks', shared_storage: 'Storage', ai: 'AI'};


export interface MonthSpend {
    days: string[];
    /** per facet, per day; null where the day has no amount */
    daily: {key: string; label: string; color: string; values: (number | null)[]}[];
    total: number;
    billedThrough: string | null;
    pendingDays: string[];
    /** the estimated days after billedThrough that the month's total already includes */
    pending: {days: string[]; cost: number} | null;
    /** the month-end pace, the same figure My costs and All costs quote (costs-data monthPace) */
    pace: {total: number; through: string} | null;
    forecast: number | null;
    /** first day the forecast reaches the budget, when a budget is given and it does */
    crossing: string | null;
}

/**
 * The month so far from the daily amounts. Days after billedThrough (or, without it, after the last
 * day with an amount) are pending: not in the billed total. The forecast is the shared burn line's
 * month-end pace, so Home never quotes a second forecast.
 */
export function monthSpend(month: MyCostsMonth, billedThrough?: string | null, budget?: number): MonthSpend {
    const days = calendarDays(month.start_date, month.end_date);
    const daily = FACETS.map(({key}) => {
        const byDate = new Map((month[key]?.daily ?? []).map(day => [day.date, day.amount ?? null]));
        return {key, label: FACET_SHORT[key], color: FACET_COLORS[key], values: days.map(day => byDate.get(day) ?? null)};
    }).filter(facet => facet.values.some(value => value != null && value !== 0));
    const lastWithAmount = days.filter((_, i) => daily.some(facet => facet.values[i] != null)).at(-1) ?? null;
    const billed = billedThrough && billedThrough >= month.start_date ? (billedThrough > month.end_date ? month.end_date : billedThrough) : lastWithAmount;
    const billedDays = billed ? dayCount(month.start_date, billed) : 0;
    const perDay = days.map((_, i) => daily.reduce((sum, facet) => sum + (facet.values[i] ?? 0), 0));
    const total = perDay.slice(0, billedDays).reduce((sum, value) => sum + value, 0);
    const line = monthBurn(month, billed, {budget: budget ?? null});
    const pace = monthPace(line);
    return {days, daily, total, billedThrough: billed, pendingDays: billed ? days.filter(day => day > billed) : days, pending: line.pending, pace, forecast: pace?.total ?? null, crossing: line.crossing};
}

function useMonth() {
    const context = AppContext.get();
    const [costs, setCosts] = useState<GetMyCostsResult | null>(null);
    const [failed, setFailed] = useState(false);
    const [insights, setInsights] = useState<ReportingInsights>();
    useEffect(() => personalCostsCache().subscribe(result => {setCosts(result); setFailed(false);}, () => setFailed(true)), []);
    useEffect(() => {
        let current = true;
        // billed-through; the card still works without it
        context.client().myCosts().getInsights({period: 'this_month'}).then(result => {if (current) setInsights(result);}).catch(() => undefined);
        return () => {current = false;};
    }, [context]);
    // a manual ask: a failure puts the card back on its error, a success reaches the subscriber above
    const retry = () => {setFailed(false); personalCostsCache().read().catch(() => setFailed(true));};
    return {costs, failed, insights, retry};
}

const pendingNote = (spend: MonthSpend, currency: string) => {
    if (!spend.billedThrough) return 'Nothing billed yet this month.';
    // the figure above includes the estimated days: say how much of it
    const pending = spend.pending;
    if (pending && pending.cost > 0 && pending.days.length) {
        const range = dayRange(pending.days[0], pending.days.at(-1)!).replace(/ /g, '\u00a0');
        return `Includes ≈ ${money(pending.cost, currency)} estimated for ${range} (AWS has billed through ${shortDay(spend.billedThrough)}).`;
    }
    const days = spend.pendingDays;
    const tail = days.length === 0 ? '' : days.length === 1 ? ` ${shortDay(days[0])} is pending.` : ` ${shortDay(days[0])}–${toDate(days.at(-1)!).getUTCDate()} are pending.`;
    return `Billed by AWS through ${shortDay(spend.billedThrough)}.${tail}`;
};

export function HomeSpend({budget, budgetLabel = 'budget'}: {budget?: number; budgetLabel?: string}) {
    const {costs, failed, insights, retry} = useMonth();
    const month = costs?.current;
    const currency = costs?.currency ?? 'USD';
    const title = month ? `Your ${monthName(month.start_date)} spend` : 'Your spend this month';
    const header = <Header variant="h2" actions={<Link href={MY_COSTS}>My costs</Link>}>{title}</Header>;
    if (!costs && !failed) return <Container header={header}><Spinner ariaLabel="Loading your costs"/></Container>;
    if (!month) return <Container header={header}>
        {failed ? <div className="idea-home__failed">
            <p className="idea-home__quiet">Couldn't load your costs. They'll show here when the portal can read them.</p>
            <Button onClick={retry}>Retry</Button>
        </div> : <Box color="text-body-secondary">{collectingLabel(costs)}</Box>}
    </Container>;
    const spend = monthSpend(month, insights?.billed_through, budget);
    const facetTotals = FACETS.map(({key}) => ({key, label: FACET_SHORT[key], color: FACET_COLORS[key], value: Number(facetAmount(month[key])) || 0})).filter(facet => facet.value > 0);
    const facetSum = facetTotals.reduce((sum, facet) => sum + facet.value, 0);
    return <Container header={header}>
        <div className="costs-home">
            <div className="costs-home__lead">
                <div className="costs-home__total">{basisMoney(month.total ?? spend.total, currency, !!month.fallback_estimate)}</div>
                {month.fallback_estimate || insights?.fallback_estimate ? <StatusIndicator type="info">{ESTIMATE_LABEL}</StatusIndicator> : <div className="costs-caption">{pendingNote(spend, currency)}</div>}
                {spend.pace != null && <div className="costs-home__row"><span>{paceText(spend.pace, currency)}</span>{budget != null && <span>{budgetLabel} {wholeMoney(budget, currency)}</span>}</div>}
                {spend.crossing && <div className="costs-text--plasma mono">On pace to pass {budgetLabel} around {shortDay(spend.crossing)}</div>}
            </div>
            {facetSum > 0 && <div className="costs-home__parts">
                <div className="costs-stack" role="img" aria-label={`Split: ${facetTotals.map(facet => `${facet.label} ${shareText(facet.value, facetSum)}`).join(', ')}`}>
                    {facetTotals.map(facet => <span key={facet.key} className="costs-stack__part" style={{flexGrow: facet.value, '--swatch': facet.color} as CSSProperties}/>)}
                </div>
                <div className="costs-legend">{facetTotals.map(facet => <div key={facet.key}>
                    <div className="costs-legend__key"><span className="costs-swatch" style={{'--swatch': facet.color} as CSSProperties}/>{facet.label} · {shareText(facet.value, facetSum)}</div>
                    {/* the same figure, basis and share words as the tile on My costs */}
                    <div className="costs-legend__amount">{basisMoney(facet.value, currency, monthFacetEstimate(facet.key, month))}</div>
                </div>)}</div>
            </div>}
        </div>
    </Container>;
}
