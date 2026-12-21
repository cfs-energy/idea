import {createContext, ReactNode, useContext} from 'react';
import {Alert, BarChart, Box, Link, LineChart, Spinner, StatusIndicator} from '../../ui';
import {DesktopRow, JobRow, Ranked, ReportingInsights, ReportingNumber} from '../../client/reporting-model';
import {axisMoney, sig3, palette, calendarDays, cappedSeries, date, efficiencyLabel, efficiencyStatus, FACET_COLORS, columnHours, hours, measuredTierPoints, money, NamedPoint, numeric, percent, signedMoney, stableColors, steadyFirst, storageCategory, wholeMoney, ADJUSTMENT_LABEL} from './reporting-format';
import InsightsTable, {InsightColumn, ReportLoading} from './insights-table';
import {ChartPanel, InfoTitle, Missing, ShareBars} from './costs-ui';

export {InfoTitle, Missing};
/** display names by username, from the report's user rows; charts and tables show the same name */
export const UserLabels = createContext(new Map<string, string>());
export function useUserLabel() {
    const labels = useContext(UserLabels);
    return (name: string) => labels.get(name) ?? name;
}
// Tiles share one row on wide screens and wrap to equal columns on narrow ones.
export const TileRow = ({children}: {children: ReactNode}) => <div className="costs-tiles">{children}</div>;
export function MetricTile({title, value, info, children}: {title: string; value: ReactNode; info: string; children?: ReactNode}) {
    if (value == null) return null;
    return <section className="costs-kpi costs-tile">
        <h3 className="costs-kpi__label"><InfoTitle title={title}>{info}</InfoTitle></h3>
        <div className="costs-tile__value">{value}</div>
        {children && <div className="costs-tile__note">{children}</div>}
    </section>;
}
const metricDefinitions = {
    cpu_efficiency_pct: 'CPU time used as a share of requested cores multiplied by elapsed time.',
    cpu_efficiency_weighted_pct: "CPU efficiency weighted by each job's requested core-hours.",
    memory_efficiency_pct: "Peak memory used as a share of memory requested, or of the instance's memory when a job on its own instance didn't request any.",
    walltime_efficiency_pct: 'Elapsed time as a share of requested time. Cost follows the time a job actually ran, not the time requested. A closer time limit helps the scheduler and stops stuck jobs sooner.',
    wasted_core_hours: 'Estimated from jobs that finished in this period as requested cores multiplied by elapsed hours, minus CPU hours used.',
    wasted_cost: "Estimated from jobs that finished in this period as job cost multiplied by the unused share of requested core time."
};
type EfficiencyKey = 'cpu_efficiency_pct' | 'memory_efficiency_pct' | 'walltime_efficiency_pct' | 'wasted_core_hours' | 'wasted_cost';
export function EfficiencyTiles({jobs, currency, weightedInfo = false, only}: {weightedInfo?: boolean; jobs: ReportingInsights['jobs']; currency: string; only?: EfficiencyKey[]}) {
    const tiles = ([
        // short labels: a tile title fits one line at every width
        ['cpu_efficiency_pct', 'CPU use'], ['memory_efficiency_pct', 'Memory use'],
        ['walltime_efficiency_pct', 'Walltime use'], ['wasted_core_hours', 'Unused core-hours'], ['wasted_cost', 'Unused cores cost']
    ] as const).filter(([key]) => !only || only.includes(key));
    return <TileRow>{tiles.filter(([key]) => jobs[key] != null).map(([key, title]) => <MetricTile key={key} title={title}
        value={key === 'wasted_cost' ? (jobs[key] == null ? null : `≈ ${wholeMoney(jobs[key], currency)}`) : key === 'wasted_core_hours' ? hours(jobs[key]) : percent(jobs[key])}
        info={`${metricDefinitions[key]}${['cpu_efficiency_pct', 'memory_efficiency_pct', 'walltime_efficiency_pct'].includes(key) ? ' Averages jobs with the needed measurements.' : ''}${key === 'cpu_efficiency_pct' ? ` ${weightedInfo && jobs.cpu_efficiency_weighted_pct != null ? `CPU efficiency by core-hours: ${percent(jobs.cpu_efficiency_weighted_pct)}.` : `Uses ${jobs.jobs_with_efficiency} of ${jobs.count} finished jobs.`}` : ''}`}>{key.endsWith('_pct') && <StatusIndicator type={efficiencyStatus(Number(jobs[key]), key)}>{efficiencyLabel(Number(jobs[key]), key)}</StatusIndicator>}</MetricTile>)}</TileRow>;
}
const idleDefinition = 'Hours a desktop ran with nobody connected and CPU under the idle stop threshold, from the checks the idle stop makes every 30 minutes.';
// Each idle episode lasts up to the idle stop delay, so idle for most of the checked time
// means the delay, not the work, is what keeps the desktop running.
export function desktopHint(desktop: DesktopRow) {
    return desktop.checked_hours >= 2 && desktop.idle_pct >= 50 ? `Idle ${hours(desktop.idle_hours)} of ${hours(desktop.checked_hours)} checked hours. Shorten its idle timeout in the desktop schedule.` : null;
}
// A desktop's record can be gone by the time its costs are read; its id means nothing to anyone.
const desktopName = (row: DesktopRow) => row.name ?? (row.instance_type ? `Deleted desktop (${row.instance_type})` : 'Deleted desktop');
export function DesktopsTable({rows, currency, personal = false, canOpen = false, count}: {rows: DesktopRow[]; currency: string; personal?: boolean; canOpen?: boolean;
    /** desktops with idle time, before the server's list was cut to its top 25 */
    count?: number}) {
    const label = useUserLabel();
    const columns: InsightColumn<DesktopRow>[] = [
        {id: 'name', label: 'Desktop', header: 'Desktop', width: 200, minWidth: 140, value: desktopName, cell: row => <span title={desktopName(row)}>{canOpen && row.name ? <Link href={`#/virtual-desktop/sessions/${encodeURIComponent(row.idea_session_id)}`}>{desktopName(row)}</Link> : desktopName(row)}</span>},
        {id: 'idle_cost', label: 'Cost of idle time', header: 'Cost of idle time', value: row => numeric(row.idle_cost), cell: row => row.idle_cost == null ? <Missing/> : money(row.idle_cost, currency)},
        {id: 'idle_hours', label: 'Idle hours', dropOrder: 4, header: <InfoTitle title="Idle hours">{idleDefinition}</InfoTitle>, value: row => row.idle_hours, cell: row => columnHours(row.idle_hours)},
        {id: 'idle_pct', label: 'Idle share', dropOrder: 5, header: <InfoTitle title="Idle share">Idle hours as a share of the hours the idle stop checked.</InfoTitle>, value: row => row.idle_pct, cell: row => percent(row.idle_pct)},
        {id: 'hint', label: 'Hint', header: 'Hint', minWidth: 200, cardSpan: 'full' as const, value: desktopHint, cell: row => <span className="costs-hint" title={desktopHint(row) ?? undefined}>{desktopHint(row) ?? <Missing/>}</span>},
        {id: 'checked_hours', label: 'Hours checked', dropOrder: 1, header: 'Hours checked', value: row => row.checked_hours, cell: row => columnHours(row.checked_hours)},
        ...(personal ? [] : [{id: 'owner', label: 'User', header: 'User', value: (row: DesktopRow) => label(row.owner), cell: (row: DesktopRow) => <span title={row.owner}>{label(row.owner)}</span>}]),
        ...(['instance_type', 'project'] as const).map((key, i) => ({id: key, label: ['Instance type', 'Project'][i], dropOrder: 3 - i, header: ['Instance type', 'Project'][i], value: (row: DesktopRow) => row[key], cell: (row: DesktopRow) => row[key] ?? <Missing/>}))
    ];
    // the owner moved up beside the desktop: a stored column order from before keeps it, a new one leads with it
    return <InsightsTable title="Idle desktops" tableId={personal ? 'my-desktops' : 'idle-desktops'} description={count != null && rows.length < count ? `Top ${rows.length} of ${count.toLocaleString()} by idle time.` : undefined} rows={rows} columns={columns} hidden={['project', 'checked_hours']} defaultSort="idle_cost" empty="No idle desktop time in this period"/>;
}
const gib = (value: number) => new Intl.NumberFormat('en-US', {maximumFractionDigits: value < 10 ? 1 : 0}).format(value);
export function jobHint(job: JobRow) {
    const hints = [];
    const nodes = job.nodes ?? 1;
    if (job.requested_cores != null && job.requested_cores > 0 && job.used_cores != null && job.used_cores / job.requested_cores < 0.5)
        { const suggest = Math.max(1, Math.ceil(job.used_cores / nodes * 1.25)); if (suggest < job.requested_cores / nodes) hints.push(`Requested ${job.requested_cores} cores, used ${job.used_cores < 1 ? 'less than 1' : `about ${hours(job.used_cores)}`}. Try ncpus=${suggest}${nodes > 1 ? ' per node' : ''}.`); }
    const memory = job.requested_memory_gib ?? (job.instance_memory_gib != null ? job.instance_memory_gib * nodes : null);
    if (memory != null && job.peak_memory_gib != null && memory > 0 && job.peak_memory_gib / memory < 0.5)
        hints.push(job.requested_memory_gib != null ? `Requested ${gib(memory)} GiB, peak ${gib(job.peak_memory_gib)} GiB.`
            : `Peak ${gib(job.peak_memory_gib)} GiB of ${gib(memory)} GiB${nodes > 1 ? ` total across ${nodes} nodes` : ''}${job.instance_type ? ` on ${job.instance_type}` : ''}. A smaller instance type would do.`);
    return hints.join(' ') || null;
}
export function mergeJobs(jobs: ReportingInsights['jobs']) {
    return Array.from(new Map([...jobs.costliest, ...jobs.least_efficient].map(job => [job.job_id, job])).values());
}
export function JobsTable({title, rows, currency, timezone, personal = false, canOpenJobs = false, total, sort = 'cost', onSort, filterNote}: {title: string; rows: JobRow[]; currency: string; timezone: string; personal?: boolean; canOpenJobs?: boolean; total?: number; sort?: 'cost' | 'wasted_core_hours'; onSort?: (sort: 'cost' | 'wasted_core_hours') => void; filterNote?: ReactNode}) {
    const label = useUserLabel();
    const partial = total != null && total > rows.length && !filterNote;
    const columns: InsightColumn<JobRow>[] = [
        {id: 'name', label: 'Job name', header: 'Job name', width: 200, minWidth: 140, value: row => row.name ?? row.job_id,
            cell: row => <span title={row.name ?? row.job_id}>{personal || canOpenJobs ? <Link href={`#/${personal ? 'home' : 'soca'}/completed-jobs?job_id=${encodeURIComponent(row.job_id)}`}>{row.name ?? row.job_id}</Link> : row.name ?? row.job_id}</span>},
        {id: 'cost', label: 'Cost', header: 'Cost', value: row => numeric(row.cost), cell: row => row.cost == null ? <Missing/> : money(row.cost, currency)},
        {id: 'cpu_efficiency_pct', label: 'CPU efficiency', header: <InfoTitle title="CPU efficiency">{metricDefinitions.cpu_efficiency_pct}</InfoTitle>, value: row => row.cpu_efficiency_pct,
            cell: row => row.cpu_efficiency_pct == null ? <Missing/> : <StatusIndicator type={efficiencyStatus(row.cpu_efficiency_pct)}>{percent(row.cpu_efficiency_pct)}</StatusIndicator>},
        {id: 'wasted_core_hours', label: 'Unused core-hours', dropOrder: 6, header: <InfoTitle title="Unused core-hours">{metricDefinitions.wasted_core_hours}</InfoTitle>, value: row => row.wasted_core_hours, cell: row => row.wasted_core_hours == null ? <Missing/> : columnHours(row.wasted_core_hours)},
        {id: 'hint', label: 'Hint', header: 'Hint', minWidth: 200, cardSpan: 'full' as const, value: jobHint, cell: row => <span className="costs-hint" title={jobHint(row) ?? undefined}>{jobHint(row) ?? <Missing/>}</span>},
        {id: 'elapsed_hours', label: 'Elapsed hours', dropOrder: 3, header: 'Elapsed hours', value: row => row.elapsed_hours, cell: row => row.elapsed_hours == null ? <Missing/> : columnHours(row.elapsed_hours)},
        ...(['queue', 'instance_type'] as const).map(key => ({id: key, label: key === 'queue' ? 'Queue' : 'Instance type', dropOrder: key === 'queue' ? 4 : 2, header: key === 'queue' ? 'Queue' : 'Instance type', value: (row: JobRow) => row[key], cell: (row: JobRow) => row[key] ?? <Missing/>})),
        {id: 'finished_at', label: 'Finished', dropOrder: 5, header: 'Finished', value: row => row.finished_at, cell: row => date(row.finished_at, timezone, true)},
        ...(['job_id', 'nodes', 'project'] as const).map((key, i) => ({id: key, label: ['Job ID', 'Nodes', 'Project'][i], dropOrder: 1, header: ['Job ID', 'Nodes', 'Project'][i], value: (row: JobRow) => row[key], cell: (row: JobRow) => row[key] ?? <Missing/>})),
        ...(personal ? [] : [{id: 'owner', label: 'User', header: 'User', value: (row: JobRow) => label(row.owner), cell: (row: JobRow) => <span title={row.owner}>{label(row.owner)}</span>}])
    ];
    return <InsightsTable key={sort} title={title} tableId={personal ? 'my-jobs' : 'jobs'} exportLabel={partial || filterNote ? `Export these ${rows.length}` : undefined}
        description={filterNote ?? (partial ? <>The {rows.length} costliest or least efficient of {personal ? 'your' : 'the'} {total!.toLocaleString()} finished jobs.{(personal || canOpenJobs) && <> <Link href={`#/${personal ? 'home' : 'soca'}/completed-jobs`}>See all in Completed jobs</Link>.</>}</> : undefined)} rows={rows} columns={columns} hidden={['job_id', 'nodes', 'project']} defaultSort={sort} jobSort onJobSort={onSort} empty="No jobs finished in this period"/>;
}
const niceMax = (value: number) => {const step = 10 ** Math.floor(Math.log10(value)); return Math.ceil(value / step) * step;};
const toDate = (day: string) => new Date(`${day}T12:00:00Z`);
const dayLabel = (value: Date, withYear = false) => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', month: 'short', day: 'numeric', ...(withYear ? {year: 'numeric' as const} : {})}).format(value);
/** One unit per chart: TiB when the largest value reaches one, GiB below. Values come in GiB. */
export function storageUnit(maxGib: number) {
    const tib = maxGib >= 1024;
    const scale = tib ? 1024 : 1, unit = tib ? 'TiB' : 'GiB';
    // the same three significant figures as every size in a table or tile (reporting-format bytes)
    const format = (value: number) => `${sig3(value)} ${unit}`;
    return {scale, unit, format};
}
/** adjustment: a person's billed total less the rows, a line under the bars so they add up to it */
export function CostBars({title, rows, currency, entity, info, description, storage = false, empty, actions, color = palette[0], adjustment = null}: {title: string; rows: (Omit<Ranked, 'cost'> & {cost: ReportingNumber})[]; currency: string; entity: string; info?: string; description?: string; storage?: boolean; empty?: string; actions?: ReactNode; color?: string; adjustment?: number | null}) {
    const loading = useContext(ReportLoading);
    const label = useUserLabel();
    const named = (name: string) => entity === 'User' ? label(name) : name;
    // Other is everyone after the named rows: it goes last, whatever its size
    const nonzero = rows.filter(row => Number(row.cost) > 0).sort((a, b) => Number(a.name === 'Other') - Number(b.name === 'Other'));
    const unit = storageUnit(Math.max(0, ...nonzero.map(row => Number(row.cost))));
    const format = (value: number) => storage ? unit.format(value) : money(value, currency);
    const values = nonzero.map(row => ({name: named(row.name), value: Number(row.cost) / (storage ? unit.scale : 1)}));
    const others = rows.some(row => row.name === 'Other') ? `Top ${rows.length - 1} by ${storage ? 'stored data' : 'cost'}. Other is everyone else.` : null;
    const emptyText = empty ?? (storage ? 'No storage measurements in this period' : 'No costs in this period');
    if (nonzero.length < 2 && !actions) return <MetricTile title={title} value={nonzero.length ? format(values[0].value) : loading ? <Spinner/> : emptyText} info={info ?? (storage ? 'Most recent measured storage use in this period.' : 'Costs for this period.')}>
        {nonzero.length === 1 && values[0].name}
    </MetricTile>;
    const tableRows: [string, number][] = [...values.map(row => [row.name, row.value] as [string, number]), ...(adjustment != null ? [[ADJUSTMENT_LABEL, adjustment] as [string, number]] : [])];
    return <ChartPanel title={title} info={info} description={description} footer={others} actions={actions} data={{columns: [entity, storage ? `Stored data (${unit.unit})` : `Cost (${currency})`], rows: tableRows, format}}>
        {values.length === 1 ? <p className="costs-single"><span>{values[0].name}</span> <span className="mono">{format(values[0].value)}</span></p>
            : values.length ? <BarChart series={[{title, type: 'bar', color, data: values.map(row => ({x: row.name, y: row.value})), valueFormatter: format}]}
            xDomain={values.map(row => row.name)} xScaleType="categorical" yScaleType="linear" horizontalBars
            xTitle={entity} yTitle={storage ? `Stored data (${unit.unit})` : `Cost (${currency})`} yTickFormatter={storage ? format : value => axisMoney(value, currency)} ariaLabel={title} hideLegend
            height={Math.max(200, values.length * 28)} empty={<Box>{emptyText}</Box>}/>
            : <p className="costs-empty">{loading ? 'Loading' : emptyText}</p>}
        {adjustment != null && <p className="costs-single costs-adjustment"><span>{ADJUSTMENT_LABEL}</span> <span className="mono">{signedMoney(adjustment, currency)}</span></p>}
    </ChartPanel>;
}
/** One table row per day, one column per series: what the chart's table view and CSV carry. */
const seriesTable = (series: {title: string; data: {x: string; y: number | null}[]}[], first = 'Date') => ({
    columns: [first, ...series.map(item => item.title)],
    rows: (series[0]?.data ?? []).map((point, i) => [point.x, ...series.map(item => item.data[i]?.y ?? null)])
});
export function DailyChart({title, points, currency, timezone, storage = false, empty, period, billedThrough}: {title: string; points: NamedPoint[]; currency: string; timezone: string; storage?: boolean; empty: string; period?: ReportingInsights['period']; billedThrough?: string | null}) {
    const loading = useContext(ReportLoading);
    const label = useUserLabel();
    // an adjustment to billed is not a stack of its own: the bars are the rows, and each billed day's total is a tick over them
    const adjusted = !storage && points.some(point => point.name === ADJUSTMENT_LABEL);
    const tiers = storage ? measuredTierPoints(points) : points.filter(point => point.name !== ADJUSTMENT_LABEL);
    const unit = storageUnit(Math.max(0, ...tiers.map(point => point.value)));
    // colours follow the name (stable across charts and tabs); no two series in one chart share one
    const measured = tiers.map(point => ({...point, name: label(point.name), value: storage ? point.value / unit.scale : point.value}));
    const dates = measured.map(point => point.x).sort();
    const start = period?.start ?? dates[0], end = period?.end ?? dates.at(-1);
    // the legend names only what the chart draws: a series with nothing in it is left out
    const named = cappedSeries(measured, stableColors(measured.map(point => point.name)), !storage && start && end ? calendarDays(start, end) : undefined).filter(series => series.data.some(point => (point.y ?? 0) !== 0));
    // the two tiers are two lines: the SSD and capacity pool steps of the stone ramp sit side by side and read as one
    // colour, so the tiers take its lightest and a dark step (the backups shade) to stay apart in both themes
    const series = named.map(series => ({...series, ...(storage ? {color: series.title === 'SSD' ? 'var(--storage-ssd)' : 'var(--storage-backups)'} : {}), data: series.data.map(point => ({x: toDate(point.x), y: point.y}))}));
    const format = (value: number) => storage ? unit.format(value) : money(value, currency);
    const days = named[0]?.data.map(point => point.x) ?? [];
    const billed = adjusted ? billedDays(points, days, billedThrough) : null;
    const extra = billed ? [{title: ADJUSTMENT_LABEL, data: days.map(x => ({x, y: billed.adjustment.get(x) ?? null}))}, {title: 'Billed', data: days.map(x => ({x, y: billed.total.get(x) ?? null}))}] : [];
    const common = {xDomain: start && end ? [toDate(start), toDate(end)] : undefined, xScaleType: 'time' as const, yScaleType: 'linear' as const,
        xTitle: 'Date', yTitle: storage ? `Stored data (${unit.unit})` : `Cost (${currency})`, xTickFormatter: (value: Date) => dayLabel(value, start?.slice(0, 4) !== end?.slice(0, 4)), yTickFormatter: storage ? format : (value: number) => axisMoney(value, currency),
        height: 280, hideLegend: series.length < 2 && !billed, ariaLabel: title, statusType: loading && !points.length ? 'loading' as const : 'finished' as const, empty: loading ? null : <Box>{empty}</Box>};
    return <ChartPanel title={title} info={storage ? 'Shows dates with measurements for all displayed tiers.' : undefined} data={{...seriesTable([...named, ...extra]), format}}
        footer={billed ? 'Bars are the rows at the cluster-wide rate; the tick is what AWS billed that day.' : undefined}>{storage
        ? <LineChart {...common} height={200} yDomain={[0, niceMax(Math.max(1, ...measured.map(point => point.value)))]} series={series.map(series => ({...series, type: 'line', valueFormatter: format}))}/>
        : <BarChart {...common} stackedBars detailTotalFormatter={format} billedThrough={billedThrough ? toDate(billedThrough) : undefined}
            overlay={billed ? {title: 'Billed', data: days.filter(x => billed.total.has(x)).map(x => ({x: toDate(x), y: billed.total.get(x)!})), valueFormatter: format} : undefined}
            series={series.map(series => ({...series, type: 'bar', valueFormatter: format}))}/>}</ChartPanel>;
}
/** Each billed day's total (its rows plus its adjustment) and adjustment; days after billedThrough have no bill yet, so no entry. */
export function billedDays(points: NamedPoint[], days: string[], billedThrough?: string | null) {
    const total = new Map<string, number>(), adjustment = new Map<string, number>();
    for (const point of points) {
        if (billedThrough && point.x > billedThrough) continue;
        total.set(point.x, (total.get(point.x) ?? 0) + point.value);
        if (point.name === ADJUSTMENT_LABEL) adjustment.set(point.x, (adjustment.get(point.x) ?? 0) + point.value);
    }
    // a day with nothing in it gets no tick
    for (const day of [...total.keys()]) if (!days.includes(day) || Math.abs(total.get(day)!) < 0.005 && !adjustment.has(day)) total.delete(day);
    return {total, adjustment};
}
const sumBy = <T, >(rows: T[], key: (row: T) => string, value: (row: T) => number) => {
    const totals = new Map<string, number>();
    rows.forEach(row => totals.set(key(row), (totals.get(key(row)) ?? 0) + value(row)));
    return totals;
};
/**
 * Every day of the period, stacked by what the money paid for. Days after billed_through are
 * hatched: Cost Explorer hasn't billed them, so they aren't in any total. A click opens that day.
 */
export function DailySpend({insights, title = 'Daily spend', onDay, footer}: {insights: ReportingInsights; title?: string; onDay?: (day: string) => void; footer?: ReactNode}) {
    const loading = useContext(ReportLoading);
    const {period, currency} = insights;
    const days = calendarDays(period.start, period.end);
    const parts = [
        {title: 'Jobs', color: FACET_COLORS.jobs, totals: sumBy(insights.jobs.daily_by_project, row => row.date, row => Number(row.cost) || 0)},
        {title: 'Desktops', color: FACET_COLORS.desktops, totals: sumBy(insights.desktops.daily_top_users, row => row.date, row => Number(row.cost) || 0)},
        {title: 'Desktop disks', color: FACET_COLORS.desktop_disks, totals: sumBy((insights.daily_by_facet ?? []).filter(row => row.facet === 'desktop_disks'), row => row.date, row => Number(row.cost) || 0)},
        {title: 'Storage', color: FACET_COLORS.storage, totals: sumBy(insights.storage.daily_by_category ?? [], row => row.date, row => Number(row.cost) || 0)},
        {title: 'AI', color: FACET_COLORS.ai, totals: sumBy((insights.daily_by_facet ?? []).filter(row => row.facet === 'ai'), row => row.date, row => Number(row.cost) || 0)}
    ].filter(part => part.totals.size > 0);
    // the steadiest big series is the floor of the stack; the legend and table read in the same order, bottom first
    const named = steadyFirst(parts.map(part => ({title: part.title, color: part.color, data: days.map(day => ({x: day, y: part.totals.get(day) ?? 0}))})));
    const format = (value: number) => money(value, currency);
    const billed = insights.billed_through ?? undefined;
    const pending = billed ? days.filter(day => day > billed) : [];
    // pending days are in the totals as estimates (the hero says "≈ $X of it"), so the caption says the same
    const note = billed && pending.length ? `${pending.length === 1 ? dayLabel(toDate(pending[0])) : `${dayLabel(toDate(pending[0]))} to ${dayLabel(toDate(pending.at(-1)!))}`} ${pending.length === 1 ? 'is an estimate' : 'are estimates'} until AWS bills ${pending.length === 1 ? 'it' : 'them'}; included in the total, marked ≈.` : null;
    return <ChartPanel title={title} data={{...seriesTable(named), format}}
        footer={<>{note}{note && onDay ? ' ' : ''}{onDay && 'Select a bar to see that day.'}{footer}</>}>
        <BarChart series={named.map(series => ({...series, type: 'bar' as const, data: series.data.map(point => ({x: toDate(point.x), y: point.y})), valueFormatter: format}))}
            stackedBars xScaleType="time" xDomain={[toDate(period.start), toDate(period.end)]} xTickFormatter={value => dayLabel(value)} yTickFormatter={value => axisMoney(value, currency)}
            detailTotalFormatter={format} billedThrough={billed ? toDate(billed) : undefined} billedThroughLabel={billed ? `billed through ${dayLabel(toDate(billed))}` : undefined}
            onItemClick={onDay ? ({detail}) => onDay(detail.x.toISOString().slice(0, 10)) : undefined}
            height={260} ariaLabel={title} statusType={loading && !named.length ? 'loading' : 'finished'} empty={loading ? null : <Box>No costs in this period</Box>}/>
    </ChartPanel>;
}
export const STORAGE_SPLIT_NOTE = "Each person's share is their quota bytes over the total, applied to every line. Backups and transfer belong to everyone, so they're split the same way.";
/** The storage bill by what it paid for: SSD, capacity pool, backups, scratch, transfer. */
export function StorageByType({insights, title = 'Storage by type', share}: {insights: ReportingInsights; title?: string; share?: 'Your' | 'Their'}) {
    const rows = (insights.storage.by_category ?? []).map(row => ({...storageCategory(row.category), value: Number(row.cost) || 0})).filter(row => row.value > 0).sort((a, b) => b.value - a.value);
    if (!rows.length) return null;
    const total = rows.reduce((sum, row) => sum + row.value, 0);
    const format = (value: number) => wholeMoney(value, insights.currency);
    return <ChartPanel title={title} data={{columns: ['Type', `Cost (${insights.currency})`, 'Share'], rows: rows.map(row => [row.label, row.value, `${Math.round(row.value / total * 100)}%`]), format: value => money(value, insights.currency)}}
        footer={share ? `${share} share of each line is ${share.toLowerCase()} quota bytes over the total. ${STORAGE_SPLIT_NOTE.split('. ')[1]}` : STORAGE_SPLIT_NOTE}
        actions={<span className="mono costs-subtle">{format(total)}</span>}>
        <ShareBars label={title} rows={rows.map(row => ({name: row.label, detail: `${Math.round(row.value / total * 100)}%`, value: row.value, color: row.color}))} format={format}/>
    </ChartPanel>;
}
