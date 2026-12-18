import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import VirtualDesktopSessions, { costHeader } from './virtual-desktop-sessions';
import { initTestAppContext } from '../../test-support';
import MyCostsClient from '../../client/my-costs-client';

const SESSION = {
    idea_session_id: 'session-1',
    dcv_session_id: 'dcv-1',
    name: 'beamline',
    owner: 'someowner',
    state: 'READY',
    software_stack: { base_os: 'rocky9' },
    server: { instance_type: 'g5.xlarge' },
    created_on: '2020-01-01T00:00:00Z'
};

async function renderPage(listing: any[] = [SESSION], projects: any[] = []) {
    const context = initTestAppContext();
    const clients = context.client();
    vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockResolvedValue({ dcv_session: { max_root_volume_memory: 500 } });
    vi.spyOn(clients.projects(), 'listProjects').mockResolvedValue({ listing: projects } as any);
    const admin = clients.virtualDesktopAdmin();
    const listSessions = vi.spyOn(admin, 'listSessions').mockResolvedValue({ listing, paginator: {} } as any);
    const flashbarItems: any[] = [];
    render(
        <MemoryRouter>
            <VirtualDesktopSessions
                ideaPageId="virtual-desktop-sessions"

                onPageChange={() => {}}
                sideNavHeader={{ text: 'IDEA', href: '#/' }}
                sideNavItems={[]}
                onSideNavChange={() => {}}
                onFlashbarChange={(event: any) => flashbarItems.push(...event.items)}
                flashbarItems={[]}
            />
        </MemoryRouter>
    );
    await screen.findByText('beamline', {}, { timeout: 10000 });
    return { admin, clients, listSessions, flashbarItems, user: userEvent.setup() };
}

async function runAction(user: ReturnType<typeof userEvent.setup>, action: string) {
    await user.click(within(screen.getByText('beamline').closest('tr')!).getByRole('checkbox'));
    await user.click(await screen.findByRole('button', { name: 'Actions' }));
    await user.click(screen.getByRole('menuitem', { name: action }));
}

async function confirm(user: ReturnType<typeof userEvent.setup>, title: string) {
    // titles print in sentence case; the confirm button is the dialog's last
    const dialog = screen.getByRole('dialog', { name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'i') });
    await user.click(within(dialog).getAllByRole('button').at(-1)!);
}

describe('manage desktops', () => {
    afterEach(() => vi.restoreAllMocks());

    it('lists desktops of any age by default', async () => {
        const { listSessions } = await renderPage();
        expect(listSessions.mock.calls[0][0].date_range).toBeUndefined();
    });

    it('names a desktop by name and owner after an action, not by id', async () => {
        const { admin, user, flashbarItems } = await renderPage();
        vi.spyOn(admin, 'stopSessions').mockResolvedValue({ success: [], failed: [{ ...SESSION, failure_reason: 'Not running' }] } as any);
        await runAction(user, 'Stop/Hibernate Session(s)');
        await confirm(user, 'Stop or hibernate desktops');
        await waitFor(() => expect(flashbarItems.length).toBeGreaterThan(0));
        const { container } = render(<div>{flashbarItems[0].content}</div>);
        expect(container).toHaveTextContent('beamline (Owner: someowner) - Error: Not running');
        expect(container).not.toHaveTextContent('session-1');
    });

    it('says terminate throughout', async () => {
        const { user } = await renderPage();
        await runAction(user, 'Terminate Session(s)');
        expect(screen.getByRole('heading', {name: 'Terminate desktops'})).toBeInTheDocument();
        expect(screen.getByText('Are you sure you want to terminate below sessions:')).toBeInTheDocument();
        expect(screen.queryByText('Delete Sessions')).not.toBeInTheDocument();
    });

    it('shows why a desktop failed in the table', async () => {
        await renderPage([{ ...SESSION, state: 'ERROR', failure_reason: 'The host never started.' }]);
        expect(screen.getByText('The host never started.')).toBeInTheDocument();
    });

    it.each([
        ['a failed request', () => Promise.reject(new Error('Broker down')), 'Session health could not be loaded: Broker down'],
    ])('reports %s for session health', async (_name, answer, text) => {
        const { clients, user, flashbarItems } = await renderPage();
        vi.spyOn(clients.virtualDesktopDCV(), 'describeSessions').mockImplementation(answer as any);
        await runAction(user, 'Session(s) Health');
        await waitFor(() => expect(flashbarItems.map(item => item.content)).toContain(text));
    });

    it('says the broker has no record instead of an empty object', async () => {
        const { clients, user } = await renderPage();
        vi.spyOn(clients.virtualDesktopDCV(), 'describeSessions').mockResolvedValue({ response: { sessions: {} } } as any);
        await runAction(user, 'Session(s) Health');
        expect(await screen.findByText('The broker has no record of this session.')).toBeInTheDocument();
    });

    it('a plain stop does not force, so the state check still applies', async () => {
        const { admin, user } = await renderPage();
        const stopSessions = vi.spyOn(admin, 'stopSessions').mockResolvedValue({ success: [], failed: [] } as any);
        await runAction(user, 'Stop/Hibernate Session(s)');
        await confirm(user, 'Stop or hibernate desktops');
        await waitFor(() => expect(stopSessions).toHaveBeenCalled());
        expect(stopSessions.mock.calls[0][0].sessions![0].force).toBe(false);
    });

    it('a force stop still forces', async () => {
        const { admin, user } = await renderPage();
        const stopSessions = vi.spyOn(admin, 'stopSessions').mockResolvedValue({ success: [], failed: [] } as any);
        await runAction(user, 'Force Stop/Hibernate Session(s)');
        await confirm(user, 'Force stop or hibernate desktops');
        await waitFor(() => expect(stopSessions).toHaveBeenCalled());
        expect(stopSessions.mock.calls[0][0].sessions![0].force).toBe(true);
    });

    it('says why Connect failed instead of doing nothing', async () => {
        const { admin, user, flashbarItems } = await renderPage();
        vi.spyOn(admin, 'getSessionConnectionInfo').mockRejectedValue(new Error('Broker down'));
        await user.click(screen.getAllByText('Connect').find(node => !node.closest('thead'))!);
        await waitFor(() => expect(flashbarItems.map(item => item.content)).toContain('Could not connect to beamline: Broker down'));
    });

    it('opens the desktop for an admin, as administrator on Windows', async () => {
        const { admin, user } = await renderPage([{ ...SESSION, software_stack: { base_os: 'windows' } }]);
        const info = vi.spyOn(admin, 'getSessionConnectionInfo').mockResolvedValue({ connection_info: { endpoint: 'https://cluster.example', web_url_path: '/dcv', access_token: 'token', dcv_session_id: 'dcv-1' } } as any);
        const open = vi.spyOn(window, 'open').mockImplementation(() => ({}) as any);
        await user.click(screen.getAllByText('Connect').find(node => !node.closest('thead'))!);
        await waitFor(() => expect(open).toHaveBeenCalledWith('https://cluster.example/dcv?authToken=token#dcv-1'));
        expect(info.mock.calls[0][0].connection_info).toMatchObject({ idea_session_id: 'session-1', idea_session_owner: 'someowner', username: 'administrator' });
    });
});

describe('moving a desktop to another project', () => {
    afterEach(() => vi.restoreAllMocks());
    const STOPPED = { ...SESSION, state: 'STOPPED', project: { project_id: 'p-old' } };
    const PROJECTS = [{ project_id: 'p-old', title: 'Old project' }, { project_id: 'p-new', title: 'New project' }];

    const moveTo = async (answer: Promise<any>) => {
        const { admin, user, flashbarItems } = await renderPage([STOPPED], PROJECTS);
        const move = vi.spyOn(admin, 'moveSessionToProject').mockReturnValue(answer);
        await runAction(user, 'Move to another project');
        const dialog = within((await screen.findByText(/Move beamline to another project/)).closest('[role="dialog"]') as HTMLElement);
        await user.click(dialog.getByRole('button', { name: /Project/ }));
        expect(dialog.queryByRole('option', { name: /Old project/ })).toBeNull();
        await user.click(await dialog.findByRole('option', { name: /New project/ }));
        await user.click(dialog.getByRole('button', { name: 'Move' }));
        await waitFor(() => expect(move).toHaveBeenCalled());
        return { move, flashbarItems, dialog };
    };

    it('sends the desktop, its owner and the chosen project', async () => {
        const { move, flashbarItems } = await moveTo(Promise.resolve({ session: { ...STOPPED, project: { project_id: 'p-new' } } }));
        expect(move.mock.calls[0][0]).toEqual({ session: { idea_session_id: 'session-1', owner: 'someowner', project: { project_id: 'p-new' } } });
        await waitFor(() => expect(flashbarItems.map(item => item.content)).toContain('Moved beamline (Owner: someowner) to New project.'));
    });

    it('shows the refusal as the server words it', async () => {
        const refusal = Promise.reject({ errorCode: 'INVALID_PARAMS', message: 'someowner is not a member of New project.' });
        refusal.catch(() => {});
        const { dialog } = await moveTo(refusal);
        expect(await dialog.findByText('someowner is not a member of New project.')).toBeInTheDocument();
    });

    it('is offered only for one stopped desktop', async () => {
        const { user } = await renderPage();
        await user.click(within(screen.getByText('beamline').closest('tr')!).getByRole('checkbox'));
        await user.click(await screen.findByRole('button', { name: 'Actions' }));
        expect(screen.getByRole('menuitem', { name: /Move to another project/ })).toHaveAttribute('aria-disabled', 'true');
    });
});

describe('filters from the URL', () => {
    afterEach(() => vi.restoreAllMocks());

    it('lists only the sessions the overview link names, and clears back to all', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockResolvedValue({});
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({ listing: [] } as any);
        const listSessions = vi.spyOn(context.client().virtualDesktopAdmin(), 'listSessions').mockResolvedValue({ listing: [SESSION], paginator: {} } as any);
        render(
            <MemoryRouter initialEntries={['/virtual-desktop/sessions?state=READY,RESUMING&instance_type=g5.xlarge&q=%22beamline%22&owner=someone']}>
                <VirtualDesktopSessions ideaPageId="virtual-desktop-sessions" onPageChange={() => {}}
                                        sideNavHeader={{ text: 'IDEA', href: '#/' }} sideNavItems={[]} onSideNavChange={() => {}} onFlashbarChange={() => {}} flashbarItems={[]}/>
            </MemoryRouter>
        );
        await screen.findByText('beamline', {}, { timeout: 10000 });
        // unknown keys (owner) do not pass through
        expect(listSessions.mock.calls[0][0].filters).toEqual([
            { key: 'state', value: ['READY', 'RESUMING'] },
            { key: 'instance_type', value: ['g5.xlarge'] },
            { key: '$all', value: '"beamline"' }
        ]);
        expect(screen.getByText(/Filtered by state Ready or Starting, instance type g5.xlarge, search "beamline"/)).toBeInTheDocument();
        listSessions.mockClear();
        await userEvent.setup().click(screen.getByRole('button', { name: 'Clear filter' }));
        await waitFor(() => expect(listSessions).toHaveBeenCalled());
        expect(listSessions.mock.calls.at(-1)![0].filters).toEqual([]);
        expect(screen.queryByText(/Filtered by/)).toBeNull();
    });
});

describe('desktop cost on the admin list', () => {
    afterEach(() => vi.restoreAllMocks());

    it('names the window in the column head and puts rate and cost on one line, in the last column', async () => {
        // the summary prices the size at $1.25/h and this desktop at $10.00 for 8 hours this month
        vi.spyOn(MyCostsClient.prototype, 'getUserSummary').mockResolvedValue({
            currency: 'USD', window: 'month',
            desktops: { sessions: [{ idea_session_id: 'session-1', instance_type: 'g5.xlarge', hours: 8, cost: 10 }] }
        } as any);
        await renderPage();
        const cell = await screen.findByText('$1.25/h', {}, { timeout: 10000 });
        const line = cell.closest('.vd-cost')!;
        expect(line).toHaveTextContent('$1.25/h · $10.00');
        const heads = screen.getAllByRole('columnheader');
        expect(heads[heads.length - 1]).toHaveTextContent(costHeader('month'));
    });

    it('says which window the second figure covers', () => {
        expect(costHeader(undefined)).toBe('Cost');
        expect(costHeader('month', new Date(2026, 11, 16))).toBe('Cost, Dec');
        expect(costHeader('last_30_days')).toBe('Cost, 30 days');
    });
});
