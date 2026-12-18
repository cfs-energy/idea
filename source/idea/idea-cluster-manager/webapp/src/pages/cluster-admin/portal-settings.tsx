import React, {useEffect, useState} from 'react';
import {Alert, Box, ExpandableSection, Header, Input, KeyValuePairs, Link, SpaceBetween, Table} from '../../ui';
import {useLocation, useNavigate, useSearchParams} from 'react-router-dom';
import {AppContext} from '../../common';
import IdeaAppLayout from '../../components/app-layout';
import {EmbeddedPageContext} from '../../components/app-layout/embedded-page-context';
import {hasAccess} from '../../navigation/task-navigation';
import ClusterSettings from './cluster-settings';
import DesktopSettings from '../virtual-desktops/virtual-desktop-settings';
import SchedulerSettings from '../hpc/hpc-scheduler-settings';
import EmailTemplates from './email-templates';
import {DesktopScheduleTable, NotificationsTable} from './settings-tables';
import {EMPTY_SETTINGS, SettingsSource} from './settings-sections';
import {SettingDefinition} from '../../client/data-model';
import CatalogSettingsSection, {BUDGET_NOTE, choiceLabel, GLANCE, glanceText, isHidden, labelUnit, moduleTitle, settingAnchor, settingValue, unitValue} from './catalog-settings-section';
import CostEstimationSettings from './cost-estimation-settings';
import InstanceTypeCatalog from '../virtual-desktops/instance-type-catalog';
import StorageMeasurementSettings, {storageMeasurementWarning} from './storage-measurement-settings';
import {MetricsHistorySettings} from './metrics-history-settings';
import './admin.css';

export const SETTINGS_GROUPS = [
    ['appearance', 'General', 'Cluster General Maintenance'],
    ['desktop-lifecycle', 'Desktops', 'Desktop General Schedule Server'],
    ['job-placement', 'Jobs', 'Scheduler General'],
    ['ai-access', 'AI access', 'Bedrock'],
    ['email', 'Notifications', 'Desktop Notifications Email Templates'],
    ['sign-in', 'Users and sign-in', 'Identity Provider Directory Service Account reconciliation'],
    ['cost-collection', 'Costs', 'Cost estimation'],
    ['network', 'Network', 'Network Route 53 EC2 Controller Broker Connection Gateway'],
    ['storage', 'Storage', 'Shared Storage'],
    ['backup', 'Backup', 'Cluster Backup Desktop Backup'],
    ['monitoring', 'Monitoring', 'Analytics Metrics CloudWatch Logs'],
    ['deployment', 'Deployment', 'Cluster General AWS Account Packages GPU versions Tags'],
] as const;
export const SETTINGS_CARDS: Record<string, string[]> = {
    appearance: ['Portal', 'Cost header', 'Dashboard link', 'Regional defaults', 'Maintenance notice', 'GPU policy'],
    'desktop-lifecycle': ['Desktop placement', 'Desktop instance types', 'Desktop policy', 'Desktop schedule', 'Stopped desktop cleanup'],
    'job-placement': ['Job limits and placement', 'Fair-share scheduling', 'Scratch cleanup', 'Scratch storage'],
    'ai-access': ['Amazon Bedrock'],
    email: ['Email delivery', 'Notifications', 'Email templates'],
    'sign-in': ['Account synchronization', 'Sign-in', 'Directory connection', 'Directory mapping', 'AD automation'],
    'cost-collection': ['Collection', 'Storage measurement', 'Compute rate', 'Cost estimation', 'History backfill'],
    network: ['Encryption and access', 'Load balancers and certificates', 'Network and connectivity'],
    storage: ['File systems'], backup: ['Backup policy'], monitoring: ['Analytics', 'Logs', 'Metrics'],
    deployment: ['Installed deployment', 'Image expiry', 'Resource tags'],
};
// One line per group for the settings overview: what a person comes to change there.
const GROUP_DESCRIPTIONS: Record<string, string> = {
    appearance: 'Portal name and logo, the cost header, regional defaults and the maintenance notice.',
    'desktop-lifecycle': 'Which desktops people can launch, how long they run, and when they stop.',
    'job-placement': 'Job limits, fair-share scheduling and scratch storage.',
    'ai-access': 'Amazon Bedrock models and who can use them.',
    email: 'How the portal sends email, which events notify people, and the templates.',
    'sign-in': 'Sign-in, the directory connection and account synchronization.',
    'cost-collection': 'Where cost figures come from and how storage and compute are priced.',
    network: 'Load balancers, certificates, encryption and connectivity.',
    storage: 'The shared file systems mounted on desktops and compute nodes.',
    backup: 'Backup plans for the cluster and for desktops.',
    monitoring: 'Analytics, logs and metrics.',
    deployment: 'The installed version, Region and resource tags.',
};
const ADVANCED_GROUPS = new Set(['network', 'storage', 'backup', 'monitoring', 'deployment']);
const groupAlias = (group: string) => ({maintenance: 'appearance', 'account-synchronization': 'sign-in', 'resource-tags': 'deployment', general: 'appearance', desktops: 'desktop-lifecycle', jobs: 'job-placement', notifications: 'email', 'users-and-sign-in': 'sign-in', costs: 'cost-collection'} as Record<string, string>)[group] ?? group;


export function legacySettingsGroup(path: string, tab: string | null): string {
    if (path === '/cluster/email-templates') return 'email';
    if (path === '/virtual-desktop/settings') return ({general: 'desktop-lifecycle', schedule: 'desktop-lifecycle', server: 'desktop-lifecycle', notifications: 'email', controller: 'network', broker: 'network', 'connection-gateway': 'network', backups: 'backup', 'cloudwatch-logs': 'monitoring'} as Record<string, string>)[tab ?? 'general'] ?? 'desktop-lifecycle';
    if (path === '/soca/settings') return tab === 'cloudwatch-logs' ? 'monitoring' : 'job-placement';
    return ({general: 'appearance', network: 'network', 'shared-storage': 'storage', 'identity-provider': 'sign-in', 'directory-service': 'sign-in', analytics: 'monitoring', metrics: 'monitoring', maintenance: 'appearance', 'account-reconciliation': 'sign-in', bedrock: 'ai-access', 'cloudwatch-logs': 'monitoring', ses: 'email', ec2: 'network', backups: 'backup', 'route-53': 'network', 'aws-account': 'deployment'} as Record<string, string>)[tab ?? 'general'] ?? 'appearance';
}

function section(source: SettingsSource, ...ids: string[]) {
    return ids.map(id => {const content = source.sections.find(item => item.id === id)?.content; return React.isValidElement(content) ? React.cloneElement(content, {key: id}) : content;});
}

export function SettingsGroups({cluster = EMPTY_SETTINGS, desktop = EMPTY_SETTINGS, scheduler = EMPTY_SETTINGS, pageProps, activeEditor, onEditingChange}: {activeEditor?: string | null; onEditingChange?: (editor: string | null) => void; cluster?: SettingsSource; desktop?: SettingsSource; scheduler?: SettingsSource; pageProps: any}) {
    const location = useLocation();
    const navigate = useNavigate();
    const [params] = useSearchParams();
    const [search, setSearch] = useState('');
    const [catalog, setCatalog] = useState<SettingDefinition[]>([]);
    const [values, setValues] = useState<Record<string, any>>({});
    const [errors, setErrors] = useState<string[]>([]);
    const [loading, setLoading] = useState(true);
    const [localEditor, setLocalEditor] = useState<string | null>(null);
    const [templatesOpen, setTemplatesOpen] = useState(false);
    const editingSection = activeEditor === undefined ? localEditor : activeEditor;
    const setEditingSection = (editor: string | null) => {setLocalEditor(editor); onEditingChange?.(editor);};
    const context = AppContext.get();
    const service = context.getClusterSettingsService();
    const canCluster = hasAccess(context, 'cluster-admin');
    const canDesktop = hasAccess(context, 'desktop-admin');
    const canJobs = hasAccess(context, 'jobs-admin');
    const permitted = (module: string) => module === 'virtual-desktop-controller' ? canDesktop : module === 'scheduler' ? canJobs : canCluster;
    const base = location.pathname.startsWith('/virtual-desktop') ? '/virtual-desktop/settings' : location.pathname.startsWith('/soca') ? '/soca/settings' : '/cluster/settings';
    const selected = location.pathname === '/cluster/email-templates' ? '' : groupAlias(location.pathname.slice(base.length + 1));
    const target = params.get('key');
    const moduleId = (module: string) => module === 'global-settings' ? module : service.getModuleId(module);
    const enabled = (module: string) => ['global-settings', 'cluster', 'cluster-manager'].includes(module) || service.isModuleEnabled(module);
    const destination = (group: string, key?: string) => {
        const next = new URLSearchParams(params); next.delete('tab'); next.delete('group'); next.delete('key');
        if (key) next.set('key', key);
        return `${base}/${group}${next.size ? `?${next}` : ''}`;
    };
    const backfillParams = new URLSearchParams(params);
    backfillParams.delete('tab'); backfillParams.delete('group'); backfillParams.delete('key'); backfillParams.set('operation', 'backfill-history');
    const backfillLink = `${base}/cost-collection?${backfillParams}`;
    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            try {
                const result = await context.client().clusterSettings().describeSettingsCatalog();
                const available = result.settings.filter(item => permitted(item.module) && enabled(item.module) && moduleId(item.module));
                if (cancelled) return;
                setCatalog(available.map(item => ({...item, group: groupAlias(item.group), ...(item.path === 'dcv_session.stopped_session_cleanup.email_template' ? {group: 'email', section: 'Notifications'} : {})})));
                await Promise.all(Array.from(new Set(available.map(item => item.module))).map(async module => {
                    try {
                        const result = await context.client().clusterSettings().getModuleSettings({module_id: moduleId(module)!});
                        if (!cancelled) setValues(current => ({...current, [module]: result.settings ?? {}}));
                    } catch (reason: any) {
                        if (!cancelled) setErrors(current => [...current, `${moduleTitle(module)}: ${reason.message ?? 'could not load settings'}`]);
                    }
                }));
            } catch (reason: any) {
                if (!cancelled) setErrors(current => [...current, reason.message ?? 'Could not load the settings catalog.']);
            } finally { if (!cancelled) setLoading(false); }
        };
        if (canCluster || canDesktop || canJobs) void load();
        else setLoading(false);
        return () => {cancelled = true;};
        // The mounted page has a fixed authorization context and module set.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useEffect(() => {
        // an alias address (/cluster/settings/general) becomes the group's own, so bookmarks and the active group agree
        const raw = location.pathname.startsWith(`${base}/`) ? location.pathname.slice(base.length + 1) : '';
        if (raw && groupAlias(raw) !== raw) {navigate(`${base}/${groupAlias(raw)}${location.search}`, {replace: true}); return;}
        // the job and desktop settings pages open on their own group, not on the index of every group
        if (!selected && (params.has('tab') || params.has('group') || location.pathname === '/cluster/email-templates' || location.pathname === '/soca/settings' || location.pathname === '/virtual-desktop/settings')) {
            const next = destination(groupAlias(params.get('group') ?? legacySettingsGroup(location.pathname, params.get('tab'))));
            // the old templates page opens straight onto the templates, not the top of Notifications
            navigate(location.pathname === '/cluster/email-templates' ? `${next}${next.includes('?') ? '&' : '?'}operation=email-templates` : next, {replace: true});
        }
        setEditingSection(null);
        // browsing the templates is not an edit session, so it never locks the other sections' Edit
        setTemplatesOpen(selected === 'email' && params.get('operation') === 'email-templates');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [location.pathname, location.search]);
    useEffect(() => {
        if (selected === 'cost-collection' && params.get('operation') === 'backfill-history') return;
        const setting = target && catalog.find(item => item.key === target);
        if (setting && selected !== setting.group) navigate(destination(setting.group, setting.key), {replace: true});
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [target, selected, catalog, location.search]);
    useEffect(() => {
        if (!loading && target) document.getElementById(settingAnchor(target))?.scrollIntoView?.({block: 'center'});
        // the card opens at its heading (scroll-margin keeps it clear of the sticky header), and focus does not scroll again
        if (!loading && selected === 'cost-collection' && params.get('operation') === 'backfill-history') {
            const card = document.getElementById('backfill-history');
            if (card) {card.tabIndex = -1; card.scrollIntoView?.({block: 'start'}); card.focus({preventScroll: true});}
        }
        if (!loading && selected === 'email' && params.get('operation') === 'email-templates') document.getElementById('email-templates')?.scrollIntoView?.({block: 'start'});
    }, [target, selected, loading, values, location.search]);
    const allowed = (id: string) => {
        if (id === 'desktop-lifecycle') return canDesktop;
        if (id === 'job-placement') return canJobs;
        if (['email', 'network', 'ai-access', 'monitoring'].includes(id)) return canCluster || canDesktop || canJobs;
        if (id === 'backup') return canCluster || canDesktop;
        if (id === 'cost-collection') return canCluster || canJobs;
        return canCluster;
    };
    const groups = SETTINGS_GROUPS.filter(([id]) => allowed(id));
    const query = search.trim().toLowerCase();
    const results = query ? catalog.filter(item => !isHidden(item) && `${item.key} ${item.label} ${item.description} ${item.section}`.toLowerCase().includes(query)) : [];
    const hiddenMatches = query ? catalog.filter(item => isHidden(item) && item.key.toLowerCase() === query) : [];
    const visible = groups.filter(([id, title, aliases]) => !query || `${title} ${aliases}`.toLowerCase().includes(query) || results.some(item => item.group === id));
    const groupName = (id: string) => groups.find(([group]) => group === id)?.[1] ?? id;
    const entries = catalog.filter(item => item.group === selected);
    const saved = (module: string, patch: Record<string, any>) => setValues(current => {
        const updated = structuredClone(current[module] ?? {});
        for (const [path, value] of Object.entries(patch)) {
            const parts = path.split('.'); const leaf = parts.pop()!;
            parts.reduce((node, part) => node[part] ??= {}, updated)[leaf] = value;
        }
        return {...current, [module]: updated};
    });
    const card = (title: string) => {
        const identity = `${selected}:${title}`;
        // name the condition this cluster fails, not every requirement
        const region = values.cluster?.aws?.region ?? context.auth().getAwsRegion() ?? '';
        const collectionReason = title !== 'Collection' ? undefined : /^(us-gov|cn)-/.test(region) ? `Cost Explorer collection needs the commercial AWS partition; this cluster runs in ${region}.`
            : values.metrics?.provider !== 'dogstatsd' ? `The metrics provider is ${values.metrics?.provider ? choiceLabel(String(values.metrics.provider)) : 'not set'}; collection needs DogStatsD.` : undefined;
        const edit = {editing: editingSection === identity, editDisabled: !!collectionReason || (editingSection !== null && editingSection !== identity),
            editDisabledReason: collectionReason,
            onEdit: () => setEditingSection(identity), onEditingEnd: () => setEditingSection(null)};
        if (title === 'History backfill') return <MetricsHistorySettings key={identity} active={selected === 'cost-collection'} fromOperations={params.get('operation') === 'backfill-history'}/>;
        if (title === 'Email templates') return canCluster && <div key={identity} id="email-templates"><ExpandableSection headerText={title} expanded={templatesOpen} onChange={event => setTemplatesOpen(event.detail.expanded)}>{templatesOpen && <EmbeddedPageContext.Provider value={true}><EmailTemplates {...pageProps}/></EmbeddedPageContext.Provider>}</ExpandableSection></div>;
        if (title === 'Desktop instance types') return canDesktop && values['virtual-desktop-controller'] && <InstanceTypeCatalog key={identity} values={values['virtual-desktop-controller']} moduleId={moduleId('virtual-desktop-controller')!} onSaved={patch => saved('virtual-desktop-controller', patch)}/>;
        if (title === 'Desktop schedule') return canDesktop && values['virtual-desktop-controller'] && <DesktopScheduleTable key={identity} {...edit} values={values['virtual-desktop-controller']} moduleId={moduleId('virtual-desktop-controller')!}
            timezone={values.cluster?.timezone ?? cluster.values.cluster?.timezone} onSaved={patch => saved('virtual-desktop-controller', {'dcv_session.schedule': patch.dcv_session.schedule, 'dcv_session.working_hours': patch.dcv_session.working_hours})}/>;
        if (title === 'Notifications') return <NotificationsTable key={identity} {...edit} values={values} settings={catalog.filter(item => !isHidden(item) && item.module in values && (item.section === title || item.path === 'dcv_session.stopped_session_cleanup.email_template'))} moduleId={module => moduleId(module)!} onSaved={saved}/>;
        if (title === 'Maintenance notice') return canCluster && section(cluster, 'maintenance');
        if (title === 'Account synchronization') return canCluster && <div key={identity}>{entries.filter(item => item.path.startsWith('accounts.reconcile.')).map(item => <span key={item.key} id={settingAnchor(item.key)}/>)}{section(cluster, 'account-reconciliation')}</div>;
        const settings = entries.filter(item => item.section === title && item.module in values && !isHidden(item)
            && !item.path.startsWith('accounts.reconcile.') && item.path !== 'dcv_session.stopped_session_cleanup.email_template');
        if (!settings.length && title !== 'Installed deployment' && title !== 'Amazon Bedrock') return null;
        const Component = title === 'Cost estimation' ? CostEstimationSettings : title === 'Storage measurement' ? StorageMeasurementSettings : CatalogSettingsSection;
        return <Component key={identity} title={title} settings={settings} values={{...cluster.values, ...values}} moduleId={module => moduleId(module)!} highlightedKey={target} {...edit} onSaved={saved}>
            {title === 'Installed deployment' && <KeyValuePairs columns={2} items={[
                {label: 'Region', value: cluster.values.cluster?.aws?.region ? <span className="mono">{cluster.values.cluster.aws.region}</span> : 'Not available'},
                {label: 'Version', value: service.getModuleInfo('cluster-manager')?.version ? <span className="mono">{service.getModuleInfo('cluster-manager')!.version}</span> : 'Not available'},
            ]}/>}
            {title === 'Cost header' && <p>Show a cached cost total for the signed-in user in the portal header.</p>}
            {title === 'Compute rate' && <p>Used only when cost pages cannot read the Cost Explorer bill, for example in GovCloud or with Collection off. Set what the account pays as a share of the on-demand list rate, for example 0.72 under savings plans; those figures are labelled as estimates.</p>}
            {title === 'Dashboard link' && <p>The dashboard opens embedded in the portal. Its URL must allow framing by this portal.</p>}
            {title === 'Collection' && <p>Reads the Cost Explorer bill. Needs the commercial AWS partition and the DogStatsD metrics provider. Turning it off does not stop every personal-cost source.</p>}
        </Component>;
    };
    const title = groups.find(([id]) => id === selected)?.[1];
    const groupLink = (id: string, name: string) => <li key={id}><a className="portal-settings__group" href={`#${destination(id)}`} aria-current={id === selected ? 'page' : undefined}
        onClick={event => {if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); navigate(destination(id));}}>{name}</a></li>;
    const allErrors = [...errors, ...(cluster.errors ?? []), ...(desktop.errors ?? []), ...(scheduler.errors ?? [])];
    // a few current values per group, so the overview says what is set without opening the group
    // a curated few per group, in the group page's own words and units; a dependent value says when it is not enforced
    // Storage and Deployment have no headline setting: their tiles name the file systems, and the version and Region
    const fileSystems = Object.keys(catalog.filter(item => item.module === 'shared-storage').reduce((names, item) => ({...names, [item.path.split('.')[0]]: true}), {} as Record<string, boolean>));
    const extraGlance = (id: string) => id === 'storage' ? (fileSystems.length ? [{label: 'File systems', text: fileSystems.join(', ')}] : [])
        : id === 'deployment' ? [{label: 'Version', text: AppContext.get().releaseVersion()}, {label: 'Region', text: AppContext.get().auth().getAwsRegion()}].filter(item => !!item.text) : [];
    const glance = (id: string) => (GLANCE[id] ?? []).map(key => catalog.find(item => item.key === key && item.module in values && !isHidden(item))).filter((item): item is SettingDefinition => !!item)
        .map(item => {
            const text = glanceText(item, settingValue(values[item.module], item.path));
            const off = /^cluster-manager\.bedrock\.budgets\.(action|warning_percent)$/.test(item.key) && settingValue(values['cluster-manager'], 'bedrock.budgets.enabled') !== true;
            // the section badge reads "On, needs credentials"; the index says the same, in the same tone
            const warn = item.key === 'cluster-manager.metrics.storage.enabled' && text === 'On' ? storageMeasurementWarning(values) : undefined;
            return {label: labelUnit(item)?.[0] ?? item.label, text: warn ? `On, ${warn}` : text, warn: !!warn, note: text && off ? BUDGET_NOTE : undefined};
        })
        .filter((item): item is {label: string; text: string; warn: boolean; note: string | undefined} => !!item.text)
        .concat(extraGlance(id).map(item => ({...item, warn: false, note: undefined})));
    const overview = <section aria-label="All settings" className="portal-settings__overview">
        {[groups.filter(([id]) => !ADVANCED_GROUPS.has(id)), groups.filter(([id]) => ADVANCED_GROUPS.has(id))].map((list, index) => list.length > 0 && <div key={index}>
            {index === 1 && <h2 className="portal-settings__caps">Advanced settings</h2>}
            <ul className="portal-settings__cards">{list.map(([id, name]) => <li key={id}>
                <a className="portal-settings__card" href={`#${destination(id)}`}
                    onClick={event => {if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); navigate(destination(id));}}>
                    <span className="portal-settings__card-title">{name}</span>
                    <span className="portal-settings__card-text">{GROUP_DESCRIPTIONS[id]}</span>
                    {glance(id).length > 0 && <dl className="portal-settings__glance">{glance(id).map(item => <div key={item.label}><dt>{item.label}</dt><dd className={item.warn ? 'settings-state--warn' : /\d|^[\w.-]+$/.test(item.text) && !/^[A-Z][a-z ]+$/.test(item.text) && !/ of budget$/.test(item.text) ? 'mono' : undefined}>{/ of budget$/.test(item.text) ? unitValue(item.text) : item.text}</dd>{item.note && <dd className="settings-note portal-settings__glance-note">{item.note}</dd>}</div>)}</dl>}
                </a>
            </li>)}</ul>
        </div>)}
    </section>;
    return <div className={selected ? 'portal-settings portal-settings--group' : 'portal-settings portal-settings--landing'}>
        <nav aria-label="Settings groups" className="portal-settings__nav">
            {/* a way back from a group; the landing does not link to itself */}
            {selected && <Link className="portal-settings__all" href={`#${base}`} onFollow={event => {event.preventDefault(); navigate(base);}}>All settings</Link>}
            <Input ariaLabel="Search settings" placeholder="Search settings" type="search" value={search} onChange={event => setSearch(event.detail.value)}/>
            {visible.length > 0 && <>
                <ul className="portal-settings__groups">{visible.filter(([id]) => !ADVANCED_GROUPS.has(id)).map(([id, name]) => groupLink(id, name))}</ul>
                {visible.some(([id]) => ADVANCED_GROUPS.has(id)) && <>
                    <h2 className="portal-settings__caps" id="advanced-settings-heading">Advanced settings</h2>
                    <ul className="portal-settings__groups" aria-labelledby="advanced-settings-heading">{visible.filter(([id]) => ADVANCED_GROUPS.has(id)).map(([id, name]) => groupLink(id, name))}</ul>
                </>}
            </>}
            {hiddenMatches.map(item => <Alert key={item.key} type="info">This setting is managed outside Settings. {item.description} <Link href={`#${destination(item.group, item.key)}`} onFollow={event => {event.preventDefault(); navigate(destination(item.group, item.key));}}>View setting explanation</Link></Alert>)}
            {!visible.length && !hiddenMatches.length && <p>No settings match. Search looks at setting names and keys. <Link href="#" onFollow={event => {event.preventDefault(); setSearch('');}}>Clear search</Link></p>}
            {results.length > 0 && <Table ariaLabels={{tableLabel: 'Matching settings'}} variant="embedded" trackBy="key" items={results} wrapLines={true}
                columnDefinitions={[
                    {id: 'setting', header: 'Setting', cell: item => <SpaceBetween size="xxs"><Link href={`#${destination(item.group, item.key)}`}
                        onFollow={event => {event.preventDefault(); navigate(destination(item.group, item.key));}}>{item.label}</Link>
                        <Box variant="small" color="text-body-secondary">{item.key}</Box></SpaceBetween>},
                    {id: 'group', header: 'Group', cell: item => groupName(item.group)},
                ]}/>}
        </nav>
        <div>
            {allErrors.length > 0 && <Alert type="error" header="Some settings could not be loaded">{allErrors.map((message, index) => <p key={index}>{message}</p>)}</Alert>}
            {loading && <p role="status">Loading settings…</p>}
            {!selected && !query && overview}
            {selected && !title && <Alert type="warning">Settings group not found.</Alert>}
            {title && <section aria-label={title} key={selected}>
                <Header variant="h2">{title}</Header>
                <SpaceBetween size="l">
                    {target && catalog.some(item => item.key === target && isHidden(item)) && <Alert type="info">This setting is managed outside Settings. {catalog.find(item => item.key === target)?.description}</Alert>}
                    {selected === 'storage' && !loading && entries.length === 0 && <p>No file systems configured.</p>}
                    {selected === 'job-placement' && <Link href="#/soca/queues">Queue overrides in Manage jobs</Link>}
                    {selected === 'ai-access' && canCluster && <SpaceBetween direction="horizontal" size="m"><Link href="#/cluster/projects">Project access and budgets</Link><Link href="#/costs/all?view=ai">AI costs by user</Link></SpaceBetween>}
                    {selected === 'monitoring' && (canCluster || canJobs) && <p>To send past metrics to Datadog, use <Link href={`#${backfillLink}`} onFollow={event => {event.preventDefault(); navigate(backfillLink);}}>History backfill in Costs</Link>.</p>}
                    {selected === 'deployment' && <p>Upgrades and restarts are in <Link href="#/cluster/status">Operations</Link>.</p>}
                    {(SETTINGS_CARDS[selected] ?? []).map(card)}
                </SpaceBetween>
            </section>}
        </div>
    </div>;
}

export default function PortalSettings(props: any) {
    const context = AppContext.get();
    const [activeEditor, setActiveEditor] = useState<string | null>(null);
    const location = useLocation();
    const renderScheduler = (cluster: SettingsSource, desktop: SettingsSource) => hasAccess(context, 'jobs-admin')
        ? <SchedulerSettings {...props} renderSections={(scheduler: SettingsSource) => <SettingsGroups activeEditor={activeEditor} onEditingChange={setActiveEditor} cluster={cluster} desktop={desktop} scheduler={scheduler} pageProps={props}/>}/>
        : <SettingsGroups activeEditor={activeEditor} onEditingChange={setActiveEditor} cluster={cluster} desktop={desktop} pageProps={props}/>;
    const renderDesktop = (cluster: SettingsSource) => hasAccess(context, 'desktop-admin')
        ? <DesktopSettings {...props} renderSections={(desktop: SettingsSource) => renderScheduler(cluster, desktop)}/>
        : renderScheduler(cluster, EMPTY_SETTINGS);
    if (!hasAccess(context, 'cluster-admin') && !hasAccess(context, 'desktop-admin') && !hasAccess(context, 'jobs-admin')) return <Alert type="warning">Settings requires administrator access.</Alert>;
    const content = hasAccess(context, 'cluster-admin') ? <ClusterSettings {...props} activeEditor={activeEditor} onEditingChange={setActiveEditor} renderSections={renderDesktop}/> : renderDesktop(EMPTY_SETTINGS);
    // a group page names its group under Settings, as other admin pages name their parent
    const match = /^(\/cluster\/settings|\/virtual-desktop\/settings|\/soca\/settings)\/([^/]+)/.exec(location.pathname);
    const group = match && SETTINGS_GROUPS.find(([id]) => id === groupAlias(match[2]));
    const breadcrumbItems = match && group ? [{text: 'Settings', href: `#${match[1]}`}, {text: group[1], href: `#${match[1]}/${group[0]}`}] : undefined;
    return <IdeaAppLayout {...props} ideaPageId="settings" header={<Header variant="h1">Settings</Header>} contentType="default" content={content} breadcrumbItems={breadcrumbItems}/>;
}
