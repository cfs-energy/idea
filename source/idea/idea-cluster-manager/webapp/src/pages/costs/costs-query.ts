// Everything on a Costs screen lives in the URL, so a copied link opens the same screen.
import {useSearchParams} from 'react-router-dom';
import {ReportingSummaryRequest} from '../../client/reporting-model';
import {REPORTING_PERIODS} from '../reporting/reporting-period-picker';

export type CostsView = 'overview' | 'jobs' | 'desktops' | 'storage' | 'ai' | 'breakdown';
export type BreakdownBy = 'user' | 'project' | 'queue' | 'instance_family' | 'storage_type';
export const COSTS_VIEWS: CostsView[] = ['overview', 'jobs', 'desktops', 'storage', 'ai', 'breakdown'];
export const VIEW_LABELS: Record<CostsView, string> = {overview: 'Overview', jobs: 'Jobs', desktops: 'Desktops', storage: 'Storage', ai: 'AI', breakdown: 'Breakdown'};
export const BREAKDOWN_BY: BreakdownBy[] = ['user', 'project', 'queue', 'instance_family', 'storage_type'];
/** the parameters a tab switch carries: the period, nothing else */
export const PERIOD_PARAMS = ['period', 'start_date', 'end_date'];

export function periodFrom(query: URLSearchParams): ReportingSummaryRequest {
    const period = REPORTING_PERIODS.find(option => option.value === query.get('period'))?.value as ReportingSummaryRequest['period'] ?? 'this_month';
    return {period, ...(period === 'custom' ? {start_date: query.get('start_date') ?? '', end_date: query.get('end_date') ?? ''} : {})};
}

export function useCostsQuery() {
    const [query, setQuery] = useSearchParams();
    const period = periodFrom(query);
    const view = (COSTS_VIEWS as string[]).includes(query.get('view') ?? '') ? query.get('view') as CostsView : 'overview';
    const by = (BREAKDOWN_BY as string[]).includes(query.get('by') ?? '') ? query.get('by') as BreakdownBy : undefined;
    /** null removes a parameter */
    const update = (changes: Record<string, string | null | undefined>, replace = false) => {
        const next = new URLSearchParams(query);
        Object.entries(changes).forEach(([key, value]) => value == null || value === '' ? next.delete(key) : next.set(key, value));
        setQuery(next, {replace});
    };
    const setPeriod = (value: ReportingSummaryRequest) => update({period: value.period, start_date: value.start_date ?? null, end_date: value.end_date ?? null});
    /** a link to another view of this tab, keeping the period and scope */
    const href = (base: string, changes: Record<string, string | null | undefined>) => {
        const next = new URLSearchParams(query);
        ['queue', 'family', 'jobsort'].forEach(key => next.delete(key));
        Object.entries(changes).forEach(([key, value]) => value == null || value === '' ? next.delete(key) : next.set(key, value));
        if (next.get('view') === 'overview') next.delete('view');
        return `#${base}${next.size ? `?${next}` : ''}`;
    };
    return {
        query, period, periodKey: JSON.stringify(period), view, by, update, setPeriod, href,
        user: query.get('user') || '', project: query.get('project') || '',
        queue: query.get('queue') || '', family: query.get('family') || '',
        jobsort: query.get('jobsort') === 'wasted_core_hours' ? 'wasted_core_hours' as const : 'cost' as const
    };
}
export type CostsQuery = ReturnType<typeof useCostsQuery>;
