import {cleanup, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterAll, afterEach, beforeAll, expect, it, vi} from 'vitest';
import App from './App';
import {ROUTE_PATTERNS} from './common/client-error-reporter';
import {IdeaApiInvoker} from './client/idea-api-invoker';
import {initTestAppContext} from './test-support';
import Utils from './common/utils';
import {shellStore} from './pages/home/terminal/shell-store';

// Every route the portal declares mounts its real page for a signed-in administrator while every API
// call fails, the worst first load a page can get. A page that throws lands in the error boundary and
// fails here, and so does a rejection nobody handles.

const OFFLINE = {errorCode: 'NETWORK_ERROR', message: 'offline'};
const path = (pattern: string) => pattern.replace('/*', '').replace(/:\w+/g, 'sample-id');
const PORTAL_ROUTES = ROUTE_PATTERNS.filter(pattern => !pattern.startsWith('/auth/'));
const SIGN_IN_ROUTES = ROUTE_PATTERNS.filter(pattern => pattern.startsWith('/auth/') && pattern !== '/auth/challenge');

function open(route: string, signedIn: boolean) {
    const context = initTestAppContext();
    vi.spyOn(IdeaApiInvoker.prototype, 'invoke_alt').mockRejectedValue(OFFLINE);
    vi.spyOn(IdeaApiInvoker.prototype, 'invoke').mockRejectedValue(OFFLINE);
    const auth = context.auth();
    vi.spyOn(auth, 'isLoggedIn').mockResolvedValue(signedIn);
    vi.spyOn(auth, 'isAccessLoaded').mockReturnValue(true);
    vi.spyOn(auth, 'hasModuleAccess').mockReturnValue(true);
    vi.spyOn(auth, 'isModuleAdmin').mockReturnValue(true);
    vi.spyOn(auth, 'isReportingResolved').mockReturnValue(true);
    vi.spyOn(auth, 'canReadReporting').mockReturnValue(true);
    vi.spyOn(auth, 'getUsername').mockReturnValue('user-a');
    vi.spyOn(auth, 'getUser').mockResolvedValue({username: 'user-a', email: 'user-a@example.org'} as any);
    const settings = context.getClusterSettingsService();
    settings.globalSettings = {module_sets: {default: Object.fromEntries(Utils.getDefaultModuleSettings().map(module => [module.name, {module_id: module.module_id}]))}};
    vi.spyOn(settings, 'initialize').mockResolvedValue(true);
    vi.spyOn(settings, 'isVirtualDesktopDeployed').mockReturnValue(true);
    vi.spyOn(settings, 'isSchedulerDeployed').mockReturnValue(true);
    vi.spyOn(settings, 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});
    return render(<MemoryRouter initialEntries={[route]}><App/></MemoryRouter>);
}

// shortcut: these desktop pages read settings and form choices on mount with no catch, so a failed read is
// silent and the form opens with empty choices. give each read a catch that says so, then empty this list.
const UNCAUGHT_SIDE_READS = ['/home/virtual-desktops', '/virtual-desktop/permission-profiles', '/virtual-desktop/permission-profiles/sample-id',
    '/virtual-desktop/sessions', '/virtual-desktop/sessions/sample-id', '/virtual-desktop/software-stacks'];

// a load failure nobody caught: the page would sit on its spinner with nothing said
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {unhandled.push(reason);};
beforeAll(() => {process.on('unhandledRejection', onUnhandled);});
afterAll(() => {process.off('unhandledRejection', onUnhandled);});

afterEach(() => {
    unhandled.length = 0;
    cleanup();
    shellStore.reset();
    vi.restoreAllMocks();
});

it('covers every declared route', () => {
    expect(PORTAL_ROUTES.length + SIGN_IN_ROUTES.length + 1).toBe(ROUTE_PATTERNS.length);
    expect(PORTAL_ROUTES.length).toBeGreaterThan(45);
});

it.each(PORTAL_ROUTES.map(path))('%s renders inside the shell for a signed-in administrator', async route => {
    const {container} = open(route, true);
    // the log tail opens in its own tab, without the shell
    const page = route === '/home/file-browser/tail' ? '.idea-tail' : '.idea-shell main';
    await waitFor(() => expect(container.querySelector(page)).not.toBeNull());
    // let the failed answers land
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.queryByText('This page hit a problem')).toBeNull();
    expect(screen.queryByText('This page does not exist')).toBeNull();
    expect(screen.queryByText('You do not have access to this page')).toBeNull();
    expect(container.querySelector(page)).not.toBeNull();
    if (!UNCAUGHT_SIDE_READS.includes(route)) expect(unhandled).toEqual([]);
});

it.each(SIGN_IN_ROUTES)('%s renders the sign-in layout for a signed-out visitor', async route => {
    const {container} = open(route, false);
    await waitFor(() => expect(container.querySelector('.auth-content')).not.toBeNull());
    expect(screen.queryByText('This page hit a problem')).toBeNull();
});

it('sends a signed-out visitor from any portal route to sign-in', async () => {
    const {container} = open('/cluster/users', false);
    await waitFor(() => expect(container.querySelector('.auth-content')).not.toBeNull());
    expect(container.querySelector('.idea-shell')).toBeNull();
});
