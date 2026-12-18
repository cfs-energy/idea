import React from 'react';
import {Badge, Box, Button, Container, Header, Popover, SpaceBetween} from "../ui"
import {GetMyCostsResult, MyCostsAmount} from '../client/data-model';
import {FACETS, facetAmount, money} from './cost-charts';
import '../pages/reporting/costs.css';
import {updated} from '../pages/reporting/reporting-format';

export const collectingLabel = (costs: GetMyCostsResult | null) => {
    if (costs == null) return 'Not available';
    if (costs.collecting_delayed) return 'Taking longer than usual';
    const minutes = costs.expected_ready_at ? Math.max(1, Math.ceil((Date.parse(costs.expected_ready_at) - Date.now()) / 60000)) : 20;
    return `Collecting · about ${minutes} min`;
};
// pending: a gap is recent enough to be computed again. The collector recomputes today and the 3 days before it
// (SETTLE_DAYS) on every run and stores older days as they are. ponytail: a day whose source failed is not stored
// and is retried on every run, so it can still fill in after 3 days and reads as final here. The day points do not
// say which days are stored; send a per-day settled flag from the collector if outages that long ever matter.
export interface CostGaps {missing: number; partly: number; pending: boolean}
const SETTLE_DAYS = 3;
// The one rule for what the portal calls not counted. A day is not counted only when it has no amount; today is
// still being counted, so it isn't one, and neither is a day the cost does not apply to. A partial day has an
// amount that is a floor: a price was missing, or the observations missed part of the day.
export function costGaps(line: MyCostsAmount | undefined, today: string): CostGaps {
    const days = line?.daily ?? [];
    if (!days.length) return {missing: facetAmount(line) == null ? 0 : line?.coverage?.missing_days ?? (line?.status === 'partial' ? 1 : 0), partly: 0, pending: true};
    const settled = new Date(Date.parse(`${today}T00:00:00Z`) - SETTLE_DAYS * 86400000).toISOString().slice(0, 10);
    const missing = days.filter(day => day.date < today && day.amount == null && day.status !== 'not_applicable');
    const partly = days.filter(day => day.amount != null && day.status === 'partial');
    return {missing: missing.length, partly: partly.length, pending: [...missing, ...partly].some(day => day.date >= settled)};
}
const days = (count: number) => count === 1 ? 'A day is' : `${count} days are`;
export const costCaveat = ({missing, partly, pending}: CostGaps) => missing ? `${pending ? 'So far. ' : ''}${days(missing)} not counted${pending ? ' yet' : ''}.`
    : partly ? `${pending ? 'So far. ' : ''}${days(partly)} only partly counted.` : null;
export const localToday = (timezone?: string) => new Intl.DateTimeFormat('en-CA', {timeZone: timezone ?? 'UTC'}).format(new Date());
export function costBadge(line: MyCostsAmount | undefined, collecting: boolean, today = '9999-12-31') {
    if (collecting) return 'Collecting';
    if (facetAmount(line) == null) return 'No data';
    if (costCaveat(costGaps(line, today))) return 'Partial';
    if (line?.status === 'estimated_share') return 'Shared cost';
    return null;
}
export const CostsBillboard: React.FC<{costs: GetMyCostsResult | null}> = ({costs}) => {
    const currency = costs?.currency || 'USD';
    const collecting = !costs?.current;
    const today = localToday(costs?.timezone);
    const details = (line?: MyCostsAmount) => facetAmount(line) == null ? 'No data yet.' : costCaveat(costGaps(line, today)) ?? 'Uses the available daily costs.';
    return <Container header={<Header variant="h2">Your costs</Header>}>
        <SpaceBetween size="s">
            <div className="costs-billboard__headline">
                {(['previous', 'current'] as const).map((period, index) => <div key={period}>
                    <div className="costs-kpi__label">{index === 0 ? 'Last month' : 'This month'}</div>
                    <div className="costs-kpi__value mono">{collecting ? collectingLabel(costs) : money(costs?.[period]?.total, currency)}</div>
                </div>)}
                {costs?.refreshed_at && costs.timezone && <span className="costs-caption">{updated(costs.refreshed_at, costs.timezone)}</span>}
            </div>
            <div className="costs-billboard__tiles">
                {FACETS.filter(({key}) => facetAmount(costs?.current?.[key]) != null || facetAmount(costs?.previous?.[key]) != null).map(({key, label, target}) => {
                    const line = costs?.current?.[key];
                    const previous = costs?.previous?.[key];
                    const badge = costBadge(line, collecting, today) || costBadge(previous, collecting, today);
                    return <SpaceBetween key={key} size="xxs">
                        <Button variant="inline-link"
                            onClick={() => {
                                const element = document.getElementById(target);
                                element?.scrollIntoView?.({behavior: 'smooth', block: 'start'});
                                element?.focus({preventScroll: true});
                            }}>{label}</Button>
                        <div className="costs-legend__amount">{money(facetAmount(line), currency)}</div>
                        <Box variant="small" color="text-body-secondary">Last month {money(facetAmount(previous), currency)}</Box>
                        {badge && <Popover header={`${label} details`} triggerType="custom"
                            content={<SpaceBetween size="s"><Box>This month: {details(line)}</Box><Box>Last month: {details(previous)}</Box></SpaceBetween>}>
                            <Button variant="inline-link" ariaLabel={`${label}: ${badge}`}><Badge>{badge}</Badge></Button>
                        </Popover>}
                    </SpaceBetween>;
                })}
            </div>
        </SpaceBetween>
    </Container>;
};
