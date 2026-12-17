// All costs: the platform for operations and finance leads. The first screen answers four
// questions: are we on budget, who or what drives spend, what changed, and where is the waste.
import {useEffect, useMemo, useRef, useState} from 'react';
import {Alert, Button, CollectionPreferencesProps, EmptyState, FormField, Link, SegmentedControl, Select, StatusIndicator, useMedia} from '../../ui';
import {AppContext} from '../../common';
import {hasAccess} from '../../navigation/task-navigation';
import {GetMyCostsResult, GetMyCostsSummaryResult, ListUserCostsResult, Project} from '../../client/data-model';
import {listAllProjects} from '../hpc/hpc-utils';
import {ReportingColumn, ReportingInsights, ReportingRow, ReportingRows, ReportingSummary} from '../../client/reporting-model';
import {downloadCsv} from '../../common/csv';
import {chartCsv} from '../reporting/costs-ui';
import ReportingTable, {DEFAULT_COLUMNS, REPORTING_COLUMNS} from '../reporting/reporting-table';
import {readPreferences, ReportLoading, savePreferences} from '../reporting/insights-table';
import {DailySpend, StorageByType, UserLabels} from '../reporting/insights-components';
import {datesPicked, validateReportingPeriod} from '../reporting/reporting-period-picker';
import {previousRange} from '../reporting/costs-math';
import {useFlow} from './costs-flow';
import {billedAdjustment, COMPUTE_NOTE, money, numeric, partsLine, percent, STORAGE_EXCLUSIONS, storageCategory, updated} from '../reporting/reporting-format';
import {CostsCrumb, CostsToolbar, ViewNav} from './costs-chrome';
import {SpendHero} from './costs-hero';
import {BreakdownPanel, BreakdownRow, Briefing, BudgetBurn, BudgetsTable, MixPart, ScopeChip, SpendMix, TopMovers, WastePanel} from './costs-panels';
import {anchoredDaily, basisMoney, dayRecord, budgetKey, budgetStatus, rowsBase, shareOf, budgetRollup, burnLine, delta, FACET_ORDER, FacetAmounts, insightDaily, monthDaily, monthLabel, monthPace, movers, paceText, pendingText, personalWaste, shortDay, waste, wholeMonth} from './costs-data';
import {COSTS_VIEWS, useCostsQuery} from './costs-query';
import {AiView, DesktopsView, JobsView, ReportGaps, StorageCollection, StorageView} from './costs-views';
import {monthFacets} from './my-costs-view';

type Snapshot = {key: string; data: ReportingSummary; insights: ReportingInsights};
const rowFacets = (row?: ReportingRow): FacetAmounts | null => row ? Object.fromEntries(FACET_ORDER.map(facet => [facet.key, numeric(row.spend_by_facet[facet.key])])) as FacetAmounts : null;
const PAGE = 200;

/**
 * The project a link names: its id, or (old links and bookmarks) its name or title. Null when no
 * project matches, so the page says so instead of drawing an empty scope beside real budgets.
 */
export function resolveProject(projects: Project[], param: string): Project | null {
    const wanted = param.trim().toLowerCase();
    return projects.find(project => project.project_id === param)
        ?? projects.find(project => project.name?.toLowerCase() === wanted)
        ?? projects.find(project => project.title?.toLowerCase() === wanted) ?? null;
}

export function AllCostsView() {
    const context = AppContext.get();
    const client = context.reporting();
    const costsClient = context.client().myCosts();
    const q = useCostsQuery();
    const {period, periodKey} = q;
    const username = q.user;
    // the signed-in person looking at their own scope reads "your", not "their"
    const self = !!username && username === context.auth().getUsername();
    // a project link can name the project; the reports are keyed by its id, so resolve it first and put the id in the URL
    const [projectIndex, setProjectIndex] = useState<Project[] | 'failed'>();
    useEffect(() => {
        if (!q.project || projectIndex) return;
        let current = true;
        listAllProjects(context.client().projects()).then(list => {if (current) setProjectIndex(list);}).catch(() => {if (current) setProjectIndex('failed');});
        return () => {current = false;};
    }, [q.project, projectIndex]);
    const projectMatch = q.project && Array.isArray(projectIndex) ? resolveProject(projectIndex, q.project) : undefined;
    // the project list couldn't be read: the param is used as given (it is an id on every link the portal makes)
    const project = !q.project ? '' : projectIndex === 'failed' ? q.project : projectMatch?.project_id === q.project ? q.project : '';
    const projectPending = !!q.project && !project;
    const projectMissing = !!q.project && Array.isArray(projectIndex) && !projectMatch;
    useEffect(() => {if (projectMatch?.project_id && projectMatch.project_id !== q.project) q.update({project: projectMatch.project_id}, true);}, [projectMatch?.project_id, q.project]);
    // one person or project has no breakdown of its own: an old bookmark lands on its overview
    const view = q.view === 'breakdown' && (username || project) ? 'overview' : q.view;
    const wide = useMedia('(min-width: 1024px)');
    const flow = useFlow<HTMLDivElement>(wide);
    const tableVisible = view === 'breakdown';
    const table = q.by === 'project' ? 'project' : 'user';
    // the table has a user and a project form only: a queue or storage-type link says so in the URL too
    // and the page says where that split lives instead of silently showing users
    const [askedBy, setAskedBy] = useState('');
    useEffect(() => {
        if (!tableVisible || !q.by || q.by === table) return;
        // spend by storage type is the Storage view's split: go there instead of apologising on a table by user
        if (q.by === 'storage_type') {q.update({view: 'storage', by: null}, true); return;}
        setAskedBy(q.by); q.update({by: table}, true);
    }, [tableVisible, q.by, table]);
    const sortBy = (!tableVisible ? 'spend_total' : REPORTING_COLUMNS.find(column => column.id === q.query.get('sort_by'))?.id ?? 'spend_total') as ReportingColumn;
    const descending = !tableVisible || q.query.get('descending') !== 'false';
    const [snapshot, setSnapshot] = useState<Snapshot>();
    const [summaryBusy, setSummaryBusy] = useState(false);
    const [summaryError, setSummaryError] = useState('');
    const [rowError, setRowError] = useState('');
    const [exportStatus, setExportStatus] = useState('');
    const [exportError, setExportError] = useState('');
    const [exportBusy, setExportBusy] = useState(false);
    const [expiredId, setExpiredId] = useState('');
    const [reload, setReload] = useState(0);
    const reloadedSnapshots = useRef(new Set<string>());
    const requestKey = JSON.stringify([periodKey, username, project, reload]);
    const [retryRows, setRetryRows] = useState(0);
    const [pageSize, setPageSize] = useState(25);
    const [columns, setColumns] = useState<CollectionPreferencesProps.ContentDisplayItem[]>(DEFAULT_COLUMNS);
    useEffect(() => {
        const saved = readPreferences(`reporting.breakdown.${table}`, {pageSize: 25, columns: DEFAULT_COLUMNS});
        setPageSize(saved.pageSize); setColumns(saved.columns);
    }, [table]);
    const summary = snapshot?.key === requestKey && !summaryError ? snapshot.data : undefined;
    const insights = summary ? snapshot?.insights : undefined;
    const [timezone, setTimezone] = useState<string>();
    const validation = validateReportingPeriod(period, timezone);
    const expired = !!summary && expiredId === summary.snapshot_id;
    const rowKey = JSON.stringify([requestKey, summary?.snapshot_id, table, sortBy, descending, pageSize]);
    const [paging, setPaging] = useState<{key: string; page: number; cursors: (string | undefined)[]}>({key: '', page: 1, cursors: [undefined]});
    const page = paging.key === rowKey ? paging.page : 1;
    const cursor = paging.key === rowKey ? paging.cursors[page - 1] : undefined;
    const [rows, setRows] = useState<{key: string; page: number; data: ReportingRows}>();
    const [rowsBusy, setRowsBusy] = useState(false);
    const data = rows?.key === rowKey && rows.page === page && !rowsBusy && !rowError ? rows.data : undefined;
    const selectionKey = JSON.stringify([periodKey, rowKey, columns]);
    const activeSelection = useRef(selectionKey);
    activeSelection.current = selectionKey;
    const mounted = useRef(true);
    useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);

    function errorText(error: unknown, snapshotId?: string): string {
        const result = error as {errorCode?: string};
        if (result.errorCode === 'REPORT_SNAPSHOT_EXPIRED' || result.errorCode === 'REPORT_EXPIRED' || result.errorCode === 'REPORT_SNAPSHOT_NOT_FOUND') {
            if (snapshotId && !reloadedSnapshots.current.has(snapshotId)) {
                reloadedSnapshots.current.add(snapshotId);
                setExpiredId(snapshotId); setReload(value => value + 1); return '';
            }
            return 'The report is no longer available. Refresh to try again.';
        }
        if (result.errorCode === 'UNAUTHORIZED_ACCESS') return 'Reporting access was denied. Ask your administrator for access.';
        if (result.errorCode === 'REPORT_TOO_LARGE') return 'The report is too large to load. Choose a shorter period and try again.';
        if (result.errorCode === 'REPORT_TIMEOUT') return 'The report took too long to load. Choose a shorter period and try again.';
        return "Couldn't load the report. Check your connection and try again.";
    }

    // the snapshot and the insights for the period, scoped to one person or project when asked
    useEffect(() => {
        if (validation || projectPending) {setSummaryBusy(false); return;}
        let current = true;
        setSummaryBusy(true); setSummaryError(''); setRowError(''); setExportError('');
        const scope = {...(username ? {username} : {}), ...(project ? {project} : {})};
        Promise.all([client.getSummary(JSON.parse(periodKey)), client.getInsights({...JSON.parse(periodKey), ...scope})]).then(([result, insights]) => {
            if (!current) return;
            setExpiredId(''); setTimezone(result.timezone);
            setSnapshot({key: requestKey, data: result, insights});
        }).catch(error => {if (current) setSummaryError(errorText(error));})
            .finally(() => {if (current) setSummaryBusy(false);});
        return () => {current = false;};
    }, [client, periodKey, username, project, projectPending, reload, validation]);

    // the breakdown table: server sorted and paged
    useEffect(() => {
        if (!summary || !tableVisible || expired || validation) {setRowsBusy(false); return;}
        let current = true;
        setRowsBusy(true); setRowError('');
        client.listRows({snapshot_id: summary.snapshot_id, table, sort_by: sortBy, descending, ...(username ? {username} : {}), ...(project && table === 'project' ? {project} : {}), paginator: {page_size: pageSize, ...(cursor ? {cursor} : {})}}).then(result => {
            if (!current || !result) return;
            setRows({key: rowKey, page, data: result});
            setPaging(previous => {
                const cursors = previous.key === rowKey ? [...previous.cursors] : [undefined];
                cursors[page] = result.paginator.cursor ?? undefined;
                return {key: rowKey, page, cursors};
            });
        }).catch(error => {if (current) setRowError(errorText(error, summary.snapshot_id));})
            .finally(() => {if (current) setRowsBusy(false);});
        return () => {current = false;};
    }, [client, summary, tableVisible, table, expired, validation, rowKey, page, cursor, retryRows]);

    // shortcut: movers read the top 200 per period, so a change smaller than both 200th values can be missed; add a server movers field if clusters pass ~500 active users
    const range = summary ? previousRange(summary.period.period, summary.period.start_date, summary.period.end_date) : null;
    type Lists = {user: ReportingRow[]; project: ReportingRow[]; scope?: ReportingRow};
    const [lists, setLists] = useState<{key: string; now?: Lists; before?: Lists & {total?: ReportingRow; insights?: ReportingInsights}; error?: string; beforeError?: string}>();
    const [retryBefore, setRetryBefore] = useState(0);
    const listKey = summary && !expired ? JSON.stringify([summary.snapshot_id, username, project]) : '';
    // one person's or project's own row, read with the server's filter
    const scopeRow = (snapshot_id: string) => !username && !project ? Promise.resolve(undefined)
        : client.listRows({snapshot_id, table: username ? 'user' : 'project', ...(username ? {username} : {project}), sort_by: 'spend_total', descending: true, paginator: {page_size: 1}}).then(result => result.listing[0]);
    useEffect(() => {
        if (!listKey || !summary) return;
        let current = true;
        const list = (snapshot_id: string, kind: 'user' | 'project') => client.listRows({snapshot_id, table: kind, sort_by: 'spend_total', descending: true, paginator: {page_size: PAGE}}).then(result => result.listing);
        Promise.all([list(summary.snapshot_id, 'user'), list(summary.snapshot_id, 'project'), scopeRow(summary.snapshot_id)])
            .then(([user, project, scope]) => {if (current) setLists(previous => ({...(previous?.key === listKey ? previous : {}), key: listKey, now: {user, project, scope}}));})
            .catch(error => {if (current) setLists(previous => ({...(previous?.key === listKey ? previous : {}), key: listKey, error: errorText(error, summary.snapshot_id) || undefined}));});
        return () => {current = false;};
    }, [client, listKey]);
    useEffect(() => {
        if (!listKey || !range) return;
        let current = true;
        setLists(previous => previous?.key === listKey ? {...previous, beforeError: undefined} : previous);
        const custom = {period: 'custom' as const, start_date: range.start, end_date: range.end};
        const scope = {...(username ? {username} : {}), ...(project ? {project} : {})};
        Promise.all([client.getSummary(custom), client.getInsights({...custom, ...scope})]).then(async ([before, beforeInsights]) => {
            const list = (kind: 'user' | 'project') => client.listRows({snapshot_id: before.snapshot_id, table: kind, sort_by: 'spend_total', descending: true, paginator: {page_size: PAGE}}).then(result => result.listing);
            const [user, projects, scope] = await Promise.all([list('user'), list('project'), scopeRow(before.snapshot_id)]);
            if (current) setLists(previous => ({...(previous?.key === listKey ? previous : {}), key: listKey, before: {user, project: projects, scope, total: before.tiles.total, insights: beforeInsights}}));
        }).catch(() => {if (current) setLists(previous => ({...(previous?.key === listKey ? previous : {}), key: listKey, beforeError: `Couldn't load ${range.label} to compare.`}));});
        return () => {current = false;};
    }, [client, listKey, retryBefore]);
    const listed = lists?.key === listKey ? lists : undefined;

    // one person: their calendar month from the costs cache (what they see in My costs) and their summary
    const [person, setPerson] = useState<{key: string; costs?: GetMyCostsResult; summary?: GetMyCostsSummaryResult; error?: string}>();
    const personKey = username ? JSON.stringify([username, periodKey, reload]) : '';
    useEffect(() => {
        if (!personKey) return;
        let current = true;
        Promise.allSettled([costsClient.getUserCosts({username}), costsClient.getUserSummary({username, ...JSON.parse(periodKey)})]).then(([costs, details]) => {
            if (current) setPerson({key: personKey, costs: costs.status === 'fulfilled' ? costs.value : undefined, summary: details.status === 'fulfilled' ? details.value : undefined,
                error: details.status === 'rejected' ? "Couldn't load this person's AI usage, desktop sessions and recent jobs." : undefined});
        });
        return () => {current = false;};
    }, [costsClient, personKey]);
    const personal = person?.key === personKey ? person : undefined;
    // AI by user and the storage collection status: Costs.ListUserCosts on the same period
    const [people, setPeople] = useState<{key: string; data?: ListUserCostsResult; error?: string}>();
    const peopleKey = !username && (view === 'ai' || view === 'storage') && !validation ? JSON.stringify([periodKey, reload]) : '';
    useEffect(() => {
        if (!peopleKey) return;
        let current = true;
        costsClient.listUserCosts(JSON.parse(periodKey)).then(data => {if (current) setPeople({key: peopleKey, data});})
            .catch(() => {if (current) setPeople({key: peopleKey, error: "Couldn't load AI usage by user. Try Refresh."});});
        return () => {current = false;};
    }, [costsClient, peopleKey]);
    const everyone = people?.key === peopleKey ? people : undefined;

    const labels = useMemo(() => new Map((listed?.now?.user ?? []).map(row => [row.key, row.label])), [listed?.now?.user]);
    const userHref = (name: string) => q.href('/costs/all', {user: name, view: 'overview', by: null, project: null});
    const projectHref = (key: string) => q.href('/costs/all', {project: key, view: 'overview', by: null, user: null});

    const exportBreakdown = async (kind: 'user' | 'project') => {
        if (!summary || expired || exportBusy || summaryBusy) {setExportStatus('CSV download is not ready. Wait for the report and try again.'); return;}
        const saved = kind === table ? columns : readPreferences(`reporting.breakdown.${kind}`, {pageSize: 25, columns: DEFAULT_COLUMNS}).columns;
        if (!saved.some(column => column.visible)) {setExportStatus('CSV download is not ready. Select at least one column.'); return;}
        const selected = selectionKey;
        setExportBusy(true); setExportError(''); setExportStatus('');
        try {
            const result = await client.exportCsv({snapshot_id: summary.snapshot_id, ...(username ? {username} : {}), ...(project && kind === 'project' ? {project} : {}), table: kind, sort_by: kind === table ? sortBy : 'spend_total', descending: kind === table ? descending : true,
                columns: saved.filter(column => column.visible && REPORTING_COLUMNS.some(item => item.id === column.id)).map(column => column.id as ReportingColumn)});
            if (!mounted.current) return;
            if (activeSelection.current !== selected) {setExportStatus('CSV download cancelled because the report selection changed. Try again.'); return;}
            downloadCsv(result.filename, result.content, result.content_type);
            setExportStatus(`Downloaded ${result.row_count} rows across all pages.`);
        } catch (error) {
            if (!mounted.current) return;
            if (activeSelection.current !== selected) {setExportStatus('CSV download cancelled because the report selection changed. Try again.'); return;}
            setExportError(errorText(error, summary.snapshot_id));
            setExportStatus('CSV download failed. Refresh the report and try again.');
        } finally {
            if (mounted.current) setExportBusy(false);
        }
    };

    const currency = summary?.currency ?? 'USD';
    const estimate = !!insights?.fallback_estimate;
    const basis = estimate ? 'estimate' : 'billed';
    const scoped = !!(username || project);
    const scopedRow = scoped ? listed?.now?.scope : undefined;
    const totalRow = username || project ? scopedRow : summary?.tiles.total;
    const calendar = period.period === 'this_month' || period.period === 'last_month';
    const month = username && personal?.costs ? (period.period === 'this_month' ? personal.costs.current : period.period === 'last_month' ? personal.costs.previous : undefined) : undefined;
    const now = month && calendar ? monthFacets(month) : rowFacets(totalRow);
    const beforeRow = scoped ? listed?.before?.scope : listed?.before?.total;
    const then = rowFacets(beforeRow);
    const total = month && calendar ? month.total ?? null : numeric(totalRow?.spend_total);
    const compareLabel = range?.label ?? 'the period before';
    const record = dayRecord(listed?.before?.insights);
    const budgets = insights?.budgets ?? [];
    // a project's budget by its key, never by its display name
    const scopedBudgets = project ? budgets.filter(budget => budgetKey(budget) === project) : budgets;
    const rollup = budgetRollup(scopedBudgets);
    const series = month && calendar ? monthDaily(month) : insights ? anchoredDaily(insightDaily(insights), total) : null;
    const line = series && insights ? burnLine(series.days, series.values, insights.billed_through ?? null, {
        forecastTo: period.period === 'this_month' && series.days.length ? wholeMonth(series.days[0]) : undefined,
        ghost: listed?.before?.insights ? insightDaily(listed.before.insights).values : undefined, ghostLabel: compareLabel, ghostStart: listed?.before?.insights?.period.start,
        budget: period.period === 'this_month' && !username && scopedBudgets.length > 0 && budgetRollup(scopedBudgets).counted > 0 ? budgetRollup(scopedBudgets).limit : null,
        budgetLabel: project ? 'Budget' : 'Budgets', estimateOnly: estimate
    }) : undefined;
    // one month-end forecast for the hero, the chart, the briefing and the budget sentence
    const pace = monthPace(line);
    const name = insights ? monthLabel(insights.period.start) : '';
    const who = username ? labels.get(username) ?? scopedRow?.label ?? username : project ? scopedRow?.label ?? project : '';
    // a project holds job spend only (the server attributes nothing else to projects): the title says so
    const heroTitle = project
        ? `${who}: ${period.period === 'this_month' ? `${name || 'this month'} job spend so far` : period.period === 'last_month' ? `${name || 'last month'} job spend` : 'job spend in this period'}`
        : `${who ? `${who}: ` : ''}${period.period === 'this_month' ? `${name || 'This month'} so far` : period.period === 'last_month' ? name || 'Last month' : 'Spend in this period'}`;
    const fullyBilled = !!line?.billedThrough && line.billedThrough === line.days.filter(day => day <= (insights?.period.end ?? '')).at(-1);
    // a comparison window with no record at all is said once, beside the total, not on every tile
    const noRecord = !!record && record.days > 0 && record.known === 0;
    const heroLines = [
        estimate ? <span>Estimate · Cost Explorer data unavailable</span> : fullyBilled ? <span>Fully billed</span> : line?.billedThrough ? <span>Billed through {shortDay(line.billedThrough)}</span> : insights ? <span>Nothing billed yet</span> : null,
        total != null && !estimate && pendingText(line?.pending, currency) && <span>{pendingText(line?.pending, currency)}</span>,
        total != null && pace && <span>{paceText(pace, currency)}</span>,
        listed?.before && total != null && <span className="costs-hero__delta">{delta(total, numeric(beforeRow?.spend_total), compareLabel, record).text}</span>
    ];
    const categories = insights?.storage.by_category ?? [];
    const storageSum = categories.reduce((sum, row) => sum + (Number(row.cost) || 0), 0);
    const backups = Number(categories.find(row => row.category === 'backups')?.cost) || 0;
    const parts: MixPart[] = FACET_ORDER.filter(facet => facet.key !== 'ai' && facet.key !== 'desktop_disks' || (now?.[facet.key] ?? 0) !== 0 || (then?.[facet.key] ?? 0) !== 0).map(facet => project && facet.key !== 'jobs' ? {
        key: facet.key, label: facet.label, color: facet.color, value: null, href: q.href('/costs/all', {view: facet.view, project: null}), absent: 'Not attributed to projects'
    } : ({
        // one basis per figure: a person's storage is an estimated share here as on their My costs
        key: facet.key, label: facet.label, color: facet.color, value: now?.[facet.key] ?? null, estimate: estimate || facet.key === 'desktop_disks' || facet.key === 'ai'
            || (facet.key === 'shared_storage' && (month?.shared_storage?.status === 'estimated_share' || summary?.coverage[facet.key]?.status === 'estimated')),
        href: q.href('/costs/all', {view: facet.view}),
        delta: listed?.before && !noRecord ? delta(now?.[facet.key], then?.[facet.key], compareLabel, record) : undefined,
        note: facet.key === 'shared_storage' && storageSum > 0 && backups > 0 ? `Backups are ${percent(backups / storageSum * 100)} of it.` : summary?.coverage[facet.key]?.missing_days ? `At least ${summary.coverage[facet.key].missing_days === 1 ? 'a day is' : `${summary.coverage[facet.key].missing_days} days are`} missing, so this may be higher.` : undefined,
        info: facet.key === 'jobs' || facet.key === 'desktops' ? COMPUTE_NOTE : facet.key === 'shared_storage' ? STORAGE_EXCLUSIONS : undefined
    }));
    // one person's waste reads the same sources as their My costs, disks of stopped desktops included
    // a project's rows are at the cluster's rate and its total is its bill, so its unused cores are a share of the measured rows, said so
    const lost = !insights ? null : username ? personalWaste(insights, total, personal?.costs?.current?.disks)
        : project ? waste(insights, numeric(insights.jobs.efficiency_cost), 'measured job cost') : waste(insights, total);
    // nothing to compare with: an empty prior period would list everyone as new
    const noPrior = !!listed?.before && !((numeric(listed.before.total?.spend_total) ?? 0) > 0);
    const movedUsers = !scoped && !noPrior && listed?.now && listed.before ? movers(listed.now.user, listed.before.user) : [];
    const movedProjects = !scoped && !noPrior && listed?.now && listed.before ? movers(listed.now.project.filter(row => row.key !== '!unallocated'), listed.before.project.filter(row => row.key !== '!unallocated')) : [];

    // a scope never lists the platform: a person's projects and a project's people come from the scoped insights (job spend)
    const breakdownOptions = [...(!username ? [{id: 'user', text: 'User'}] : []), ...(!project ? [{id: 'project', text: 'Project'}] : []),
        {id: 'queue', text: 'Queue'}, {id: 'instance_family', text: 'Instance family'}, ...(!project ? [{id: 'storage_type', text: 'Storage type'}] : [])];
    const [by, setBy] = useState<string>('user');
    const breakdownBy = breakdownOptions.some(option => option.id === by) ? by : breakdownOptions[0].id;
    const jobRanked = (rows: {name: string; cost: string | number | null}[], href: (name: string) => string | undefined, named = (name: string) => name): BreakdownRow[] =>
        rows.map(row => ({key: row.name, name: row.name === 'Other' ? 'Other' : named(row.name), value: numeric(row.cost) ?? 0, href: row.name === 'Other' ? undefined : href(row.name), title: row.name}));
    const rankRows = (rows: ReportingRow[], kind: 'user' | 'project'): BreakdownRow[] => rows.filter(row => (numeric(row.spend_total) ?? 0) > 0).map(row => {
        return {key: row.key, name: row.key === '!unallocated' ? 'No project' : row.label, value: numeric(row.spend_total) ?? 0, title: row.key === '!unallocated' ? 'Only job spend is attributed to projects. Desktop, disk, storage and AI spend show here until they are.' : row.key,
            href: row.key === '!unallocated' ? undefined : kind === 'user' ? userHref(row.key) : projectHref(row.key), detail: partsLine(FACET_ORDER.map(facet => ({label: facet.label, value: numeric(row.spend_by_facet[facet.key]) ?? 0})), currency)};
    });
    const breakdownRows: BreakdownRow[] = !insights ? [] : breakdownBy === 'user' ? (project ? jobRanked(insights.jobs.by_user ?? [], userHref, name => labels.get(name) ?? name) : rankRows(listed?.now?.user ?? [], 'user'))
        : breakdownBy === 'project' ? (username ? jobRanked(insights.jobs.by_project, () => q.href('/costs/all', {view: 'jobs'})) : rankRows(listed?.now?.project ?? [], 'project'))
        : breakdownBy === 'queue' ? insights.jobs.by_queue.map(row => ({key: row.name, name: row.name, value: numeric(row.cost) ?? 0, href: q.href('/costs/all', {view: 'jobs', queue: row.name})}))
        : breakdownBy === 'instance_family' ? insights.jobs.by_instance_family.map(row => ({key: row.name, name: row.name, value: numeric(row.cost) ?? 0, href: q.href('/costs/all', {view: 'jobs', family: row.name})}))
        : categories.map(row => ({key: row.category, name: storageCategory(row.category).label, value: numeric(row.cost) ?? 0, href: q.href('/costs/all', {view: 'storage'})}));
    const breakdownSorted = breakdownRows.filter(row => row.value > 0).sort((a, b) => b.value - a.value);
    const wholeRows = !scoped && ['user', 'project'].includes(breakdownBy);
    const breakdownTotal = wholeRows ? total : breakdownBy === 'storage_type' ? numeric(insights?.storage.cost) : numeric(insights?.jobs.cost);
    const fullCount = !scoped && breakdownBy === 'user' ? listed?.now?.user.length : !scoped && breakdownBy === 'project' ? listed?.now?.project.length : undefined;

    const breakdownAdjustment = wholeRows || breakdownBy === 'storage_type' ? null : billedAdjustment(insights?.jobs.billed_adjustment);
    // the same basis as the table's Share: of the rows, the adjustment taken off
    const topShare = breakdownSorted[0] ? shareOf(breakdownSorted[0].value, rowsBase(breakdownSorted.map(row => row.value), breakdownTotal, breakdownAdjustment)) : null;
    const share = topShare != null ? `${breakdownSorted[0].name} ${percent(topShare)}` : null;
    const topFacet = parts.filter(part => part.value).sort((a, b) => (b.value ?? 0) - (a.value ?? 0))[0];
    // budgets in brief: the platform pace against the monthly budgets; a person or project against their own budgets, as AWS Budgets forecasts them
    const budgetBrief = !scoped
        ? rollup.counted ? `AWS Budgets forecast ${percent(rollup.pct)} of ${money(rollup.limit, currency)} a month (monthly equivalent)${rollup.over ? ` · ${rollup.over} over or forecast over` : ''}`
            : budgets.length ? `${rollup.over} of ${budgets.length} budgets over or forecast over` : 'No project budgets yet'
        : !scopedBudgets.length ? `No budget on ${username ? self ? 'your projects' : 'their projects' : 'this project'}`
            : `${username ? self ? "Your projects' budgets" : "Their projects' budgets" : 'Budget'}: AWS forecast ${rollup.counted ? `${money(rollup.forecast, currency)} of ${money(rollup.limit, currency)} a month${rollup.pct != null ? ` (${percent(rollup.pct)})` : ''}` : `${scopedBudgets.length} ${scopedBudgets.length === 1 ? 'budget' : 'budgets'}`}${rollup.over ? ` · ${rollup.over} over or forecast over` : ''}`;
    const briefing = !wide && view === 'overview' && insights ? [
        {id: 'budgets', text: budgetBrief},
        ...(topFacet && total ? [{id: 'breakdown', text: `${topFacet.label} is ${percent((topFacet.value ?? 0) / total * 100)} of spend${share ? ` · top ${breakdownBy === 'user' ? 'user' : breakdownBy === 'project' ? 'project' : 'item'} ${share}` : ''}`}] : []),
        ...(movedUsers[0] || movedProjects[0] ? [{id: 'movers', text: (() => {const top = [...movedUsers, ...movedProjects].sort((a, b) => Math.abs(b.change) - Math.abs(a.change))[0]; return `Biggest change: ${top.label} ${top.change >= 0 ? '+' : '−'}${money(Math.abs(top.change), currency)} vs ${compareLabel}`;})()}] : []),
        ...(lost && lost.total > 0 ? [{id: 'waste', text: `${basisMoney(lost.total, currency, true)} in waste: ${[lost.idle && 'idle desktops', lost.cores && 'unused cores', lost.orphaned && 'orphaned storage'].filter(Boolean).join(', ')}`}] : [])
    ] : [];

    const csvMeta = (rows: (string | number | null)[][], header: string[]) => ({columns: [...header, 'period_start', 'period_end', 'basis', 'billed_through'],
        rows: rows.map(row => [...row, insights?.period.start ?? '', insights?.period.end ?? '', basis, insights?.billed_through ?? ''])});
    const exportItems = summary && insights ? [
        {id: 'user', text: 'Breakdown by user (all rows, CSV)'}, {id: 'project', text: 'Breakdown by project (all rows, CSV)'},
        {id: 'budgets', text: 'Budgets (CSV)', disabled: !budgets.length}, {id: 'movers', text: 'Biggest changes (CSV)', disabled: !listed?.before},
        {id: 'waste', text: 'Waste (CSV)', disabled: !lost?.total}, {id: 'daily', text: 'Daily spend (CSV)'}
    ] : [];
    const onExport = (id: string) => {
        if (!insights) return;
        if (id === 'user' || id === 'project') {void exportBreakdown(id); return;}
        const file = (name: string, data: {columns: string[]; rows: (string | number | null)[][]}) => downloadCsv(`${name}-${insights.period.start}-${insights.period.end}.csv`, chartCsv(data));
        if (id === 'budgets') file('budgets', csvMeta(budgets.map(budget => [budget.project, budget.budget_name, budget.time_unit ?? '', numeric(budget.limit), numeric(budget.spent), numeric(budget.forecast), budget.pct_at_forecast, budgetStatus(budget)]), ['project', 'budget', 'time_unit', 'limit', 'spent', 'forecast', 'forecast_pct', 'status']));
        if (id === 'movers') file('biggest-changes', csvMeta([...movedUsers.map(row => ['user', row.key, row.before, row.now, row.change]), ...movedProjects.map(row => ['project', row.key, row.before, row.now, row.change])], ['kind', 'name', `before (${compareLabel})`, 'now', 'change']));
        // waste is an estimate whatever the bill's basis: it comes from measurements and list prices
        if (id === 'waste' && lost) file('waste', {...csvMeta([['unused_cores', lost.cores?.cost ?? null], ['idle_desktops', lost.idle?.cost ?? null], ['orphaned_storage', lost.orphaned?.cost ?? null]], ['kind', 'cost']),
            rows: [['unused_cores', lost.cores?.cost ?? null], ['idle_desktops', lost.idle?.cost ?? null], ['orphaned_storage', lost.orphaned?.cost ?? null]].map(row => [...row, insights.period.start, insights.period.end, 'estimate', insights.billed_through ?? ''])});
        if (id === 'daily') {const daily = insightDaily(insights); file('daily-spend', csvMeta(daily.days.map((day, i) => [day, daily.values[i]]), ['date', 'cost']));}
    };

    const changeUser = (value: string) => q.update({user: value || null});
    const chips = <>{username && <ScopeChip label={`User: ${labels.get(username) ?? username}`} onRemove={() => changeUser('')}/>}
        {project && <ScopeChip label={`Project: ${scopedRow?.label ?? project}`} onRemove={() => q.update({project: null})}/>}
        {q.queue && view === 'jobs' && <ScopeChip label={`Queue: ${q.queue} · jobs list only`} onRemove={() => q.update({queue: null})}/>}
        {q.family && view === 'jobs' && <ScopeChip label={`Instance family: ${q.family} · jobs list only`} onRemove={() => q.update({family: null})}/>}</>;
    const userPicker = <FormField label="User" className="costs-bar__user">
        <Select ariaLabel={`User ${username ? labels.get(username) ?? username : 'Everyone'}`} filteringType="auto" filteringAriaLabel="Find users" filteringPlaceholder="Find users" disabled={!summary} statusType={summaryBusy ? 'loading' : 'finished'}
            empty={Object.entries(summary?.coverage ?? {}).some(([key, value]) => key.startsWith('source_') && ['unavailable', 'partial'].includes(value.status)) ? 'No users found in available records' : 'No users in this period'} noMatch="No matching users"
            selectedOption={{value: username, label: username ? labels.get(username) ?? username : 'Everyone'}}
            options={summary?.users.length ? [{value: '', label: 'Everyone'}, ...summary.users.map(name => ({value: name, label: labels.get(name) ?? name, ...(labels.has(name) ? {description: name} : {})}))] : []}
            onChange={({detail}) => changeUser(detail.selectedOption.value ?? '')}/>
    </FormField>;
    const error = (datesPicked(period) && validation ? 'Fix the dates above to load this report.' : undefined) || summaryError || exportError || rowError;
    const canJobs = hasAccess(context, 'jobs-admin'), canDesktops = hasAccess(context, 'desktop-admin'), admin = hasAccess(context, 'cluster-admin');
    const views = COSTS_VIEWS.filter(item => item !== 'breakdown' || (!username && !project));

    const daily = insights && <div className="costs-area--daily"><ReportGaps sources={insights.unavailable ?? []}/><DailySpend insights={insights} onDay={day => q.setPeriod({period: 'custom', start_date: day, end_date: day})}/></div>;
    return <ReportLoading.Provider value={summaryBusy}><UserLabels.Provider value={labels}>
        <CostsToolbar period={period} timezone={timezone} onPeriod={q.setPeriod} onRefresh={() => setReload(value => value + 1)} refreshing={summaryBusy}
            exportItems={exportItems} onExport={onExport} exporting={exportBusy} extra={userPicker}/>
        <CostsCrumb start={insights?.period.start} end={insights?.period.end} billedThrough={insights?.billed_through} estimate={estimate}
            updatedText={insights && summary ? updated(insights.updated_at, summary.timezone) : null} notes={insights?.notes} chips={chips}/>
        <ViewNav views={views} current={view} href={next => q.href('/costs/all', {view: next, by: next === 'breakdown' ? (['user', 'project'].includes(breakdownBy) ? breakdownBy : 'user') : null})}/>
        {projectMissing && <EmptyState level={2} title={`No project called "${q.project}"`} actions={<Button onClick={() => q.update({project: null})}>Clear filter</Button>}>
            The link names a project this cluster doesn't have. Clear the filter to see every project, or pick one from the breakdown.</EmptyState>}
        {projectPending && !projectMissing && <StatusIndicator type="loading">Finding the project</StatusIndicator>}
        {summaryBusy && !insights && <StatusIndicator type="loading">Loading report</StatusIndicator>}
        {error && <Alert type="error" action={<Button onClick={() => rowError ? setRetryRows(value => value + 1) : setReload(value => value + 1)}>Try again</Button>}>{error}</Alert>}
        {summary && insights && view === 'overview' && <div className={`costs-overview ${scoped ? 'costs-overview--scoped' : 'costs-overview--all'}`}>
            <div className="costs-area--hero">
                <SpendHero title={heroTitle} figure={total == null ? <span className="costs-hero__na">{listed?.now ? 'No spend recorded in this period' : 'Loading'}</span> : basisMoney(total, currency, estimate)}
                    figureLabel={total == null ? 'not available' : `${basisMoney(total, currency, estimate)}${estimate ? ' estimate' : line?.pending?.cost ? ' including estimates for days not billed yet' : ' billed'}`}
                    lines={heroLines} line={line} currency={currency}/>
            </div>
            {briefing.length > 0 && <div className="costs-area--brief"><Briefing items={briefing}/></div>}
            <div className="costs-area--mix"><SpendMix parts={parts} currency={currency} title="What the money paid for"/></div>
            {/* reading order on every width: budgets, who drives spend, biggest changes, waste, daily, storage; two balanced columns from 1024 */}
            <div className="costs-flow" ref={flow}>
                <div className="costs-area--burn" id="budgets" tabIndex={-1}>
                    <BudgetBurn max={3} budgets={scopedBudgets} currency={currency} projectHref={budget => budgetKey(budget) && budgetKey(budget) !== project ? projectHref(budgetKey(budget)!) : undefined}
                        title={username ? `Budgets of ${who}'s projects` : project ? 'Budget' : 'Budgets'} period={period.period}
                        more={<Link href={`${q.href('/costs/all', {})}#budget-table`}>{`All ${budgets.length} budgets`}</Link>}
                        description={username ? 'Project budgets cover everyone on the project, not just this person.' : undefined}
                        costExplorer={project && period.period === 'this_month' ? total : undefined}
                        empty={username ? `None of ${self ? 'your' : 'their'} projects has an AWS budget.` : project ? 'This project has no AWS budget.' : undefined}
                        emptyAction={admin ? <Link href="#/cluster/projects">Add one in Projects.</Link> : undefined}/>
                </div>
                <div className="costs-area--breakdown" id="breakdown" tabIndex={-1}>
                    <BreakdownPanel title="Who and what drives spend" selected={breakdownBy} onSelect={setBy} currency={currency} rows={breakdownSorted} total={breakdownTotal}
                        adjustment={breakdownAdjustment}
                        totalLabel={wholeRows ? 'Total' : breakdownBy === 'storage_type' ? 'Storage' : 'Job spend'}
                        info={scoped && ['user', 'project'].includes(breakdownBy) ? 'Only job spend is attributed to projects, so this split covers job spend.' : undefined}
                        loading={wholeRows && !listed?.now && !listed?.error} error={wholeRows && listed?.error ? listed.error : undefined}
                        options={breakdownOptions}
                        more={fullCount && wholeRows ? <Link href={q.href('/costs/all', {view: 'breakdown', by: breakdownBy})}>See all {fullCount >= PAGE ? `${PAGE}+` : fullCount}</Link>
                            : breakdownBy === 'storage_type' ? <Link href={`${q.href('/costs/all', {view: 'storage', by: null})}#by-type`}>See all</Link> : undefined}/>
                </div>
                <div className="costs-area--movers" id="movers" tabIndex={-1}>
                    {!scoped && <TopMovers currency={currency} label={compareLabel} loading={!listed?.before && !listed?.beforeError} error={listed?.beforeError} onRetry={() => setRetryBefore(value => value + 1)} noPrior={noPrior}
                        lists={[{title: 'People', rows: movedUsers.map(row => ({...row, label: labels.get(row.key) ?? row.label})), href: row => userHref(row.key)}, {title: 'Projects', rows: movedProjects, href: row => projectHref(row.key)}]}/>}
                </div>
                <div className="costs-area--waste" id="waste" tabIndex={-1}>
                    {lost && <WastePanel waste={lost} currency={currency} personal={!!username} people={name => labels.has(name) ? userHref(name) : undefined} label={name => labels.get(name) ?? name} owner={username ? who : undefined}
                        empty={project ? (insights.jobs.jobs_with_efficiency ? "Nothing to trim this period: the project's measured jobs used most of the cores they asked for." : 'No job of this project with efficiency figures finished in this period, so there is no unused-core estimate.') : undefined}
                        links={{cores: q.href('/costs/all', {view: 'jobs', jobsort: 'wasted_core_hours'}), idle: `${q.href('/costs/all', {view: 'desktops'})}#idle`,
                            orphaned: username ? `${q.href('/costs/all', {view: 'desktops'})}#disks` : `${q.href('/costs/all', {view: 'storage'})}#orphaned`}}/>}
                </div>
                {daily}
                <div className="costs-area--storage"><StorageByType insights={insights} share={username ? self ? 'Your' : 'Their' : undefined}/></div>
            </div>
            {!scoped && budgets.length > 0 && <div className="costs-area--budgets" id="budget-table" tabIndex={-1}><BudgetsTable budgets={budgets} currency={currency} period={period.period} projectHref={budget => budgetKey(budget) ? projectHref(budgetKey(budget)!) : undefined}/></div>}
        </div>}
        {summary && insights && view === 'jobs' && <JobsView insights={insights} timezone={summary.timezone} scoped={!!username} billedTo={project ? 'the project' : undefined} canOpenJobs={canJobs} sort={q.jobsort} onSort={sort => q.update({jobsort: sort === 'cost' ? null : sort})}
            queue={q.queue} family={q.family} summary={personal?.summary} clearHref={q.href('/costs/all', {view: 'jobs'})}/>}
        {summary && insights && view === 'desktops' && <DesktopsView insights={insights} timezone={summary.timezone} scoped={!!username} canOpenDesktops={canDesktops} fallbackEstimate={estimate} summary={personal?.summary}
            disks={username && period.period === 'this_month' ? personal?.costs?.current?.disks : undefined}/>}
        {summary && insights && view === 'storage' && <StorageView insights={insights} timezone={summary.timezone} scoped={!!username} personal={self} fallbackEstimate={estimate}
            status={everyone?.data && <StorageCollection listing={everyone.data} admin={admin}/>}/>}
        {summary && view === 'ai' && <AiView currency={currency} summary={username ? personal?.summary ?? null : undefined} users={username ? undefined : everyone?.data?.listing ?? null}
            loading={username ? !personal : !everyone} error={username ? personal?.error : everyone?.error} people={name => userHref(name)}
            periodNote={null}/>}
        {tableVisible && askedBy && <Alert type="info" dismissible onDismiss={() => setAskedBy('')}>
            {`The breakdown table is by user or project, so this shows users. Spend by ${askedBy === 'storage_type' ? 'storage type is on the Storage view' : `${askedBy === 'queue' ? 'queue' : 'instance family'} is on the Jobs view`}. `}
            <Link href={q.href('/costs/all', {view: askedBy === 'storage_type' ? 'storage' : 'jobs', by: null})}>{askedBy === 'storage_type' ? 'Open Storage' : 'Open Jobs'}</Link>
        </Alert>}
        {summary && tableVisible && <ReportingTable key={table} table={table} data={data} currency={summary.currency} timezone={summary.timezone}
            loading={!data?.listing.length && (rowsBusy || summaryBusy || (!data && !rowError))} disabled={expired || summaryBusy || rowsBusy || exportBusy}
            sortBy={sortBy} descending={descending} page={page} pageSize={pageSize} columns={columns} total={summary.tiles.total} estimate={estimate}
            rowHref={row => table === 'user' ? userHref(row.key) : projectHref(row.key)}
            switcher={<SegmentedControl label="Breakdown by" selectedId={table} options={[{id: 'user', text: 'User'}, {id: 'project', text: 'Project'}]} onChange={({detail}) => q.update({by: detail.selectedId, sort_by: null, descending: null})}/>}
            onPage={next => setPaging(previous => ({...previous, page: next}))}
            onSort={(column, desc) => q.update({sort_by: column, descending: String(desc)})}
            onPreferences={(size, next) => {setPageSize(size); setColumns(next); savePreferences(`reporting.breakdown.${table}`, {pageSize: size, columns: next});}}/>}
        <div role="status" aria-label="CSV download status" aria-live="polite" className="costs-status">{exportStatus}</div>
    </UserLabels.Provider></ReportLoading.Provider>;
}
