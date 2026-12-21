// The Jobs, Desktops, Storage and AI views of both Costs tabs. Each is one large chart, one panel
// that switches between rankings, and the table to act on.
import {ReactNode, useEffect, useState} from 'react';
import {Alert, Badge, Box, Container, Header, Link, SegmentedControl, Select, Table, TableProps, usePhone} from '../../ui';
import {AppContext} from '../../common';
import {SharedStorageFileSystem} from '../../common/shared-storage-utils';
import {tileTitle} from '../home/filesystem-tiles';
import {GetMyCostsSummaryResult, MyCostsAiProject, MyCostsDesktopSession, MyCostsDisk, MyCostsJob, MyCostsStorageShare, UserCosts} from '../../client/data-model';
import {OrphanedItem, ReportingInsights} from '../../client/reporting-model';
import {CostBars, DailyChart, DesktopsTable, EfficiencyTiles, JobsTable, MetricTile, mergeJobs, StorageByType, TileRow, useUserLabel} from '../reporting/insights-components';
import InsightsTable from '../reporting/insights-table';
import {ADJUSTMENT_LABEL, billedAdjustment, bytes, columnHours, COMPUTE_NOTE, computeNote, date, hours, money, numeric, percent, STORAGE_EXCLUSIONS} from '../reporting/reporting-format';
import {Missing} from '../reporting/costs-ui';
import {basisMoney, dayRange, idleHours} from './costs-data';
import {listAllProjects} from '../hpc/hpc-utils';

/** project key to its title, as every other cost surface names a project; the projects a reader can see */
function useProjectTitles(wanted: boolean) {
    const [titles, setTitles] = useState<Map<string, string>>(new Map());
    useEffect(() => {
        if (!wanted) return;
        let active = true;
        const context = AppContext.get(), projects = context.client().projects();
        const keep = (list: {name?: string; title?: string}[]) => {if (active) setTitles(new Map(list.filter(item => item.name && item.title).map(item => [item.name!, item.title!])));};
        listAllProjects(projects).then(keep)
            .catch(() => projects.getUserProjects({username: context.auth().getUsername()}).then(result => keep(result.projects ?? [])))
            .catch(() => undefined);
        return () => {active = false;};
    }, [wanted]);
    return titles;
}

const SOURCE_WORDS: Record<string, string> = {jobs: 'job history', desktops: 'desktop records', desktop_history: 'desktop records', desktop_activity: 'desktop activity', storage: 'storage measurements', budgets: 'project budgets', projections: 'desktop and storage costs'};
// a person's report whose cluster-wide rate is still being worked out: its rows are at list price
const CLUSTER_RATE = 'cluster_rate';
export function ReportGaps({sources}: {sources: string[]}) {
    if (!sources.length) return null;
    const words = Array.from(new Set(sources.filter(source => source !== CLUSTER_RATE).map(source => SOURCE_WORDS[source] ?? 'some records')));
    const rate = sources.includes(CLUSTER_RATE) ? 'Job and desktop rows are at list price while the cluster-wide rate is worked out; Adjustment to billed still takes them to what was billed. Refresh in a minute for the final figures.' : '';
    return <Alert type="warning">{[words.length ? `We couldn't read ${words.join(', ')} just now, so this page may be missing data. Try again in a few minutes.` : '', rate].filter(Boolean).join(' ')}</Alert>;
}

const Note = ({children}: {children: ReactNode}) => <p className="costs-note">{children}</p>;
const num = (value?: number | null) => value == null ? <Missing/> : value.toLocaleString();

/** One ranked-bars panel, switched between dimensions: replaces a wall of same-sized charts. */
function SwitchBars({options, currency, color, idle}: {options: {id: string; text: string; title: string; description?: string; entity: string; rows: {name: string; cost: string; count: number | null; share_pct: number}[]; empty?: string; adjustment?: number | null}[]; currency: string; color?: string; idle?: ReactNode}) {
    const shown = options.filter(option => option.rows.some(row => Number(row.cost) > 0));
    const [picked, setPicked] = useState(shown[0]?.id ?? options[0]?.id);
    const phone = usePhone();
    const option = shown.find(item => item.id === picked) ?? shown[0] ?? options[0];
    if (!option) return null;
    // on a phone the choices are a menu, as in the breakdown panel: four segments don't fit a card's width
    const rank = shown.length < 2 ? null : phone
        ? <Select ariaLabel="Rank by" selectedOption={{value: option.id, label: option.text}} options={shown.map(item => ({value: item.id, label: item.text}))} onChange={({detail}) => setPicked(detail.selectedOption.value ?? option.id)}/>
        : <SegmentedControl label="Rank by" selectedId={option.id} options={shown.map(item => ({id: item.id, text: item.text}))} onChange={({detail}) => setPicked(detail.selectedId)}/>;
    return <CostBars title={option.title} description={option.description} rows={option.rows} currency={currency} entity={option.entity} empty={option.empty} color={color} adjustment={option.adjustment}
        actions={<>{idle}{rank}</>}/>;
}

// project totals hold job spend only, so this split says it is not part of them
const DESKTOP_PROJECT_NOTE = 'Split by the project each desktop was started in. Not counted in project totals, which hold job spend only.';

export interface ViewProps {
    insights: ReportingInsights;
    timezone: string;
    /** My costs, or All costs scoped to one person */
    personal?: boolean;
    scoped?: boolean;
    loading?: boolean;
    /** a personal summary (MyCosts.GetSummary / Costs.GetUserSummary): AI, desktop sessions, recent jobs */
    summary?: GetMyCostsSummaryResult | null;
}

export function JobsView({insights: data, timezone, personal = false, scoped = false, canOpenJobs = false, sort, onSort, queue, family, summary, clearHref, billedTo}: ViewProps & {
    canOpenJobs?: boolean; sort: 'cost' | 'wasted_core_hours'; onSort: (sort: 'cost' | 'wasted_core_hours') => void; queue?: string; family?: string; clearHref?: string;
    /** who the bill the adjustment reaches belongs to, when not a person */
    billedTo?: string;
}) {
    const currency = data.currency;
    const missing = data.unavailable ?? [];
    const jobsEmpty = missing.includes('jobs') ? "We couldn't read job history" : undefined;
    const familyOf = (type: string | null) => type?.split('.')[0] ?? '';
    const rows = mergeJobs(data.jobs).filter(job => (!queue || job.queue === queue) && (!family || familyOf(job.instance_type) === family));
    const filter = queue ? `Queue: ${queue}` : family ? `Instance family: ${family}` : '';
    // a person's rows are at the cluster's rate; this line takes them to what they were billed
    const adjustment = billedAdjustment(data.jobs.billed_adjustment);
    return <div className="costs-stack-l">
        <ReportGaps sources={missing}/>
        <Note>{computeNote(data.jobs.efficiency_cost ?? null, data.jobs.cost, currency, adjustment, billedTo ?? (personal ? 'you' : 'them'))}{data.jobs.unpriced ? ` ${data.jobs.unpriced.toLocaleString()} of ${data.jobs.count.toLocaleString()} jobs have no price and aren't in these totals.` : ''}</Note>
        <EfficiencyTiles jobs={data.jobs} currency={currency} weightedInfo/>
        <div className="costs-grid costs-grid--7-5">
            <DailyChart period={data.period} title="Daily job cost by project" billedThrough={data.billed_through} points={data.jobs.daily_by_project.map(row => ({name: row.project, x: row.date, value: Number(row.cost)}))} currency={currency} timezone={timezone} empty={jobsEmpty ?? 'No jobs finished in this period'}/>
            <SwitchBars currency={currency} color="var(--info)" options={[
                ...(!scoped ? [{id: 'user', text: 'User', title: 'Job cost by user', entity: 'User', rows: data.jobs.by_user ?? [], adjustment}] : []),
                {id: 'project', text: 'Project', title: 'Job cost by project', entity: 'Project', rows: data.jobs.by_project, empty: jobsEmpty, adjustment},
                {id: 'queue', text: 'Queue', title: 'Job cost by queue', entity: 'Queue', rows: data.jobs.by_queue, empty: jobsEmpty, adjustment},
                {id: 'family', text: 'Instance family', title: 'Job cost by instance family', entity: 'Instance family', rows: data.jobs.by_instance_family, empty: jobsEmpty, adjustment}
            ]}/>
        </div>
        <JobsTable title={`Top jobs finished ${dayRange(data.period.start, data.period.end)}`} rows={rows} currency={currency} timezone={timezone} personal={personal} canOpenJobs={canOpenJobs} total={data.jobs.count} sort={sort} onSort={onSort}
            filterNote={filter ? <>{filter} · this list only; the figures above cover every job.{clearHref && <> <Link href={clearHref}>Show every job</Link></>}</> : undefined}/>
        {summary?.jobs?.recent_jobs?.length ? <RecentJobs jobs={summary.jobs.recent_jobs} currency={summary.currency ?? currency} timezone={timezone} window={dayRange(data.period.start, data.period.end)}
            jobHref={personal || canOpenJobs ? id => `#/${personal ? 'home' : 'soca'}/completed-jobs?job_id=${encodeURIComponent(id)}` : undefined}/> : null}
        {unpricedNote(summary?.jobs?.unpriced_jobs, summary?.jobs?.job_count, 'jobs')}
    </div>;
}

/** Says how many rows a total leaves out because they could not be priced; unknown counts desktops deleted before usage history existed. */
export function unpricedNote(unpriced?: number, rowCount?: number, noun?: string, unknown?: number) {
    const rows = rowCount ?? 0, missing = unpriced ?? 0;
    const why = unknown ? `${unknown} deleted before usage history existed` : '';
    if (missing === 0 || (missing >= rows && !unknown)) return null;
    return <p className="costs-note">{missing >= rows ? `None of the ${noun} could be priced: ${why}.` : `${missing} of ${rows} ${noun} could not be priced and are not in this total${why ? ` (${why})` : ''}.`}</p>;
}

/** a state word as people say it: "stopped", "Stopped", "STOPPED" all read "Stopped" */
const stateWord = (state?: string | null) => state ? state.charAt(0).toUpperCase() + state.slice(1).toLowerCase().replace(/_/g, ' ') : <Missing/>;

function RecentJobs({jobs, currency, timezone, jobHref, window}: {jobs: MyCostsJob[]; currency: string; timezone: string; jobHref?: (id: string) => string; window: string}) {
    const titles = useProjectTitles(jobs.some(job => job.project));
    // newest first, whatever order the server sent
    const sorted = [...jobs].sort((a, b) => (b.end_time ?? '').localeCompare(a.end_time ?? ''));
    const columns: TableProps.ColumnDefinition<MyCostsJob>[] = [
        {id: 'name', header: 'Job', isRowHeader: true, cell: job => <span title={job.job_id}>{jobHref && job.job_id ? <Link href={jobHref(job.job_id)}>{job.name || job.job_id}</Link> : job.name || job.job_id}</span>},
        {id: 'cost', header: 'Cost', align: 'end', cell: job => <span className="mono">{job.cost_unavailable ? 'Price not available' : money(job.cost, currency)}</span>},
        {id: 'queue', header: 'Queue', cell: job => job.queue ?? <Missing/>},
        {id: 'project', header: 'Project', cell: job => job.project ? <span title={job.project}>{titles.get(job.project) ?? job.project}</span> : <Missing/>},
        {id: 'end_time', header: 'Finished', cell: job => job.end_time ? date(job.end_time, timezone, true) : <Missing/>}
    ];
    return <Table header={<Header variant="h2" counter={`(${jobs.length})`} description={`Finished ${window}`}>Most recent jobs</Header>} items={sorted} trackBy="job_id" columnDefinitions={columns} ariaLabels={{tableLabel: 'Most recent jobs'}}/>;
}

export function DesktopsView({insights: data, timezone, personal = false, scoped = false, canOpenDesktops = false, desktopEmpty, disks, summary, fallbackEstimate}: ViewProps & {
    canOpenDesktops?: boolean; desktopEmpty?: string; disks?: MyCostsDisk[] | null; fallbackEstimate?: boolean;
}) {
    const currency = data.currency;
    const missing = data.unavailable ?? [];
    const desktopsMissing = ['desktops', 'desktop_history', 'projections'].some(source => missing.includes(source)) ? "We couldn't read desktop costs" : desktopEmpty;
    // idle hours past running hours mean the two counts disagree: leave the idle figures out rather than show the impossible
    const idleCounted = idleHours(data.desktops);
    const idle = data.desktops.desktops_with_activity > 0 && idleCounted != null;
    const desktopsFrom = data.desktops.available_from && data.desktops.available_from > data.period.start ? data.desktops.available_from : null;
    const [measure, setMeasure] = useState<'cost' | 'idle'>('cost');
    const idleRanked = idle && Number(data.desktops.idle_cost) > 0;
    const byMeasure = measure === 'idle' && idleRanked;
    const adjustment = billedAdjustment(data.desktops.billed_adjustment);
    return <div className="costs-stack-l">
        <ReportGaps sources={missing}/>
        <Note>{COMPUTE_NOTE}{adjustment != null && data.desktops.cost != null ? ` Desktop project rows are estimates at one cluster-wide rate; ${ADJUSTMENT_LABEL} takes them to the ${money(data.desktops.cost, currency)} billed to ${personal ? 'you' : 'them'}.` : ''}</Note>
        {desktopsFrom && <Note>{`Desktop spend covers ${date(desktopsFrom, timezone)} onward. Earlier desktop costs aren't kept by day.`}</Note>}
        {!!data.desktops.missing_days && <Note>{`No desktop cost for ${data.desktops.missing_days === 1 ? 'one day' : `${data.desktops.missing_days} days`} in this period, so the total may be low.`}</Note>}
        <TileRow>
            {data.desktops.cost != null && <MetricTile title="Desktop spend" value={basisMoney(data.desktops.cost, currency, fallbackEstimate)} info={`Recorded desktop costs from stored daily costs for this period. ${COMPUTE_NOTE}`}/>}
            <MetricTile title="Desktop hours" value={data.desktops.hours == null ? null : hours(data.desktops.hours)} info="Estimated desktop hours from sessions overlapping this period."/>
            {idle && <MetricTile title="Idle hours" value={hours(idleCounted)} info={`Hours a desktop ran with nobody connected and CPU under the idle stop threshold, out of ${hours(data.desktops.checked_hours)} hours checked. Uses ${data.desktops.desktops_with_activity} of ${Math.max(data.desktops.count, data.desktops.desktops_with_activity)} desktops.`}/>}
            {idle && <MetricTile title="Cost of idle time" value={data.desktops.idle_cost == null ? null : basisMoney(data.desktops.idle_cost, currency, true)} info={`Idle hours multiplied by each desktop's hourly price. ${COMPUTE_NOTE}`}/>}
        </TileRow>
        <div className={scoped ? 'costs-stack-l' : 'costs-grid costs-grid--7-5'}>
            <DailyChart period={data.period} title={scoped ? 'Daily desktop cost' : 'Daily desktop cost by user'} points={data.desktops.daily_top_users.map(row => ({name: scoped ? 'Desktops' : row.user, x: row.date, value: Number(row.cost)}))} currency={currency} timezone={timezone} billedThrough={data.billed_through} empty={desktopsMissing ?? 'No desktop costs in this period'}/>
            <SwitchBars key={measure} currency={currency} color={byMeasure ? 'var(--warn)' : 'var(--info)'}
                idle={idleRanked && <SegmentedControl label="Measure" selectedId={measure} options={[{id: 'cost', text: 'Cost'}, {id: 'idle', text: 'Idle cost'}]} onChange={({detail}) => setMeasure(detail.selectedId as 'cost' | 'idle')}/>}
                options={[
                    ...(!scoped ? [{id: 'user', text: 'User', title: byMeasure ? 'Cost of idle time by user' : 'Desktop cost by user', entity: 'User', rows: (byMeasure ? data.desktops.idle_by_user : data.desktops.by_user) ?? []}] : []),
                    {id: 'project', text: 'Project', title: byMeasure ? "Cost of idle time by the desktop's project" : "Desktop cost by the desktop's project", description: DESKTOP_PROJECT_NOTE, entity: 'Project', rows: byMeasure ? data.desktops.idle_by_project : data.desktops.by_project, empty: desktopsMissing, adjustment: byMeasure ? null : adjustment}
                ]}/>
        </div>
        {idle && <section id="idle" tabIndex={-1} className="costs-anchor"><DesktopsTable rows={data.desktops.least_efficient} count={data.desktops.idle_desktops} currency={currency} personal={personal || scoped} canOpen={canOpenDesktops}/></section>}
        {disks && <DisksTable disks={disks} currency={currency} yours={personal} sessions={summary?.desktops?.sessions}/>}
        {summary?.desktops?.sessions?.length ? <SessionsTable sessions={summary.desktops.sessions} currency={summary.currency ?? currency}/> : null}
        {unpricedNote(summary?.desktops?.unpriced_sessions, summary?.desktops?.session_count, 'sessions', summary?.desktops?.usage_unknown_sessions)}
    </div>;
}

function DisksTable({disks, currency, yours, sessions}: {disks: MyCostsDisk[]; currency: string; yours: boolean; sessions?: MyCostsDesktopSession[]}) {
    const amount = (disk: MyCostsDisk) => disk.amount ?? disk.cost;
    // a desktop's state as Desktop sessions says it ("Resuming", "Error"), not the instance's coarser running or stopped
    const sessionState = new Map((sessions ?? []).map(session => [session.name, session.state]));
    const columns: TableProps.ColumnDefinition<MyCostsDisk>[] = [
        {id: 'desktop', header: 'Desktop', isRowHeader: true, cell: disk => <span title={disk.volume_id}>{disk.desktop}</span>},
        {id: 'cost', header: 'Cost this month', align: 'end', cell: disk => <span className="mono">{amount(disk) == null ? <Missing/> : basisMoney(amount(disk), currency, true)}</span>},
        {id: 'size', header: 'Size', align: 'end', cell: disk => <span className="mono">{disk.size_gb.toLocaleString()} GB</span>},
        {id: 'type', header: 'Volume type', cell: disk => disk.volume_type},
        {id: 'state', header: 'Desktop state', cell: disk => stateWord(sessionState.get(disk.desktop) ?? disk.state)},
        {id: 'rate', header: 'Rate', align: 'end', cell: disk => <span className="mono">{disk.gb_month_rate == null ? <Missing/> : `${money(disk.gb_month_rate, currency)}/GB-month`}</span>}
    ];
    return <section id="disks" tabIndex={-1} className="costs-anchor">
        <Table header={<Header variant="h2" counter={`(${disks.length})`} description={`Every disk of ${yours ? 'your' : 'their'} desktops is billed while it exists, running or not. Amounts are list-price estimates.`}>Desktop disks</Header>}
            items={disks} trackBy="volume_id" columnDefinitions={columns} ariaLabels={{tableLabel: 'Desktop disks'}} empty={<Box>No desktop disks this month.</Box>}/>
    </section>;
}

function SessionsTable({sessions, currency}: {sessions: MyCostsDesktopSession[]; currency: string}) {
    const columns: TableProps.ColumnDefinition<MyCostsDesktopSession>[] = [
        {id: 'name', header: 'Session', isRowHeader: true, cell: session => session.name},
        {id: 'cost', header: 'Cost', align: 'end', cell: session => <span className="mono">{session.usage_unknown ? 'Not priced' : session.price_unavailable ? 'Price not available' : money(session.cost, currency)}</span>},
        {id: 'hours', header: 'Hours', align: 'end', cell: session => <span className="mono">{session.usage_unknown ? 'Unknown' : `${columnHours(session.hours)}${session.stop_time_estimated ? ' (estimated)' : ''}`}</span>},
        {id: 'instance_type', header: 'Instance type', cell: session => session.instance_type},
        {id: 'state', header: 'State', cell: session => stateWord(session.state)}
    ];
    return <Table header={<Header variant="h2" counter={`(${sessions.length})`}>Desktop sessions</Header>} items={sessions} trackBy="idea_session_id" columnDefinitions={columns} ariaLabels={{tableLabel: 'Desktop sessions'}}/>;
}

export interface StorageStatus {listing: {storage_unavailable?: boolean; storage_disabled?: boolean; storage_data_available?: boolean; storage_configuration_status?: string | null; storage_configuration_reason?: string; storage_metrics_provider?: string; storage_has_efs?: boolean}; admin: boolean}
const SETUP = '#/cluster/settings/cost-collection?key=cluster-manager.metrics.storage.enabled';
/** Whether storage costs are being collected, moved here from the old by-user page. Only administrators get the setup steps. */
export function StorageCollection({listing, admin}: StorageStatus) {
    if (listing.storage_unavailable) return <Alert type="warning" header="Storage costs could not be loaded">Storage costs could not be loaded. Try again.</Alert>;
    if (!listing.storage_disabled && listing.storage_data_available === false) return <Alert type="info" header="Storage costs are pending">Storage collection is enabled. Costs will appear after usage is collected and the cost data is refreshed.</Alert>;
    if (!listing.storage_disabled) return null;
    if (listing.storage_configuration_status === 'unsupported') return <Alert type="warning" header="Storage costs are not enabled">Storage metrics require CloudWatch or DogStatsD. The configured provider is {listing.storage_metrics_provider || 'not set'}.</Alert>;
    if (listing.storage_configuration_reason === 'no_ontap' || listing.storage_configuration_reason === 'efs_only') return <Alert type="info" header="ONTAP storage metrics are unavailable">
        No ONTAP file systems are attached, so ONTAP quota metrics are unavailable here.{listing.storage_has_efs && ' EFS storage continues to use the measured-storage cost path in user cost details.'}
    </Alert>;
    const credentials = listing.storage_configuration_reason === 'missing_credentials';
    const link = admin ? <Link href={SETUP}>Set up storage costs</Link> : null;
    return <Alert type={credentials ? 'warning' : 'info'} header={credentials ? 'Complete storage cost setup' : 'Storage costs are not enabled'} action={link}>
        {credentials ? 'Set the metrics username and password secret ARN for each ONTAP file system.' : 'Enable storage metrics and configure ONTAP credentials to collect storage usage for cost estimates.'}
        {admin && <ol className="costs-steps">
            <li>Open Settings, Costs, and turn on storage metrics.</li>
            <li>For each ONTAP file system, set the metrics user and the ARN of the secret that holds its password.</li>
            <li>Wait for the next collection; storage costs appear after the cost data refreshes.</li>
        </ol>}
        {!admin && ' Ask a cluster administrator to set it up.'}
    </Alert>;
}

export function StorageView({insights: data, timezone, personal = false, scoped = false, shares, extra, status, fallbackEstimate}: ViewProps & {shares?: MyCostsStorageShare[] | null; extra?: ReactNode; status?: ReactNode; fallbackEstimate?: boolean}) {
    const currency = data.currency;
    const missing = data.unavailable ?? [];
    const label = useUserLabel();
    const users = (data.storage.by_user ?? []).filter(row => row.bytes > 0);
    const attributed = users.reduce((sum, row) => sum + row.bytes, 0);
    const attributedCost = users.reduce((sum, row) => sum + (numeric(row.cost) ?? 0), 0);
    const unattributed = data.storage.used_bytes != null ? data.storage.used_bytes - attributed : 0;
    const unattributedCost = numeric(data.storage.cost) != null ? numeric(data.storage.cost)! - attributedCost : null;
    // the rows add up to the tiles: what no quota names is a row of its own
    const userRows = [...users.map(row => ({...row, unattributed: false})),
        ...(unattributed > 0 ? [{name: 'Unattributed', bytes: unattributed, cost: unattributedCost != null && unattributedCost > 0 ? String(unattributedCost) : null, unattributed: true}] : [])];
    const orphaned = data.storage.orphaned;
    return <div className="costs-stack-l">
        <ReportGaps sources={missing}/>
        {status}
        <Note>{STORAGE_EXCLUSIONS}</Note>
        {scoped && data.storage.cost == null && data.storage.used_bytes == null && !missing.length && <Note>No storage measured for {personal ? 'you' : 'this person'} in this period.</Note>}
        <TileRow>
            {data.storage.cost != null && <MetricTile title="Storage spend" value={basisMoney(data.storage.cost, currency, fallbackEstimate)} info={`Storage cost based on measured use. ${STORAGE_EXCLUSIONS}`}/>}
            <MetricTile title="Stored data" value={data.storage.used_bytes == null ? null : bytes(data.storage.used_bytes)} info={`Stored data on the last day measured in this period${data.period.end ? ` (up to ${date(data.period.end, timezone)})` : ''}, every tier together: the last day of Storage by tier.`}/>
        </TileRow>
        <div className={scoped ? 'costs-stack-l' : 'costs-grid costs-grid--5-7'} id="by-type">
            <StorageByType insights={data} share={scoped ? personal ? 'Your' : 'Their' : undefined}/>
            {!scoped && <CostBars title="Users by stored data" rows={users.slice(0, 15).map(row => ({name: row.name, cost: String(row.bytes / 2 ** 30), count: null, share_pct: 0}))} currency={currency} entity="User" storage color="var(--series-3)"/>}
        </div>
        {personal && shares && shares.length > 0 && <SharesTable shares={shares} currency={currency}/>}
        {!scoped && <InsightsTable title="Storage by user" tableId="storage-users" rows={userRows} defaultSort="bytes" empty="No storage measurements in this period" columns={[
            {id: 'name', label: 'User', header: 'User', isRowHeader: true, value: row => row.unattributed ? 'Unattributed' : label(row.name), cell: row => row.unattributed ? <span title="Stored data no user quota accounts for: shared folders, snapshots and file system overhead.">Unattributed</span> : <span title={row.name}>{label(row.name)}</span>},
            {id: 'bytes', label: 'Stored data', header: 'Stored data', value: row => row.bytes, cell: row => bytes(row.bytes)},
            {id: 'cost', label: 'Cost', header: 'Cost', value: row => numeric(row.cost), cell: row => row.cost == null ? <Missing/> : money(row.cost, currency)}
        ]}/>}
        {!scoped && <DailyChart period={data.period} title="Storage by tier" points={data.storage.tier_daily.map(row => ({name: row.tier === 'ssd' ? 'SSD' : 'Capacity pool', x: row.date, value: row.bytes / 2 ** 30}))} currency={currency} timezone={timezone} storage empty="No storage measurements in this period"/>}
        {!scoped && orphaned && orphaned.items.length > 0 && <OrphanedTable items={orphaned.items} currency={currency}/>}
        {extra}
    </div>;
}

/** file system id to the name the Files page shows ("Shared apps"), from the cluster's shared-storage settings */
function useFilesystemTitles() {
    const [titles, setTitles] = useState<Map<string, string>>(new Map());
    useEffect(() => {
        let active = true;
        AppContext.get().getClusterSettingsService().getSharedStorageSettings().then((settings: any) => {
            if (!active) return;
            const next = new Map<string, string>();
            Object.keys(settings ?? {}).filter(key => settings[key]?.provider).forEach(key => {
                const fs = new SharedStorageFileSystem(key, settings[key]), id = fs.getFileSystemId();
                if (id && !next.has(id)) next.set(id, tileTitle(fs.getTitle()));
            });
            setTitles(next);
        }).catch(() => undefined);
        return () => {active = false;};
    }, []);
    return titles;
}

function SharesTable({shares, currency}: {shares: MyCostsStorageShare[]; currency: string}) {
    const titles = useFilesystemTitles();
    const columns: TableProps.ColumnDefinition<MyCostsStorageShare>[] = [
        {id: 'filesystem', header: 'File system', isRowHeader: true, cell: share => <span title={share.filesystem}>{titles.get(share.filesystem) ?? share.filesystem}</span>},
        {id: 'used', header: 'You use', align: 'end', cell: share => <span className="mono">{share.used_bytes == null ? <Missing/> : bytes(share.used_bytes)}</span>},
        {id: 'share', header: 'Your share', align: 'end', cell: share => <span className="mono">{share.share == null ? <Missing/> : percent(share.share * 100)}</span>},
        // a file system's whole bill: more than its line in Storage by type, which splits the bill by what it paid for
        {id: 'cost', header: 'Cost this month, incl. backups and transfer', align: 'end', cell: share => <span className="mono">{(share.amount ?? share.cost) == null ? <Missing/> : basisMoney(share.amount ?? share.cost, currency, true)}</span>}
    ];
    return <Table header={<Header variant="h2" description="Your quota bytes over each file system's total, applied to its bill.">Your share of each file system</Header>}
        items={shares} trackBy="filesystem" columnDefinitions={columns} ariaLabels={{tableLabel: 'Your share of each file system'}}/>;
}

function OrphanedTable({items, currency}: {items: OrphanedItem[]; currency: string}) {
    const label = useUserLabel();
    const columns: TableProps.ColumnDefinition<OrphanedItem>[] = [
        {id: 'name', header: 'Item', isRowHeader: true, cell: item => item.name},
        {id: 'cost', header: 'Cost', align: 'end', cell: item => <span className="mono">{item.cost == null ? <Missing/> : basisMoney(item.cost, currency, true)}</span>},
        {id: 'kind', header: 'Kind', cell: item => item.kind === 'desktop_disk' ? 'Disk of a deleted desktop' : 'Data of a removed account'},
        {id: 'owner', header: 'Owner', cell: item => item.owner ? label(item.owner) : <Missing/>},
        {id: 'bytes', header: 'Size', align: 'end', cell: item => <span className="mono">{item.bytes == null ? <Missing/> : bytes(item.bytes)}</span>}
    ];
    return <section id="orphaned" tabIndex={-1} className="costs-anchor">
        <Table header={<Header variant="h2" counter={`(${items.length})`} description="Paid for, with nobody left to use it. Delete what isn't needed, or move it to someone who is." actions={<Badge>Estimate</Badge>}>Orphaned storage</Header>}
            items={items} trackBy={item => `${item.kind}:${item.name}`} columnDefinitions={columns} ariaLabels={{tableLabel: 'Orphaned storage'}}/>
    </section>;
}

interface AiRow {id: string; label: string; invocations: number; input_tokens?: number; output_tokens?: number; total_tokens: number; cost?: number; unavailable?: boolean; children?: AiRow[]}
const sumOf = (values?: (number | undefined)[]) => values?.some(value => value != null) ? values.reduce<number>((total, value) => total + (value ?? 0), 0) : undefined;
const byCost = (a: AiRow, b: AiRow) => (b.cost ?? 0) - (a.cost ?? 0) || b.invocations - a.invocations;
/** projects and their models, highest cost first */
export function aiRows(projects: MyCostsAiProject[]): AiRow[] {
    return projects.map(project => ({id: project.project_id ?? project.project_name ?? '', label: project.project_title ?? project.project_name ?? 'No project',
        invocations: project.invocations ?? 0, input_tokens: project.input_tokens, output_tokens: project.output_tokens, total_tokens: project.total_tokens ?? 0, cost: project.cost, unavailable: project.cost_unavailable,
        children: (project.by_model ?? []).map(model => ({id: `${project.project_id}/${model.model_id}`, label: model.model_id ?? '', invocations: model.invocations ?? 0,
            input_tokens: model.input_tokens, output_tokens: model.output_tokens, total_tokens: model.total_tokens ?? 0, cost: model.cost, unavailable: project.cost_unavailable})).sort(byCost)})).sort(byCost);
}

/** AI: spend, requests and tokens, then by user (All costs) or by project and model (one person). */
export function AiView({summary, users, currency, periodNote, error, loading, people, overview}: {
    summary?: GetMyCostsSummaryResult | null; users?: UserCosts[] | null; currency: string; periodNote?: string | null; error?: string; loading?: boolean; people?: (name: string) => string;
    /** the AI figure the overview's tile shows for the same period and scope */
    overview?: number | null;
}) {
    const [expanded, setExpanded] = useState<AiRow[]>([]);
    const label = useUserLabel();
    const ai = summary?.ai;
    const byUser = (users ?? []).filter(user => (user.ai_requests ?? 0) > 0 || (user.ai_tokens ?? 0) > 0 || (user.ai_cost ?? 0) > 0)
        .sort((a, b) => (b.ai_cost ?? 0) - (a.ai_cost ?? 0) || (b.ai_requests ?? 0) - (a.ai_requests ?? 0));
    // the tiles and the total row are the sum of the rows listed, rounded once, so the table adds up to the tile
    const projects = ai?.projects ?? [];
    const total = ai ? (projects.length ? {cost: sumOf(projects.map(project => project.cost)), requests: sumOf(projects.map(project => project.invocations)) ?? 0, tokens: sumOf(projects.map(project => project.total_tokens)) ?? 0}
            : {cost: ai.cost, requests: ai.invocations, tokens: ai.total_tokens})
        : {cost: byUser.reduce((sum, user) => sum + (user.ai_cost ?? 0), 0), requests: byUser.reduce((sum, user) => sum + (user.ai_requests ?? 0), 0), tokens: byUser.reduce((sum, user) => sum + (user.ai_tokens ?? 0), 0)};
    // rows rounded to the cent can sum a few cents off the overview's figure, enough to print $454 here and $455 there:
    // within that rounding the total is the overview's, so the tile, the total row and the overview read alike
    const rowCount = Math.max(1, projects.length || byUser.length);
    if (overview != null && total.cost != null && Math.abs(total.cost - overview) <= 0.005 * rowCount + 0.005) total.cost = overview;
    const mono = (node: ReactNode) => <span className="mono">{node}</span>;
    return <div className="costs-stack-l">
        {periodNote && <Note>{periodNote}</Note>}
        {error && <Alert type="error">{error}</Alert>}
        {ai?.is_unavailable && <Alert type="warning">We couldn't read the Bedrock usage just now, so AI figures may be missing.</Alert>}
        <TileRow>
            <MetricTile title="AI spend" value={loading ? null : basisMoney(total.cost, currency, true)} info="Bedrock tokens IDEA attributed to projects, at list prices."/>
            <MetricTile title="Requests" value={loading ? null : (total.requests ?? 0).toLocaleString()} info="Model invocations in projects."/>
            <MetricTile title="Tokens" value={loading ? null : (total.tokens ?? 0).toLocaleString()} info="Input and output tokens together."/>
        </TileRow>
        {users !== undefined && !summary && <Table<UserCosts> header={<Header variant="h2" counter={`(${byUser.length})`} description="Highest cost first.">AI by user</Header>} items={byUser} trackBy={user => user.username ?? ''} loading={loading} loadingText="Loading AI usage"
            totalItem={byUser.length > 1 ? {username: '!total', ai_cost: total.cost, ai_requests: total.requests, ai_tokens: total.tokens} as UserCosts : undefined}
            ariaLabels={{tableLabel: 'AI by user'}} empty={<Box>No AI usage in this period.</Box>} columnDefinitions={[
                {id: 'user', header: 'User', isRowHeader: true, cell: user => {if (user.username === '!total') return 'Total'; const href = people?.(user.username ?? ''); return href ? <Link href={href}>{label(user.username ?? '')}</Link> : label(user.username ?? '');}},
                {id: 'cost', header: 'Cost', align: 'end', cell: user => mono(user.ai_cost_unavailable ? 'Not available' : basisMoney(user.ai_cost, currency, true))},
                {id: 'requests', header: 'Requests', align: 'end', cell: user => mono(num(user.ai_requests))},
                {id: 'tokens', header: 'Tokens', align: 'end', cell: user => mono(num(user.ai_tokens))}
            ]}/>}
        {summary && <Table<AiRow> header={<Header variant="h2" description="Highest cost first.">AI by project and model</Header>} items={aiRows(ai?.projects ?? [])} trackBy="id" loading={loading} loadingText="Loading AI usage"
            totalItem={(ai?.projects?.length ?? 0) > 1 ? {id: '!total', label: 'Total', invocations: total.requests ?? 0, total_tokens: total.tokens ?? 0, cost: total.cost ?? undefined,
                input_tokens: sumOf(ai?.projects?.map(project => project.input_tokens)), output_tokens: sumOf(ai?.projects?.map(project => project.output_tokens))} : undefined}
            ariaLabels={{tableLabel: 'AI by project and model', expandButtonLabel: row => `Show models for ${row.label}`, collapseButtonLabel: row => `Hide models for ${row.label}`}}
            expandableRows={{getItemChildren: row => row.children ?? [], isItemExpandable: row => (row.children?.length ?? 0) > 0, expandedItems: expanded,
                onExpandableItemToggle: ({detail}) => setExpanded(rows => detail.expanded ? [...rows.filter(row => row.id !== detail.item.id), detail.item] : rows.filter(row => row.id !== detail.item.id))}}
            empty={<Box>No AI usage in this period.</Box>} columnDefinitions={[
                {id: 'label', header: 'Project / model', isRowHeader: true, cell: row => row.label},
                {id: 'cost', header: 'Cost', align: 'end', cell: row => mono(row.unavailable ? 'Not available' : basisMoney(row.cost, currency, true))},
                {id: 'requests', header: 'Requests', align: 'end', cell: row => mono(row.invocations.toLocaleString())},
                {id: 'input', header: 'Input tokens', align: 'end', cell: row => mono(num(row.input_tokens))},
                {id: 'output', header: 'Output tokens', align: 'end', cell: row => mono(num(row.output_tokens))}
            ]}/>}
    </div>;
}
