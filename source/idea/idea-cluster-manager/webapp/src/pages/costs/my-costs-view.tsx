// My costs: what you have spent, where it is heading, and what you can stop paying for.
// Calendar months read the personal costs cache (MyCosts.GetCosts), the same source as the header
// pill, so the hero, the tiles and the pill agree. Other periods read MyCosts.GetInsights.
import {useEffect, useRef, useState} from 'react';
import {Alert, Button, ExpandableSection, Link, StatusIndicator, useMedia} from '../../ui';
import {AppContext} from '../../common';
import {GetMyCostsResult, GetMyCostsSummaryResult, MyCostsMonth} from '../../client/data-model';
import {ReportingInsights, ReportingSummaryRequest} from '../../client/reporting-model';
import {personalCostsCache} from '../../client/personal-costs-cache';
import {collectingLabel, costCaveat, costGaps, localToday} from '../../components/monthly-costs';
import {facetAmount} from '../../components/cost-charts';
import {DailySpend} from '../reporting/insights-components';
import {ReportLoading} from '../reporting/insights-table';
import {datesPicked, validateReportingPeriod} from '../reporting/reporting-period-picker';
import {previousRange} from '../reporting/costs-math';
import {useFlow} from './costs-flow';
import {billedAdjustment, calendarDays, COMPUTE_NOTE, date, money, numeric, STORAGE_EXCLUSIONS, storageCategory, updated} from '../reporting/reporting-format';
import StorageUsage from '../home/storage-usage';
import {CostsCrumb, CostsToolbar, ViewNav} from './costs-chrome';
import {SpendHero} from './costs-hero';
import {BreakdownPanel, BudgetBurn, MixPart, SpendMix, WastePanel} from './costs-panels';
import {basisMoney, burnLine, dayRecord, delta, monthBilledThrough, monthDaily, monthFacetEstimate, wholeMonth, FACET_ORDER, FacetAmounts, facetTotal, insightDaily, insightFacets, monthLabel, monthPace, paceText, pendingText, personalWaste, shortDay} from './costs-data';
import {CostsView, useCostsQuery} from './costs-query';
import {AiView, DesktopsView, JobsView, ReportGaps, StorageView} from './costs-views';

const REPORT_ERRORS: Record<string, string> = {
    REPORT_TIMEOUT: 'The report took too long to load. Choose a shorter period and try again.',
    REPORT_TOO_LARGE: 'The report is too large to load. Choose a shorter period and try again.'
};
export const reportError = (failure: {errorCode?: string}) => REPORT_ERRORS[failure?.errorCode ?? ''] ?? "Couldn't load spend details. The totals below come from the cost summary.";
const MONTH_KEYS = ['jobs', 'desktops', 'desktop_disks', 'shared_storage', 'ai'] as const;

/**
 * a calendar month's facets from the costs cache, optionally only its first `days` calendar days:
 * by date, never by position, because a month's daily list can start after its first day
 */
export function monthFacets(month: MyCostsMonth | undefined, days?: number): FacetAmounts {
    const result: FacetAmounts = {};
    const last = month && days != null ? (days > 0 ? calendarDays(month.start_date, month.end_date)[days - 1] ?? month.end_date : '') : null;
    MONTH_KEYS.forEach(key => {
        const line = month?.[key];
        if (days == null) {result[key] = facetAmount(line) ?? null; return;}
        const daily = (line?.daily ?? []).filter(day => day.date >= month!.start_date && day.date <= last!);
        result[key] = daily.some(day => day.amount != null) ? daily.reduce((sum, day) => sum + (day.amount ?? 0), 0) : null;
    });
    return result;
}

export function MyCostsView() {
    const context = AppContext.get();
    const client = context.client().myCosts();
    const q = useCostsQuery();
    const {period, periodKey, view} = q;
    const flow = useFlow<HTMLDivElement>(useMedia('(min-width: 1024px)'));
    const [costs, setCosts] = useState<GetMyCostsResult | null>(null);
    const [snapshot, setSnapshot] = useState<{key: string; data: ReportingInsights}>();
    const [before, setBefore] = useState<{key: string; data?: ReportingInsights}>();
    const [summary, setSummary] = useState<{key: string; data?: GetMyCostsSummaryResult; error?: string}>();
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState('');
    const [costError, setCostError] = useState('');
    const [refreshing, setRefreshing] = useState(false);
    const [refreshState, setRefreshState] = useState<'idle' | 'running' | 'slow' | 'done'>('idle');
    const [reload, setReload] = useState(0);
    // the next report read skips the short server cache: someone just asked for new numbers
    const fresh = useRef(false);
    const [storageOpen, setStorageOpen] = useState(false);
    const mounted = useRef(true);
    useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
    useEffect(() => personalCostsCache().subscribe(result => {setCosts(result); setCostError('');},
        () => setCostError('Could not load monthly costs. Use Refresh to try again.')), [client]);
    const timezone = costs?.timezone ?? context.getClusterSettingsService().getClusterTimeZone();
    const validation = validateReportingPeriod(period, timezone);
    const insights = snapshot?.key === periodKey && !validation ? snapshot.data : undefined;
    useEffect(() => {
        if (validation) {setBusy(false); return;}
        let current = true;
        setBusy(true); setError('');
        const request = {...JSON.parse(periodKey), ...(fresh.current ? {refresh: true} : {})};
        fresh.current = false;
        client.getInsights(request).then(data => {if (current) setSnapshot({key: periodKey, data});})
            .catch(failure => {if (current) setError(reportError(failure));})
            .finally(() => {if (current) setBusy(false);});
        return () => {current = false;};
    }, [client, periodKey, reload, validation]);
    // the period before, for deltas; this month compares with last month's same days from the cache instead
    const beforeKey = insights && period.period !== 'this_month' ? JSON.stringify([periodKey, insights.period.start, insights.period.end, reload]) : '';
    useEffect(() => {
        if (!beforeKey || !insights) return;
        const range = previousRange(period.period, insights.period.start, insights.period.end);
        let current = true;
        client.getInsights({period: 'custom', start_date: range.start, end_date: range.end}).then(data => {if (current) setBefore({key: beforeKey, data});})
            .catch(() => {if (current) setBefore({key: beforeKey});});
        return () => {current = false;};
    }, [client, beforeKey]);
    const prior = before?.key === beforeKey ? before.data : undefined;
    // AI, desktop sessions and recent jobs come from the summary: read it when a view shows them
    const summaryKey = ['ai', 'jobs', 'desktops'].includes(view) && !validation ? JSON.stringify([periodKey, reload]) : '';
    useEffect(() => {
        if (!summaryKey) return;
        let current = true;
        client.getSummary(JSON.parse(periodKey)).then(data => {if (current) setSummary({key: summaryKey, data});})
            .catch(() => {if (current) setSummary({key: summaryKey, error: "Couldn't load your AI usage, desktop sessions and recent jobs. Try Refresh."});});
        return () => {current = false;};
    }, [client, summaryKey]);
    const personal = summary?.key === summaryKey ? summary : undefined;

    const refresh = async () => {
        setRefreshing(true); setRefreshState('idle'); fresh.current = true; setReload(value => value + 1);
        try {
            const result = await personalCostsCache().refresh();
            if (mounted.current) setRefreshState(result.refresh_acknowledged === true ? 'running' : 'idle');
        } catch {
            if (mounted.current) setCostError('Could not refresh costs. Try Refresh again.');
        } finally {
            if (mounted.current) setRefreshing(false);
        }
    };
    // The collector works in the background: when it finishes, the numbers on screen are out of date.
    const pending = costs?.refresh_pending === true;
    useEffect(() => {
        if (refreshState === 'running' || refreshState === 'slow') {
            if (!pending) {
                setRefreshState('done');
                fresh.current = true;
                setReload(value => value + 1);
            } else if (refreshState === 'running') {
                const timer = setTimeout(() => setRefreshState('slow'), 300000);
                return () => clearTimeout(timer);
            }
        }
    }, [pending, refreshState]);
    const refreshText = {idle: '', running: 'Recalculating your costs, usually a minute or two', slow: 'Taking longer than usual. Your earlier numbers are still shown.', done: 'Costs updated'}[refreshState];

    const currency = costs?.currency ?? insights?.currency ?? 'USD';
    const month = period.period === 'this_month' ? costs?.current : period.period === 'last_month' ? costs?.previous : undefined;
    const calendar = period.period === 'this_month' || period.period === 'last_month';
    const estimate = !!(insights?.fallback_estimate || (calendar && month?.fallback_estimate));
    const today = localToday(costs?.timezone);
    // what the money went to, now and the same stretch before
    const now: FacetAmounts | null = calendar ? (month ? monthFacets(month) : null) : insights ? insightFacets(insights) : null;
    const series = calendar ? (month ? monthDaily(month) : null) : insights ? insightDaily(insights) : null;
    const knownDays = series ? series.values.findLastIndex(value => value != null) + 1 : 0;
    // one definition with All costs (previousRange, never the browser's clock); a month to date runs to its last known day,
    // the days the month's totals hold
    const compareEnd = period.period === 'this_month' && series && knownDays > 0 ? series.days[knownDays - 1] : insights?.period.end;
    const compareStart = insights?.period.start ?? month?.start_date;
    const compareRange = compareStart && compareEnd ? previousRange(period.period, compareStart, compareEnd) : null;
    const then: FacetAmounts | null = period.period === 'this_month' ? (costs?.previous ? monthFacets(costs.previous, knownDays) : null) : prior ? insightFacets(prior) : null;
    const compareLabel = compareRange?.label ?? 'the period before';
    const total = calendar ? (month?.total ?? null) : now ? facetTotal(now) : null;
    const before$ = then ? facetTotal(then) : null;
    const record = period.period === 'this_month' ? null : dayRecord(prior);
    // a comparison window with no record at all is said once, beside the total, not on every tile
    const noRecord = !!record && record.days > 0 && record.known === 0;
    const previousMonth = period.period === 'this_month' && costs?.previous ? monthDaily(costs.previous) : null;
    // a calendar month draws from the costs cache, so the line and its billed day stay when the report fails
    const billedThrough = insights?.billed_through ?? (calendar ? monthBilledThrough(month) : null);
    const line = series && (insights || (calendar && month)) ? burnLine(series.days, series.values, billedThrough, {
        forecastTo: period.period === 'this_month' && series.days.length ? wholeMonth(series.days[0]) : undefined,
        // last month's line runs only as far as this month has: its label is those days ("Nov 1–16"), not "November"
        ghost: previousMonth ? previousMonth.values.slice(0, knownDays) : prior ? insightDaily(prior).values : undefined,
        ghostLabel: compareLabel, ghostStart: previousMonth ? costs?.previous?.start_date : compareRange?.start, estimateOnly: estimate
    }) : undefined;
    // the cost summary names the month when the spend details failed, so the hero still says which month it is
    const name = insights ? monthLabel(insights.period.start) : month ? monthLabel(month.start_date) : '';
    // the month comes from the report; when it failed the title still reads as a sentence
    const heroTitle = period.period === 'this_month' ? `Your ${name || 'month'} so far` : period.period === 'last_month' ? (name ? `Your ${name}` : 'Your last month') : 'Your spend in this period';
    const collecting = calendar && costs && !month;
    const gaps = (key: typeof MONTH_KEYS[number]) => calendar && month ? costCaveat(costGaps(month[key], today)) : null;
    const parts: MixPart[] = FACET_ORDER.filter(facet => {
        const value = now?.[facet.key];
        if (facet.key === 'ai') return month?.ai?.status !== 'not_applicable' && value != null && value !== 0;
        if (facet.key === 'desktop_disks') return value != null && value !== 0;
        return true;
    }).map(facet => ({key: facet.key, label: facet.label, color: facet.color, value: now?.[facet.key] ?? null, estimate: estimate || monthFacetEstimate(facet.key, month),
        href: q.href('/costs', {view: facet.view}),
        delta: then && !noRecord ? delta(now?.[facet.key], then[facet.key], compareLabel, record) : undefined,
        note: gaps(facet.key as typeof MONTH_KEYS[number]) ?? (facet.key === 'shared_storage' && month?.shared_storage?.status === 'estimated_share' ? 'Your share of a shared file system.' : undefined),
        info: facet.key === 'jobs' || facet.key === 'desktops' ? COMPUTE_NOTE : facet.key === 'shared_storage' ? STORAGE_EXCLUSIONS : undefined}));
    // disks of stopped or deleted desktops are still billed: the third way to save (the same rule All costs uses for one person)
    const spent = personalWaste(insights ?? ({jobs: {}, desktops: {}, storage: {}} as ReportingInsights), total, costs?.current?.disks);

    const views: CostsView[] = ['overview', 'jobs', 'desktops', 'storage', ...(parts.some(part => part.key === 'ai') || (insights?.daily_by_facet ?? []).some(row => row.facet === 'ai') ? ['ai' as const] : [])];
    const [breakdown, setBreakdown] = useState('project');
    const breakdownRows = insights ? {
        project: insights.jobs.by_project.map(row => ({key: row.name, name: row.name, value: numeric(row.cost) ?? 0, href: q.href('/costs', {view: 'jobs'})})),
        queue: insights.jobs.by_queue.map(row => ({key: row.name, name: row.name, value: numeric(row.cost) ?? 0, href: q.href('/costs', {view: 'jobs', queue: row.name})})),
        instance_family: insights.jobs.by_instance_family.map(row => ({key: row.name, name: row.name, value: numeric(row.cost) ?? 0, href: q.href('/costs', {view: 'jobs', family: row.name})})),
        storage_type: (insights.storage.by_category ?? []).map(row => ({key: row.category, name: storageCategory(row.category).label, value: numeric(row.cost) ?? 0, href: `${q.href('/costs', {view: 'storage'})}`}))
    }[breakdown]!.filter(row => row.value > 0).sort((a, b) => b.value - a.value) : [];
    const breakdownTotal = insights ? (breakdown === 'storage_type' ? numeric(insights.storage.cost) : numeric(insights.jobs.cost)) : null;
    const storagePane = <ExpandableSection headerText="Folders and quotas" expanded={storageOpen} onChange={({detail}) => setStorageOpen(detail.expanded)}>
        {storageOpen && <StorageUsage compact refreshSignal={reload}/>}
    </ExpandableSection>;
    const changePeriod = (value: ReportingSummaryRequest) => q.setPeriod(value);
    const failure = datesPicked(period) && validation ? <Alert type="error">Fix the dates above to load your costs.</Alert>
        : error ? <Alert type="error" action={<Button onClick={() => setReload(value => value + 1)}>Try again</Button>}>{error}</Alert> : null;

    const heroLines = [
        estimate ? <span>Estimate · Cost Explorer data unavailable</span> : line?.billedThrough && line.billedThrough === series?.days.at(-1) && period.period !== 'this_month' ? <span>Fully billed</span>
            : line?.billedThrough ? <span>Billed through {shortDay(line.billedThrough)}</span> : insights ? <span>Nothing billed yet</span> : null,
        !estimate && pendingText(line?.pending, currency) && <span>{pendingText(line?.pending, currency)}</span>,
        monthPace(line) && <span>{paceText(monthPace(line)!, currency)}</span>,
        then && total != null && <span className="costs-hero__delta">{delta(total, before$, compareLabel, record).text}</span>,
        // the header pill always shows this month: say what it is when another period is open
        !calendar && costs?.current && <a href={q.href('/costs', {period: 'this_month', start_date: null, end_date: null})}>This month so far: {basisMoney(costs.current.total, currency, !!costs.current.fallback_estimate)}</a>,
        calendar && month && MONTH_KEYS.some(key => gaps(key)) && <span>{MONTH_KEYS.some(key => gaps(key) && costGaps(month[key], today).pending) ? 'So far. Some days are not fully counted yet.' : 'Some days are not fully counted.'}</span>
    ];
    const figure = collecting ? collectingLabel(costs) : total == null ? (busy || !costs ? null : 'Not available') : basisMoney(total, currency, estimate);

    return <ReportLoading.Provider value={busy}>
        <CostsToolbar period={period} timezone={timezone} onPeriod={changePeriod} onRefresh={refresh} refreshing={refreshing} status={refreshText}/>
        <CostsCrumb start={insights?.period.start ?? (calendar ? month?.start_date : undefined)} end={insights?.period.end ?? (calendar ? month?.end_date : undefined)} billedThrough={billedThrough} estimate={estimate}
            updatedText={costs?.refreshed_at ? (date(costs.refreshed_at, timezone) === date(new Date().toISOString(), timezone) ? updated(costs.refreshed_at, timezone) : `Updated ${date(costs.refreshed_at, timezone, true)}`) : null} notes={insights?.notes}/>
        <ViewNav views={views} current={view} href={next => q.href('/costs', {view: next})}/>
        {failure}
        {costError && <Alert type="error">{costError}</Alert>}
        {busy && !insights && <StatusIndicator type="loading">Loading report</StatusIndicator>}
        {view === 'overview' && <div className="costs-overview costs-overview--mine">
            <div className="costs-area--hero">
                <SpendHero title={heroTitle} figure={figure} figureLabel={total == null ? 'not available' : `${basisMoney(total, currency, estimate)}${estimate ? ' estimate' : line?.pending?.cost ? ' including estimates for days not billed yet' : ' billed'}`}
                    lines={heroLines} line={line} currency={currency} loading={busy && !insights && !month} chartSpace={busy && !line}/>
            </div>
            <div className="costs-area--mix"><SpendMix parts={parts} currency={currency}/></div>
            {/* reading order on every width: waste, where it went, daily, budgets; two balanced columns from 1024 */}
            <div className="costs-flow" ref={flow}>
                <div className="costs-area--waste" id="waste" tabIndex={-1}>
                    {insights && <WastePanel personal waste={spent} currency={currency} links={{cores: q.href('/costs', {view: 'jobs', jobsort: 'wasted_core_hours'}), idle: `${q.href('/costs', {view: 'desktops'})}`, orphaned: q.href('/costs', {view: 'desktops'})}}/>}
                </div>
                <div className="costs-area--breakdown">
                    {insights && <BreakdownPanel title="Where it went" selected={breakdown} onSelect={setBreakdown} currency={currency} rows={breakdownRows}
                        options={[{id: 'project', text: 'Project'}, {id: 'queue', text: 'Queue'}, {id: 'instance_family', text: 'Instance family'}, {id: 'storage_type', text: 'Storage type'}]}
                        totalLabel={breakdown === 'storage_type' ? 'Storage' : 'Job spend'} total={breakdownTotal} adjustment={breakdown === 'storage_type' ? null : billedAdjustment(insights.jobs.billed_adjustment)}/>}
                </div>
                <div className="costs-area--daily">{insights && <><ReportGaps sources={insights.unavailable ?? []}/><DailySpend insights={insights} onDay={day => changePeriod({period: 'custom', start_date: day, end_date: day})}/></>}</div>
                <div className="costs-area--budgets">{insights && insights.budgets.length > 0 && <BudgetBurn max={3} budgets={insights.budgets} currency={currency} title="Project budgets you charge to" period={period.period}
                    description="Project budgets cover everyone on the project, not just you."/>}</div>
            </div>
        </div>}
        {view === 'jobs' && insights && <JobsView insights={insights} timezone={timezone} personal scoped sort={q.jobsort} onSort={sort => q.update({jobsort: sort === 'cost' ? null : sort})}
            queue={q.queue} family={q.family} summary={personal?.data} clearHref={q.href('/costs', {view: 'jobs'})}/>}
        {view === 'desktops' && insights && <DesktopsView insights={insights} timezone={timezone} personal scoped fallbackEstimate={estimate} summary={personal?.data}
            disks={period.period === 'this_month' ? costs?.current?.disks ?? null : null}
            desktopEmpty={!costs?.current ? 'We are still collecting your desktop costs. Check back within the hour.' : undefined}/>}
        {view === 'storage' && (insights ? <StorageView insights={insights} timezone={timezone} personal scoped fallbackEstimate={estimate || month?.shared_storage?.status === 'estimated_share'} shares={period.period === 'this_month' ? costs?.current?.storage : null} extra={storagePane}/> : storagePane)}
        {view === 'ai' && <AiView summary={personal?.data ?? null} currency={currency} loading={!personal} error={personal?.error}/>}
    </ReportLoading.Provider>;
}
