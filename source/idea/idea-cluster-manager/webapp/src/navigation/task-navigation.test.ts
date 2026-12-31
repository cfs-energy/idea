import {describe, expect, it, vi} from 'vitest';
import {initTestAppContext} from '../test-support';
import {IdeaSideNavHeader, IdeaSideNavItems} from './side-nav-items';
import {LANDING_PATHS, PORTAL_TASKS, legacyRoute, permittedViews, resolveTask} from './task-navigation';

function context(admin = false) {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
    vi.spyOn(context.auth(), 'isModuleAdmin').mockReturnValue(admin);
    const service = context.getClusterSettingsService();
    vi.spyOn(service, 'isVirtualDesktopDeployed').mockReturnValue(true);
    vi.spyOn(service, 'isSchedulerDeployed').mockReturnValue(true);
    vi.spyOn(service, 'isBastionHostDeployed').mockReturnValue(true);
    return context;
}

describe('portal navigation', () => {
    it('puts personal destinations first and has no administrative boundary for a plain user', () => {
        expect(IdeaSideNavItems(context()).map(item => 'text' in item && item.text)).toEqual(['Home', 'My desktops', 'My jobs', 'Files', 'SSH access', 'Costs']);
    });
    it('has one collapsible Administration boundary with tasks in order', () => {
        const items = IdeaSideNavItems(context(true));
        expect(items.slice(0, 6).map(item => 'text' in item && item.text)).toEqual(['Home', 'My desktops', 'My jobs', 'Files', 'SSH access', 'Costs']);
        expect(items[6]).toMatchObject({type: 'section', text: 'Administration', defaultExpanded: true});
        expect((items[6] as any).items.map((item: any) => item.text)).toEqual(['Manage desktops', 'Manage jobs', 'Images and applications', 'Projects', 'People and access', 'Operations', 'Settings']);
        expect(items).toHaveLength(7);
    });
    it('uses Dashboards only when a usable dashboard URL is configured, ignoring its custom title', () => {
        const ctx = context();
        const service = ctx.getClusterSettingsService();
        service.customDashboard = {enabled: true, title: 'Conflicting name', url: ''};
        expect(IdeaSideNavItems(ctx)).not.toContainEqual(expect.objectContaining({text: 'Dashboards'}));
        service.customDashboard.url = 'https://reports.example.org';
        expect(IdeaSideNavItems(ctx).at(-1)).toMatchObject({text: 'Dashboards', href: '#/home/custom-dashboard'});
        service.customDashboard.enabled = false;
        expect(IdeaSideNavItems(ctx)).not.toContainEqual(expect.objectContaining({text: 'Dashboards'}));
    });
    it('keeps module administrator views separate and removes undeployed modules', () => {
        const ctx = context();
        vi.spyOn(ctx.auth(), 'isModuleAdmin').mockImplementation(module => module === 'virtual-desktop-controller');
        const items = IdeaSideNavItems(ctx);
        expect((items.at(-1) as any).items.map((item: any) => item.text)).toEqual(['Manage desktops', 'Images and applications', 'People and access', 'Operations', 'Settings']);
        expect(permittedViews(PORTAL_TASKS.find(task => task.id === 'images-applications')!, ctx).map(view => view.label)).toEqual(['Software stacks', 'Images']);
        vi.spyOn(ctx.getClusterSettingsService(), 'isVirtualDesktopDeployed').mockReturnValue(false);
        expect(IdeaSideNavItems(ctx).some(item => item.type === 'section')).toBe(false);
        // the portal name links to Home, whatever else is deployed
        expect(IdeaSideNavHeader(ctx).href).toBe('#/home');
        vi.spyOn(ctx.auth(), 'hasModuleAccess').mockImplementation(module => module === 'cluster-manager');
        expect(IdeaSideNavHeader(ctx).href).toBe('#/home');
        expect(resolveTask('/home')?.task.id).toBe('home');
        expect(resolveTask('/home/file-browser')?.task.id).toBe('files');
    });
    it.each([
        ['/home/virtual-desktops', 'my-desktops', 'Owned'], ['/home/shared-desktops', 'my-desktops', 'Shared'],
        ['/home/active-jobs', 'my-jobs', 'Active'], ['/home/completed-jobs', 'my-jobs', 'Completed'],
        ['/dashboard', 'my-jobs', 'Active'], ['/home/script-workbench', 'my-jobs', 'Write script'], ['/soca/jobs/submit-job', 'my-jobs', 'Submit job'],
        ['/home/file-browser', 'files', 'Files'], ['/home/file-browser/tail', 'files', 'Files'], ['/home/ssh-access', 'ssh-access', 'SSH access'],
        ['/home/my-costs', 'costs', 'My costs'], ['/costs', 'costs', 'My costs'], ['/costs/all', 'costs', 'All costs'], ['/home/custom-dashboard', 'reports', 'Dashboards'],
        ['/virtual-desktop/dashboard', 'manage-desktops', 'Overview'], ['/virtual-desktop/sessions', 'manage-desktops', 'Sessions'],
        ['/virtual-desktop/sessions/session%2Fid', 'manage-desktops', 'Sessions'], ['/virtual-desktop/debug', 'manage-desktops', 'Diagnostics'],
        ['/virtual-desktop/software-stacks', 'images-applications', 'Software stacks'], ['/virtual-desktop/software-stacks/image-id', 'images-applications', 'Software stacks'],
        ['/virtual-desktop/permission-profiles', 'people-access', 'Desktop permissions'], ['/virtual-desktop/permission-profiles/profile-id', 'people-access', 'Desktop permissions'],
        ['/soca/active-jobs', 'manage-jobs', 'Active'], ['/soca/completed-jobs', 'manage-jobs', 'Completed'],
        ['/soca/queues', 'manage-jobs', 'Queues'], ['/soca/queues/create', 'manage-jobs', 'Queues'], ['/soca/queues/update', 'manage-jobs', 'Queues'],
        ['/soca/licenses', 'manage-jobs', 'Licenses'], ['/soca/licenses/create', 'manage-jobs', 'Licenses'], ['/soca/licenses/update', 'manage-jobs', 'Licenses'],
        ['/soca/applications', 'images-applications', 'Submission forms'], ['/soca/applications/create', 'images-applications', 'Submission forms'], ['/soca/applications/update', 'images-applications', 'Submission forms'],
        ['/soca/custom-amis', 'images-applications', 'Images'], ['/cluster/projects', 'projects', 'Projects'],
        ['/cluster/users', 'people-access', 'Users'], ['/cluster/groups', 'people-access', 'Groups'],
        ['/cluster/user-costs', 'costs', 'All costs'], ['/cluster/ai-usage', 'costs', 'All costs'], ['/cluster/status', 'operations', 'Health'],
        ['/cluster/settings', 'settings', 'Settings'], ['/virtual-desktop/settings', 'settings', 'Settings'], ['/soca/settings', 'settings', 'Settings'], ['/cluster/email-templates', 'settings', 'Settings'],
    ])('%s retains its task and local view', (path, task, view) => {
        const resolved = resolveTask(path, '?path=%2Fhome%2Fuser%2Fa%20b&job_id=123');
        expect(resolved?.task.id).toBe(task);
        expect(resolved?.view.label).toBe(view);
    });
    it('keeps account and authentication outside sidebar tasks and exposes the added local views', () => {
        expect(resolveTask('/home/account-settings')).toBeUndefined();
        expect(resolveTask('/auth/login')).toBeUndefined();
        expect(resolveTask('/soca/active-jobs', '?view=nodes')?.view.label).toBe('Nodes');
        expect(resolveTask('/cluster/users', '?view=reconciliation')?.view.label).toBe('Reconciliation runs');
        expect(resolveTask('/virtual-desktop/settings', '?view=services')?.task.id).toBe('operations');
        // the two ways to start a job are tabs of My jobs, so the strip shows where you are
        expect(resolveTask('/soca/jobs/submit-job')?.view.tab).toBe(true);
        expect(resolveTask('/home/script-workbench')?.view.tab).toBe(true);
    });
});

describe('Costs navigation', () => {
    it.each([
        ['operations only', false, true],
        ['ordinary', false, false],
        ['cluster administrator', true, true],
        ['module administrator', true, false],
        ['custom group capability', false, true]
    ])('%s gets one Costs entry, and All costs from the server grant', (_role, admin, allowed) => {
        const ctx = context(admin as boolean);
        vi.spyOn(ctx.auth(), 'canReadReporting').mockReturnValue(allowed as boolean);
        const items = IdeaSideNavItems(ctx);
        expect(items.filter(item => 'text' in item && item.text === 'Costs')).toEqual([{type: 'link', text: 'Costs', href: '#/costs'}]);
        expect(items.some(item => item.type === 'section' && item.text === 'Reporting')).toBe(false);
        expect(permittedViews(PORTAL_TASKS.find(task => task.id === 'costs')!, ctx).map(view => view.label)).toEqual(allowed ? ['My costs', 'All costs'] : ['My costs']);
    });
    it('keeps the landing choice id and moves its path', () => {
        expect(LANDING_PATHS['my-costs']).toBe('/costs');
    });
});

// Every cost page that came before Costs, old URL in, new URL out. Parameters not named here carry across.
describe('cost redirects', () => {
    it.each([
        ['/home/my-costs', '', '/costs', {}],
        ['/home/my-costs', '?period=last_month', '/costs', {period: 'last_month'}],
        ['/home/my-costs', '?tab=overview', '/costs', {view: 'overview'}],
        ['/home/my-costs', '?tab=jobs&period=custom&start_date=2026-11-01&end_date=2026-11-03', '/costs', {view: 'jobs', period: 'custom', start_date: '2026-11-01', end_date: '2026-11-03'}],
        ['/home/my-costs', '?tab=desktops', '/costs', {view: 'desktops'}],
        ['/home/my-costs', '?tab=storage', '/costs', {view: 'storage'}],
        ['/home/my-costs', '?facet=cost-jobs', '/costs', {view: 'jobs'}],
        ['/home/my-costs', '?facet=cost-desktops', '/costs', {view: 'desktops'}],
        ['/home/my-costs', '?facet=cost-disks', '/costs', {view: 'desktops'}],
        ['/home/my-costs', '?facet=cost-storage', '/costs', {view: 'storage'}],
        ['/home/my-costs', '?facet=cost-ai', '/costs', {view: 'ai'}],
        ['/home/my-costs', '?tab=storage&facet=cost-jobs', '/costs', {view: 'storage'}],
        ['/reporting', '', '/costs/all', {}],
        ['/reporting', '?table=overview&period=last_month', '/costs/all', {view: 'overview', period: 'last_month'}],
        ['/reporting', '?table=jobs', '/costs/all', {view: 'jobs'}],
        ['/reporting', '?table=desktops', '/costs/all', {view: 'desktops'}],
        ['/reporting', '?table=storage', '/costs/all', {view: 'storage'}],
        ['/reporting', '?table=user', '/costs/all', {view: 'breakdown', by: 'user'}],
        ['/reporting', '?table=project', '/costs/all', {view: 'breakdown', by: 'project'}],
        ['/reporting', '?table=breakdown', '/costs/all', {view: 'breakdown', by: 'user'}],
        ['/reporting', '?table=breakdown&group=project', '/costs/all', {view: 'breakdown', by: 'project'}],
        ['/reporting', '?compare=1&user=scientist-a&sort_by=jobs&descending=false', '/costs/all', {user: 'scientist-a', sort_by: 'jobs', descending: 'false'}],
        ['/reporting/facets', '?period=last_30_days', '/costs/all', {period: 'last_30_days'}],
        ['/reporting/jobs', '', '/costs/all', {view: 'jobs'}],
        ['/reporting/desktops', '', '/costs/all', {view: 'desktops'}],
        ['/reporting/storage', '', '/costs/all', {view: 'storage'}],
        ['/reporting/users', '', '/costs/all', {view: 'breakdown', by: 'user'}],
        ['/reporting/users', '?table=project', '/costs/all', {view: 'breakdown', by: 'project'}],
        ['/reporting/projects', '', '/costs/all', {view: 'breakdown', by: 'project'}],
        ['/reporting/projects', '?project=project-cedar', '/costs/all', {view: 'overview', project: 'project-cedar'}],
        ['/cluster/user-costs', '', '/costs/all', {view: 'breakdown', by: 'user', period: 'last_30_days'}],
        ['/cluster/user-costs', '?period=this_month', '/costs/all', {view: 'breakdown', by: 'user', period: 'this_month'}],
        ['/cluster/ai-usage', '', '/costs/all', {view: 'ai', period: 'last_30_days'}]
    ])('%s%s goes to %s', (path, search, target, params) => {
        const [pathname, query = ''] = legacyRoute(path, search)!.split('?');
        expect(pathname).toBe(target);
        expect(Object.fromEntries(new URLSearchParams(query))).toEqual(params);
    });
    it('leaves the new routes alone', () => {
        expect(legacyRoute('/costs', '?view=jobs')).toBeUndefined();
        expect(legacyRoute('/costs/all', '?view=breakdown&by=user')).toBeUndefined();
    });
});

describe('Operations and Costs ownership', () => {
    it('owns Health, Services and reconciliation in Operations', () => {
        const task = PORTAL_TASKS.find(item => item.id === 'operations')!;
        expect(task.views.map(item => item.label)).toEqual(['Health', 'Services', 'Reconciliation runs']);
        expect(PORTAL_TASKS.find(item => item.id === 'people-access')!.views.map(item => item.label)).not.toContain('Reconciliation runs');
        expect(resolveTask('/cluster/services')?.task.id).toBe('operations');
        expect(resolveTask('/cluster/reconciliation-runs')?.view.label).toBe('Reconciliation runs');
    });
    it.each(['cluster-manager', 'virtual-desktop-controller', 'scheduler'])('admits %s administrators to Services', module => {
        const ctx = context();
        vi.mocked(ctx.auth().isModuleAdmin).mockImplementation(name => name === module);
        expect(permittedViews(PORTAL_TASKS.find(item => item.id === 'operations')!, ctx).some(item => item.label === 'Services')).toBe(true);
        if (module === 'scheduler') vi.mocked(ctx.getClusterSettingsService().isSchedulerDeployed).mockReturnValue(false);
        if (module === 'virtual-desktop-controller') vi.mocked(ctx.getClusterSettingsService().isVirtualDesktopDeployed).mockReturnValue(false);
        expect(permittedViews(PORTAL_TASKS.find(item => item.id === 'operations')!, ctx).some(item => item.label === 'Services')).toBe(module === 'cluster-manager');
    });
    it('resolves only the historical service tabs as Operations', () => {
        expect(resolveTask('/virtual-desktop/settings', '?tab=controller')?.view.label).toBe('Services');
        expect(resolveTask('/soca/settings', '?tab=general')?.view.label).toBe('Services');
        expect(resolveTask('/virtual-desktop/settings', '?tab=general')?.task.id).toBe('settings');
        expect(resolveTask('/virtual-desktop/settings', '?tab=broker')?.task.id).toBe('settings');
        expect(resolveTask('/soca/settings', '?tab=cloudwatch-logs')?.task.id).toBe('settings');
        expect(resolveTask('/cluster/status', '?operation=backfill-history')?.task.id).toBe('settings');
        expect(resolveTask('/cluster/settings/costs')?.task.id).toBe('settings');
        expect(resolveTask('/soca/settings/cost-collection')?.task.id).toBe('settings');
    });
});
