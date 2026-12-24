import {useRef, useState} from 'react';
import {ReactNode} from 'react';
import {Header, Box, CollectionPreferences, CollectionPreferencesProps, Link, Pagination, Table, TextFilter, usePhone} from '../../ui';
import {ReportingColumn, ReportingNumber, ReportingRow, ReportingRows, ReportingTable as TableKind} from '../../client/reporting-model';
import {hours, metricInfo, money, partsLine, percent} from './reporting-format';
import {basisMoney} from '../costs/costs-data';
import {InfoTitle, Missing} from './insights-components';

export const REPORTING_COLUMNS: {id: ReportingColumn; label: string; unit?: string; definition?: string}[] = [
    {id: 'label', label: 'Name'},
    {id: 'spend_total', label: 'Total spend'},
    {id: 'jobs', label: 'Job spend'},
    {id: 'desktops', label: 'Desktop spend'},
    {id: 'desktop_disks', label: 'Disk spend'},
    {id: 'shared_storage', label: 'Storage spend'},
    {id: 'ai', label: 'AI spend'},
    {id: 'job_count', label: 'Jobs', unit: 'jobs', definition: 'Number of jobs that finished in this period.'},
    {id: 'node_hours', label: 'Node-hours', unit: 'hours', definition: 'Requested nodes multiplied by hours used.'},
    {id: 'requested_walltime_hours', label: 'Requested hours', unit: 'hours', definition: 'Total time requested by finished jobs.'},
    {id: 'elapsed_hours', label: 'Elapsed hours', unit: 'hours', definition: 'Total time used by finished jobs.'},
    {id: 'efficiency_pct', label: 'Walltime efficiency', unit: '%', definition: 'Total time used divided by total time requested; this can exceed 100%.'},
    {id: 'desktop_hours', label: 'Desktop hours', unit: 'hours', definition: 'Time between desktop creation and stopping within this period.'},
    {id: 'idle_stops', label: 'Idle stops', unit: 'count', definition: 'Number of desktops stopped because they were idle.'}
];
// the money columns fit beside the name at 1440 and add up to the total; hours and efficiency are a column-picker choice
const FIRST_COLUMNS = ['label', 'spend_total', 'jobs', 'desktops', 'desktop_disks', 'shared_storage', 'ai'];
export const DEFAULT_COLUMNS: CollectionPreferencesProps.ContentDisplayItem[] = REPORTING_COLUMNS.map(({id}) => ({id, visible: FIRST_COLUMNS.includes(id)}));
const FACETS = ['jobs', 'desktops', 'desktop_disks', 'shared_storage', 'ai'];
const TOTAL_KEY = '!total';
export const rowValue = (row: ReportingRow, column: ReportingColumn): ReportingNumber | null | undefined => FACETS.includes(column) ? row.spend_by_facet[column as keyof typeof row.spend_by_facet] : row[column as keyof ReportingRow] as ReportingNumber | null;
export const availableColumns = (data?: ReportingRows) => REPORTING_COLUMNS.filter(column => column.id === 'label' || data?.listing.some(row => rowValue(row, column.id) != null));
const SUMMED: ReportingColumn[] = ['spend_total', 'jobs', 'desktops', 'desktop_disks', 'shared_storage', 'ai', 'job_count', 'node_hours', 'requested_walltime_hours', 'elapsed_hours', 'desktop_hours', 'idle_stops'];
const MONEY: ReportingColumn[] = ['spend_total', 'jobs', 'desktops', 'desktop_disks', 'shared_storage', 'ai'];
/**
 * The pinned total row. Money is always the server's period total, so the by-user and by-project tables
 * (and the overview) show one figure, not two sums of differently rounded rows. When every row is on this
 * page, counts and hours are the sums of the rows; otherwise the row is the server's, labelled as covering all rows.
 */
export function tableTotal(total: ReportingRow | undefined, data: ReportingRows | undefined, page: number): {row: ReportingRow; label: string} | undefined {
    const listing = data?.listing ?? [];
    if (data && page === 1 && !data.paginator.cursor && listing.length > 0 && listing.length >= (data.total_rows ?? listing.length)) {
        const add = (column: ReportingColumn) => listing.some(row => rowValue(row, column) != null) ? String(listing.reduce((sum, row) => sum + (Number(rowValue(row, column)) || 0), 0)) : null;
        const sums = Object.fromEntries(SUMMED.map(column => [column, add(column)]));
        const requested = Number(sums.requested_walltime_hours), elapsed = Number(sums.elapsed_hours);
        return {label: 'Total', row: {...listing[0], key: TOTAL_KEY, label: 'Total', project_id: null, coverage: total?.coverage ?? listing[0].coverage,
            spend_total: total?.spend_total ?? sums.spend_total!, spend_by_facet: Object.fromEntries(FACETS.map(facet => [facet, total ? total.spend_by_facet[facet as keyof ReportingRow['spend_by_facet']] ?? null : sums[facet]])) as ReportingRow['spend_by_facet'],
            job_count: sums.job_count == null ? null : Number(sums.job_count), node_hours: sums.node_hours, requested_walltime_hours: sums.requested_walltime_hours, elapsed_hours: sums.elapsed_hours,
            efficiency_pct: requested > 0 && sums.elapsed_hours != null ? String(elapsed / requested * 100) : null, desktop_hours: sums.desktop_hours, idle_stops: sums.idle_stops == null ? null : Number(sums.idle_stops)}};
    }
    return total ? {label: data?.total_rows != null ? `Total (all ${data.total_rows.toLocaleString()})` : 'Total', row: {...total, key: TOTAL_KEY}} : undefined;
}
export function ReportingMetric({value, unit = '', currency = 'USD', estimate = false}: {value: ReportingNumber | null | undefined; unit?: string; currency?: string; estimate?: boolean}) {
    if (value == null) return <Missing/>;
    return <span>{unit === '%' ? percent(value) : unit === 'hours' ? hours(value) : unit === 'jobs' || unit === 'count' ? Number(value).toLocaleString('en-US') : basisMoney(value, currency, estimate && Number(value) !== 0)}</span>;
}
/** a money column is an estimate as the overview marks it: disks and AI always, any other when its coverage says estimated */
export const estimatedColumn = (column: ReportingColumn, data?: ReportingRows, total?: ReportingRow) => column === 'desktop_disks' || column === 'ai'
    || (MONEY.includes(column) && column !== 'spend_total' && [data?.coverage[column], data?.coverage[`spend_by_facet.${column}`], total?.coverage?.[column]].some(entry => entry?.status === 'estimated'));
export default function ReportingTable({table, data, currency, timezone = 'UTC', loading, disabled, sortBy, descending, page, pageSize, columns, onSort, onPage, onPreferences, total, rowHref, switcher, estimate = false}: {
    /** every figure is a list-price estimate (Cost Explorer unavailable) */
    estimate?: boolean;
    table: TableKind;
    /** the period's total row, pinned under the table so the column adds up */
    total?: ReportingRow;
    /** where a row's name leads: that user's or project's costs */
    rowHref?: (row: ReportingRow) => string | undefined;
    switcher?: ReactNode; data?: ReportingRows; currency: string; timezone?: string; loading: boolean; disabled: boolean;
    sortBy: ReportingColumn; descending: boolean; page: number; pageSize: number; columns: CollectionPreferencesProps.ContentDisplayItem[];
    onSort: (column: ReportingColumn, descending: boolean) => void; onPage: (page: number) => void;
    onPreferences: (pageSize: number, columns: CollectionPreferencesProps.ContentDisplayItem[]) => void;
}) {
    const [filter, setFilter] = useState('');
    // Columns stay put between pages: later pages have rows with no figures, not fewer kinds of figures.
    const seen = useRef(new Set<string>());
    availableColumns(data).forEach(column => seen.current.add(column.id));
    const available = REPORTING_COLUMNS.filter(column => seen.current.has(column.id) || column.id === 'label');
    const footer = tableTotal(total, data, page);
    const base = Number(total?.spend_total) || 0;
    // on a narrow box the smallest kinds of spend step aside first; the total and its pinned row still add them in
    const DROP: Partial<Record<ReportingColumn, number>> = {desktop_disks: 1, ai: 2, idle_stops: 1, desktop_hours: 2, node_hours: 1, requested_walltime_hours: 2, efficiency_pct: 3, elapsed_hours: 3, job_count: 4, shared_storage: 5, desktops: 6};
    const definitions = available.map(column => ({id: column.id, sortingField: column.id, dropOrder: DROP[column.id], ...(column.id === 'label' ? {isRowHeader: true} : {align: 'end' as const}),
        header: column.id === 'label' ? 'Name' : <InfoTitle title={column.label}>{metricInfo(data?.coverage[column.id] ?? data?.coverage[`spend_by_facet.${column.id}`] ?? data?.listing.find(row => row.coverage[column.id])?.coverage[column.id], timezone, column.definition)}</InfoTitle>,
        cell: (row: ReportingRow) => {
            if (column.id === 'label') {
                if (row.key === TOTAL_KEY) return footer?.label ?? 'Total';
                if (row.key === '!unallocated') return <span title="Only job spend is attributed to projects. Desktop, disk, storage and AI spend show here until they are.">No project</span>;
                const href = rowHref?.(row);
                return <span title={row.key}>{href ? <Link href={href}>{row.label}</Link> : row.label}</span>;
            }
            const metric = <span className="mono"><ReportingMetric value={rowValue(row, column.id)} unit={column.unit} currency={currency} estimate={estimate || estimatedColumn(column.id, data, total)}/></span>;
            const share = column.id === 'spend_total' && base > 0 && row.key !== TOTAL_KEY ? Math.max(0, Math.min(100, Number(row.spend_total) / base * 100)) : null;
            return share == null ? metric : <span className="costs-sharecell"><span className="costs-sharecell__bar" aria-hidden="true"><span style={{width: `${share}%`}}/></span>{metric}</span>;
        }
    }));
    // a phone card: the name with its total on the same line, then the kinds of spend in one line that adds up to it
    const cardName = (row: ReportingRow) => definitions[0].cell(row);
    const card = {id: 'card', header: 'Name', cell: (row: ReportingRow) => <span className="costs-cardhead"><span>{cardName(row)}</span>
        <span className="mono costs-cardhead__total">{basisMoney(row.spend_total, currency, estimate)}</span></span>};
    const largest = {id: 'largest', header: 'Spend by kind', cardSpan: 'full' as const, cell: (row: ReportingRow) => partsLine(FACETS.map(facet => ({
        label: REPORTING_COLUMNS.find(column => column.id === facet)!.label.replace(/ spend$/, ''), value: Number(rowValue(row, facet as ReportingColumn)) || 0})), currency) || <Missing/>};
    const phone = usePhone();
    return <Table<ReportingRow> ariaLabels={{tableLabel: `Reporting by ${table}`}} header={<Header variant="h2" counter={data?.total_rows != null ? `(${data.total_rows.toLocaleString()})` : undefined} actions={switcher}>{table === 'project' ? 'Spend by project' : 'Spend by user'}</Header>}
        totalItem={footer?.row} cardColumns={phone ? ['card', '', 'largest'] : undefined} items={(data?.listing ?? []).filter(row => available.some(column => String(rowValue(row, column.id) ?? '').toLowerCase().includes(filter.toLowerCase())))}
        stickyColumns={{first: 1}} columnDefinitions={[...definitions, card, largest]} columnDisplay={columns.filter(column => available.some(item => item.id === column.id))} trackBy="key"
        loading={loading} loadingText="Loading rows" sortingDisabled={disabled || loading}
        sortingColumn={definitions.find(column => column.id === sortBy)} sortingDescending={descending}
        onSortingChange={({detail}) => onSort(detail.sortingColumn.sortingField as ReportingColumn, detail.isDescending ?? false)}
        filter={<TextFilter filteringText={filter} onChange={({detail}) => setFilter(detail.filteringText)} filteringAriaLabel={`Find a ${table === 'project' ? 'project' : 'user'} on this page`} filteringPlaceholder={`Find a ${table === 'project' ? 'project' : 'user'}`}/>}
        empty={loading || !data ? null : <Box textAlign="center">{filter ? 'No matches on this page' : 'No costs or activity in this period'}</Box>}
        pagination={<Pagination currentPageIndex={page} pagesCount={page + (data?.paginator.cursor ? 1 : 0)} openEnd={!!data?.paginator.cursor} disabled={disabled || loading}
            onChange={({detail}) => onPage(detail.currentPageIndex)} ariaLabels={{nextPageLabel: 'Next page', previousPageLabel: 'Previous page', pageLabel: page => `Page ${page}`}}/>}
        preferences={<CollectionPreferences title="Reporting preferences" confirmLabel="Confirm" cancelLabel="Cancel" closeAriaLabel="Close preferences" disabled={disabled || loading}
            preferences={{pageSize, contentDisplay: columns.filter(column => available.some(item => item.id === column.id))}}
            pageSizePreference={{title: 'Page size', options: [25, 50, 100, 200].map(value => ({value, label: `${value} rows`}))}}
            contentDisplayPreference={{title: 'Columns and order', description: 'The selected column order is also used for CSV downloads.', options: available.map(column => ({id: column.id, label: column.label}))}}
            onConfirm={({detail}) => onPreferences(Math.max(25, Math.min(200, detail.pageSize ?? 25)), [...(detail.contentDisplay ?? columns), ...columns.filter(column => !available.some(item => item.id === column.id))])}/>}/>;
}
