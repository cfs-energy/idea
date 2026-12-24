import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import VirtualDesktopPermissionProfiles from './virtual-desktop-permission-profiles';
import VirtualDesktopDashboard, { runningRate, runningRateByOwner } from './virtual-desktop-dashboard';
import UpdateSessionPermissionModal from './forms/virtual-desktop-update-session-permissions-form';
import React from 'react';
import { initTestAppContext } from '../../test-support';

const PAGE_PROPS = {



    onPageChange: () => {},
    sideNavHeader: { text: 'IDEA', href: '#/' },
    sideNavItems: [],
    onSideNavChange: () => {},
    onFlashbarChange: () => {},
    flashbarItems: []
} as any;

describe('permission profiles', () => {
    afterEach(() => vi.restoreAllMocks());

    it('offers no search box, because the listing cannot search', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockResolvedValue({});
        vi.spyOn(context.client().virtualDesktopUtils(), 'getBasePermissions').mockResolvedValue({ permissions: [] } as any);
        vi.spyOn(context.client().virtualDesktopUtils(), 'listPermissionProfiles').mockResolvedValue({ listing: [{ profile_id: 'view', title: 'View only' }], paginator: {} } as any);
        render(<MemoryRouter><VirtualDesktopPermissionProfiles ideaPageId="virtual-desktop-permission-profiles" {...PAGE_PROPS}/></MemoryRouter>);
        await screen.findByText('View only', {}, { timeout: 10000 });
        expect(screen.queryByRole('searchbox')).toBeNull();
        expect(screen.queryByRole('textbox')).toBeNull();
    });
});

describe('dashboard', () => {
    afterEach(() => vi.restoreAllMocks());

    const AGGREGATIONS = {
        state: { buckets: [{ key: 'READY', doc_count: 4 }, { key: 'STOPPED', doc_count: 2 }, { key: 'PROVISIONING', doc_count: 1 }, { key: 'RESUMING', doc_count: 1 }, { key: 'ERROR', doc_count: 1 }] },
        instance_type: { buckets: [{ key: 'g5.xlarge', doc_count: 6 }, { key: 'm6i.large', doc_count: 3 }], sum_other_doc_count: 0 },
        base_os: { buckets: [{ key: 'rocky9', doc_count: 9 }] },
        project: { buckets: [{ key: 'beamline', doc_count: 9 }] },
        availability_zone: { buckets: [] },
        software_stack: { buckets: [{ key: 'ss-1', doc_count: 9, name: { buckets: [{ key: 'Rocky 9 GPU', doc_count: 9 }] } }] },
        running: { doc_count: 6, owners: { buckets: [{ key: 'alice', doc_count: 6, types: { buckets: [{ key: 'g5.xlarge', doc_count: 4, os: { buckets: [{ key: 'rocky9', doc_count: 4 }] } }, { key: 'm6i.large', doc_count: 2, os: { buckets: [{ key: 'rocky9', doc_count: 2 }] } }] } }] } }
    };
    const INSIGHTS = { currency: 'USD', billed_through: '2026-12-12', fallback_estimate: false, desktops: { cost: '1520.40', hours: 1000 } };
    const SUMMARY = { currency: 'USD', desktops: { sessions: [{ idea_session_id: 's1', instance_type: 'g5.xlarge', hours: 10, cost: 10 }] } };

    const mockMoney = (context: any) => {
        vi.spyOn(context.reporting(), 'getInsights').mockResolvedValue(INSIGHTS as any);
        vi.spyOn(context.client().myCosts(), 'getUserSummary').mockResolvedValue(SUMMARY as any);
    };

    const renderDashboard = async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockResolvedValue({ opensearch: { dcv_session: { alias: 'sessions' } } });
        vi.spyOn(context.getClusterSettingsService(), 'getModuleInfo').mockReturnValue({} as any);
        // a desktop admin, so the shell shows the Manage desktops tabs
        vi.spyOn(context.getClusterSettingsService(), 'isVirtualDesktopDeployed').mockReturnValue(true);
        vi.spyOn(context.auth(), 'isModuleAdmin').mockReturnValue(true);
        mockMoney(context);
        const query = vi.spyOn(context.client().analytics(), 'queryOpenSearch').mockResolvedValue({ data: { aggregations: AGGREGATIONS } } as any);
        const { container } = render(<MemoryRouter initialEntries={['/virtual-desktop/dashboard']}><VirtualDesktopDashboard ideaPageId="virtual-desktop-dashboard" {...PAGE_PROPS}/></MemoryRouter>);
        await screen.findByRole('img', { name: /^Session state/ }, { timeout: 10000 });
        await waitFor(() => expect(container.querySelector('.vd-overview[aria-busy="false"]')).not.toBeNull());
        return { container, query };
    };

    it('leads with the total, the state bar and what desktops cost, with no duplicate tiles', async () => {
        const { container } = await renderDashboard();
        expect(screen.getByRole('heading', { level: 2, name: '9 desktop sessions' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: '9' })).toHaveAttribute('href', '#/virtual-desktop/sessions');
        // the same words and groups as the table rows and the sessions summary
        expect(screen.getByRole('img', { name: 'Session state: Ready 4 · Setting up 1 · Starting 1 · Stopped 2 · Failed 1' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /Setting up/ })).toHaveAttribute('href', '#/virtual-desktop/sessions?state=PROVISIONING%2CCREATING%2CINITIALIZING');
        expect(screen.getByRole('link', { name: /Starting/ })).toHaveAttribute('href', '#/virtual-desktop/sessions?state=RESUMING');
        expect(screen.queryByRole('list', { name: 'Session counts' })).toBeNull();
        // g5.xlarge at its recorded $1/h, m6i.large at the month's average $1.5204/h
        expect(await screen.findByText('≈ $7.04/h')).toBeInTheDocument();
        expect(screen.getByText("6 running · 2 at the month's average rate")).toBeInTheDocument();
        expect(screen.getByRole('link', { name: '$1,520' })).toHaveAttribute('href', '#/reporting/desktops?period=this_month');
        expect(screen.getByText('Billed through Dec 12, then estimated')).toBeInTheDocument();
        expect(container.querySelector('.ui-chart')).toBeNull();
        expect(screen.queryByText('READY')).toBeNull();
        expect(screen.getAllByRole('heading', { level: 1 }).map(heading => heading.textContent)).toEqual(['Manage desktops']);
        // the tab names the view; a second Overview heading under it is the duplicate
        expect(screen.getByRole('tab', { name: 'Overview' })).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull();
        // the Sessions tab already goes there
        expect(screen.queryByRole('button', { name: 'View sessions' })).toBeNull();
    });

    it('prices running desktops by size, falls back to the average, and never counts an unknown rate as zero', () => {
        const rates = new Map([['g5.xlarge', 1.2]]);
        expect(runningRate([{ key: 'g5.xlarge', doc_count: 2 }], rates)).toEqual({ count: 2, rate: 2.4, averaged: 0, unpriced: 0 });
        expect(runningRate([{ key: 'g5.xlarge', doc_count: 1 }, { key: 't3.large', doc_count: 1 }], rates, 0.5)).toEqual({ count: 2, rate: 1.7, averaged: 1, unpriced: 0 });
        expect(runningRate([{ key: 't3.large', doc_count: 3 }], rates)).toEqual({ count: 3, rate: null, averaged: 0, unpriced: 3 });
        expect(runningRate([], rates)).toEqual({ count: 0, rate: null, averaged: 0, unpriced: 0 });
    });

    it('prices each running desktop at its owner\'s rate, so the overview total is the sum the Sessions list shows', () => {
        const rate = (value: number) => ({ currency: 'USD', bySession: new Map(), rates: new Map([['g5.xlarge', value]]) });
        const costs = new Map([['alice', rate(1)], ['bob', rate(3)]]);
        const owners = [{ key: 'alice', doc_count: 2, types: { buckets: [{ key: 'g5.xlarge', doc_count: 2, os: { buckets: [{ key: 'rocky9', doc_count: 2 }] } }] } }, { key: 'bob', doc_count: 1, types: { buckets: [{ key: 'g5.xlarge', doc_count: 1, os: { buckets: [{ key: 'rocky9', doc_count: 1 }] } }] } }];
        // the Sessions list sums owner rate per running row: 1 + 1 + 3
        expect(runningRateByOwner(owners, costs)).toEqual({ count: 3, rate: 5, averaged: 0, unpriced: 0 });
        // an owner whose summary could not be read falls back to the average, never zero
        expect(runningRateByOwner(owners, new Map([['alice', rate(1)]]), 2)).toEqual({ count: 3, rate: 4, averaged: 1, unpriced: 0 });
        expect(runningRateByOwner(owners, new Map())).toEqual({ count: 3, rate: null, averaged: 0, unpriced: 3 });
    });

    it('adds the rates as the Sessions list shows them, to the cent', () => {
        // 0.1249 and 0.1249 show as $0.12 each: the total is $0.24, not the raw sum $0.2498 read as $0.25
        const rate = (value: number) => ({ currency: 'USD', bySession: new Map(), rates: new Map([['t3.large', value]]) });
        const owners = [{ key: 'a', doc_count: 1, types: { buckets: [{ key: 't3.large', doc_count: 1, os: { buckets: [{ key: 'rocky9', doc_count: 1 }] } }] } }, { key: 'b', doc_count: 1, types: { buckets: [{ key: 't3.large', doc_count: 1, os: { buckets: [{ key: 'rocky9', doc_count: 1 }] } }] } }];
        expect(runningRateByOwner(owners, new Map([['a', rate(0.1249)], ['b', rate(0.1249)]])).rate).toBeCloseTo(0.24, 10);
    });

    it('prices a Windows desktop at the Windows rate of its size', () => {
        const costs = new Map([['alice', { currency: 'USD', bySession: new Map(), rates: new Map([['m7i.2xlarge', 0.4], ['windows:m7i.2xlarge', 0.77]]) }]]);
        const owners = [{ key: 'alice', doc_count: 2, types: { buckets: [{ key: 'm7i.2xlarge', doc_count: 2, os: { buckets: [{ key: 'rocky9', doc_count: 1 }, { key: 'windows2022', doc_count: 1 }] } }] } }];
        expect(runningRateByOwner(owners, costs)).toEqual({ count: 2, rate: 1.17, averaged: 0, unpriced: 0 });
    });

    it('says the cost report is unavailable instead of showing zero', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockResolvedValue({ opensearch: { dcv_session: { alias: 'sessions' } } });
        vi.spyOn(context.client().analytics(), 'queryOpenSearch').mockResolvedValue({ data: { aggregations: AGGREGATIONS } } as any);
        vi.spyOn(context.reporting(), 'getInsights').mockRejectedValue(new Error('Access denied'));
        vi.spyOn(context.client().myCosts(), 'getUserSummary').mockResolvedValue(SUMMARY as any);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        render(<MemoryRouter><VirtualDesktopDashboard ideaPageId="virtual-desktop-dashboard" {...PAGE_PROPS}/></MemoryRouter>);
        expect(await screen.findByText(/Unavailable: the cost report could not be read/, {}, { timeout: 10000 })).toBeInTheDocument();
        expect(screen.queryByText('$0.00')).toBeNull();
    });

    it('links breakdown rows to sessions filtered by that value', async () => {
        await renderDashboard();
        expect(screen.getByRole('link', { name: 'g5.xlarge: 6 (67%)' })).toHaveAttribute('href', '#/virtual-desktop/sessions?instance_type=g5.xlarge');
        expect(screen.getByRole('link', { name: 'Rocky Linux 9: 9 (100%)' })).toHaveAttribute('href', '#/virtual-desktop/sessions?base_os=rocky9');
        expect(screen.getByRole('link', { name: 'Rocky 9 GPU: 9 (100%)' })).toHaveAttribute('href', '#/virtual-desktop/sessions?stack_id=ss-1');
        expect(screen.getByRole('link', { name: 'beamline: 9 (100%)' })).toHaveAttribute('href', '#/virtual-desktop/sessions?q=%22beamline%22');
    });

    it('reads every breakdown in one query, past the first ten values, and refresh reads again', async () => {
        const { query } = await renderDashboard();
        expect(query).toHaveBeenCalledTimes(1);
        for (const aggregation of Object.values((query.mock.calls[0][0] as any).data.body.aggs) as any[]) {
            expect((aggregation.terms ?? aggregation.aggs.owners.terms).size).toBeGreaterThan(10);
        }
        await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }));
        await waitFor(() => expect(query).toHaveBeenCalledTimes(2));
    });

    it('retries when the counts fail', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockResolvedValue({ opensearch: { dcv_session: { alias: 'sessions' } } });
        const query = vi.spyOn(context.client().analytics(), 'queryOpenSearch').mockRejectedValueOnce(new Error('down')).mockResolvedValue({ data: { aggregations: AGGREGATIONS } } as any);
        mockMoney(context);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        render(<MemoryRouter><VirtualDesktopDashboard ideaPageId="virtual-desktop-dashboard" {...PAGE_PROPS}/></MemoryRouter>);
        expect(await screen.findByText('Session counts are unavailable', {}, { timeout: 10000 })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Sessions' })).toHaveAttribute('href', '#/virtual-desktop/sessions');
        await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByRole('img', { name: /^Session state/ })).toBeInTheDocument();
        expect(query).toHaveBeenCalledTimes(2);
    });

    it('says the settings failed instead of drawing empty charts', async () => {
        const context = initTestAppContext();
        const settings = vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockRejectedValueOnce(new Error('down'));
        mockMoney(context);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        render(<MemoryRouter><VirtualDesktopDashboard ideaPageId="virtual-desktop-dashboard" {...PAGE_PROPS}/></MemoryRouter>);
        expect(await screen.findByText(/settings could not be loaded/, {}, { timeout: 10000 })).toBeInTheDocument();
        settings.mockResolvedValue({ opensearch: { dcv_session: { alias: 'sessions' } } });
        vi.spyOn(context.client().analytics(), 'queryOpenSearch').mockResolvedValue({ data: {} } as any);
        await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.queryByText(/settings could not be loaded/)).toBeNull());
    });
});

describe('sharing a desktop', () => {
    afterEach(() => vi.restoreAllMocks());

    const SESSION = { idea_session_id: 'session-1', name: 'beamline', owner: 'someowner', project: { project_id: 'p1' } };

    const setup = () => {
        const clients = initTestAppContext().client();
        vi.spyOn(clients.projects(), 'getProject').mockResolvedValue({ project: { ldap_groups: ['group-a'] } } as any);
        vi.spyOn(clients.auth(), 'listUsersInGroup').mockResolvedValue({ listing: [], paginator: {} } as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listPermissionProfiles').mockResolvedValue({ listing: [] } as any);
        return vi.spyOn(clients.virtualDesktop(), 'listSessionPermissions');
    };

    const open = async () => {
        const modal = React.createRef<UpdateSessionPermissionModal>();
        render(<UpdateSessionPermissionModal ref={modal} session={SESSION} onCancel={() => {}} onSubmit={() => Promise.resolve(true)}/>);
        await act(async () => modal.current!.showModal());
    };

    it('reads everyone who has access, not the first ten', async () => {
        const list = setup().mockResolvedValue({ listing: [] } as any);
        await open();
        await waitFor(() => expect(list).toHaveBeenCalled());
        expect(list.mock.calls[0][0].paginator?.page_size).toBe(100);
    });

    describe('saving', () => {
        const GRANT = {idea_session_id: 'session-1', actor_name: 'marker-user', actor_type: 'USER', expiry_date: '2030-01-01T00:00:00Z', permission_profile: {profile_id: 'view'}};
        const saveWith = async () => {
            const clients = initTestAppContext().client();
            vi.spyOn(clients.projects(), 'getProject').mockResolvedValue({project: {ldap_groups: ['group-a']}} as any);
            vi.spyOn(clients.auth(), 'listUsersInGroup').mockResolvedValue({listing: [{username: 'marker-user', additional_groups: ['vdc-users-module-group']}], paginator: {}} as any);
            vi.spyOn(clients.virtualDesktopUtils(), 'listPermissionProfiles').mockResolvedValue({listing: [{profile_id: 'view', title: 'View only'}, {profile_id: 'full', title: 'Full control'}]} as any);
            vi.spyOn(clients.virtualDesktop(), 'listSessionPermissions').mockResolvedValue({listing: [GRANT], paginator: {total: 1}} as any);
            const submit = vi.fn().mockResolvedValue(true);
            const modal = React.createRef<UpdateSessionPermissionModal>();
            render(<UpdateSessionPermissionModal ref={modal} session={SESSION} onCancel={() => {}} onSubmit={submit}/>);
            await act(async () => modal.current!.showModal());
            await screen.findByText('View only');
            return {submit, modal};
        };

        it('sends nothing for a grant that was not edited', async () => {
            const {submit} = await saveWith();
            await userEvent.setup().click(screen.getByRole('button', {name: 'Save'}));
            await waitFor(() => expect(submit).toHaveBeenCalled());
            expect(submit).toHaveBeenCalledWith([], [], []);
        });

        it('sends the recipient each row shows, and refuses a recipient named twice', async () => {
            const clients = initTestAppContext().client();
            vi.spyOn(clients.projects(), 'getProject').mockResolvedValue({project: {ldap_groups: ['group-a']}} as any);
            vi.spyOn(clients.auth(), 'listUsersInGroup').mockResolvedValue({listing: ['marker-a', 'marker-b'].map(username => ({username, additional_groups: ['vdc-users-module-group']})), paginator: {}} as any);
            vi.spyOn(clients.virtualDesktopUtils(), 'listPermissionProfiles').mockResolvedValue({listing: [{profile_id: 'view', title: 'View only'}]} as any);
            vi.spyOn(clients.virtualDesktop(), 'listSessionPermissions').mockResolvedValue({listing: [{...GRANT, actor_name: 'marker-b'}], paginator: {total: 1}} as any);
            const submit = vi.fn().mockResolvedValue(true);
            const modal = React.createRef<UpdateSessionPermissionModal>();
            render(<UpdateSessionPermissionModal ref={modal} session={SESSION} onCancel={() => {}} onSubmit={submit}/>);
            await act(async () => modal.current!.showModal());
            await screen.findByText('View only');
            const newRow = () => Object.keys(modal.current!.rowRegistry).find(key => !modal.current!.state.allRows[key].existing)!;
            await act(async () => modal.current!.createNewRow());
            await waitFor(() => expect(newRow()).toBeDefined());
            const actor = () => modal.current!.rowRegistry[newRow()].registry['actor'];
            const choose = async (username: string) => act(async () => {
                actor().setState({value: username}, () => modal.current!.onStateChange({param: actor().props.param, value: username, ref: actor()} as any));
            });
            await choose('marker-a');
            await choose('marker-b');
            for (const field of Object.values(modal.current!.rowRegistry[newRow()].registry)) {
                if (field.props.param.name !== 'actor') await act(async () => field.setState({value: field.props.param.name === 'expiry-date' ? '2031-01-01' : 'view'}));
            }
            const user = userEvent.setup();
            await user.click(screen.getByRole('button', {name: 'Save'}));
            expect(await screen.findByText('marker-b is listed more than once. Remove one of the rows, then save.')).toBeInTheDocument();
            expect(submit).not.toHaveBeenCalled();
            await act(async () => actor().setState({value: 'marker-a'}));
            await user.click(screen.getByRole('button', {name: 'Save'}));
            await waitFor(() => expect(submit).toHaveBeenCalled());
            expect(submit.mock.calls[0][0].map((permission: any) => permission.actor_name)).toEqual(['marker-a']);
        });

        it('shares with a group as a group, never as the user with the same name', async () => {
            const clients = initTestAppContext().client();
            vi.spyOn(clients.projects(), 'getProject').mockResolvedValue({project: {ldap_groups: ['physics']}} as any);
            vi.spyOn(clients.auth(), 'listUsersInGroup').mockResolvedValue({listing: [{username: 'physics', additional_groups: ['vdc-users-module-group']}], paginator: {}} as any);
            vi.spyOn(clients.virtualDesktopUtils(), 'listPermissionProfiles').mockResolvedValue({listing: [{profile_id: 'view', title: 'View only'}]} as any);
            vi.spyOn(clients.virtualDesktop(), 'listSessionPermissions').mockResolvedValue({listing: [{...GRANT, actor_name: 'group:chemistry', actor_type: 'GROUP'}], paginator: {total: 1}} as any);
            const submit = vi.fn().mockResolvedValue(true);
            const modal = React.createRef<UpdateSessionPermissionModal>();
            render(<UpdateSessionPermissionModal ref={modal} session={SESSION} onCancel={() => {}} onSubmit={submit}/>);
            await act(async () => modal.current!.showModal());
            await screen.findByText('View only');
            // the stored group share keeps its group: key on screen, so it cannot read as a user
            expect(await screen.findByDisplayValue('group:chemistry')).toBeInTheDocument();
            await act(async () => modal.current!.createNewRow());
            const newRow = () => Object.keys(modal.current!.rowRegistry).find(key => !modal.current!.state.allRows[key].existing)!;
            await waitFor(() => expect(newRow()).toBeDefined());
            const row = modal.current!.rowRegistry[newRow()];
            const choices = row.registry['actor'].props.param.choices!.map(choice => [choice.title, choice.value]);
            expect(choices).toEqual(expect.arrayContaining([['physics', 'physics'], ['Group: physics', 'group:physics'], ['Group: chemistry', 'group:chemistry']]));
            for (const [name, value] of [['actor', 'group:physics'], ['permission-profile', 'view'], ['expiry-date', '2031-01-01']]) {
                const field = row.registry[name];
                await act(async () => field.setState({value}, () => modal.current!.onStateChange({param: field.props.param, value, ref: field} as any)));
            }
            await userEvent.setup().click(screen.getByRole('button', {name: 'Save'}));
            await waitFor(() => expect(submit).toHaveBeenCalled());
            const [created, updated, deleted] = submit.mock.calls[0];
            expect(created.map((permission: any) => [permission.actor_name, permission.actor_type])).toEqual([['group:physics', 'GROUP']]);
            expect(updated).toEqual([]);
            expect(deleted).toEqual([]);
        });

        it('sends an edited grant as an update', async () => {
            const {submit} = await saveWith();
            const user = userEvent.setup();
            await user.click(screen.getByText('View only'));
            await user.click(await screen.findByText('Full control'));
            await user.click(screen.getByRole('button', {name: 'Save'}));
            await waitFor(() => expect(submit).toHaveBeenCalled());
            const [created, updated, deleted] = submit.mock.calls[0];
            expect(created).toEqual([]);
            expect(deleted).toEqual([]);
            expect(updated.map((permission: any) => permission.permission_profile.profile_id)).toEqual(['full']);
        });
    });

    it('offers the recipients the server accepts, from every page, and no partial list', async () => {
        const clients = initTestAppContext().client();
        vi.spyOn(clients.projects(), 'getProject').mockResolvedValue({project: {ldap_groups: ['group-a']}} as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listPermissionProfiles').mockResolvedValue({listing: []} as any);
        vi.spyOn(clients.virtualDesktop(), 'listSessionPermissions').mockResolvedValue({listing: [], paginator: {total: 0}} as any);
        const members = vi.spyOn(clients.auth(), 'listUsersInGroup')
            .mockResolvedValueOnce({listing: [{username: 'clusteradmin-marker', additional_groups: []}, {username: 'marker-a', additional_groups: ['vdc-users-module-group']}], paginator: {cursor: 'next'}} as any)
            .mockResolvedValueOnce({listing: [{username: 'marker-a', additional_groups: ['vdc-users-module-group']}, {username: 'marker-b', additional_groups: ['vdc-administrators-module-group']}], paginator: {}} as any);
        const modal = React.createRef<UpdateSessionPermissionModal>();
        render(<UpdateSessionPermissionModal ref={modal} session={SESSION} onCancel={() => {}} onSubmit={() => Promise.resolve(true)}/>);
        await waitFor(() => expect(modal.current!.state.userListLoaded).toBe(true));
        expect(modal.current!.state.users.map(user => user.username)).toEqual(['marker-a', 'marker-b']);
        expect(members).toHaveBeenCalledTimes(2);
    });

    it('keeps Save unavailable when a page of recipients fails', async () => {
        const clients = initTestAppContext().client();
        vi.spyOn(clients.projects(), 'getProject').mockResolvedValue({project: {ldap_groups: ['group-a']}} as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listPermissionProfiles').mockResolvedValue({listing: []} as any);
        vi.spyOn(clients.virtualDesktop(), 'listSessionPermissions').mockResolvedValue({listing: [], paginator: {total: 0}} as any);
        vi.spyOn(clients.auth(), 'listUsersInGroup')
            .mockResolvedValueOnce({listing: [{username: 'marker-a', additional_groups: ['vdc-users-module-group']}], paginator: {cursor: 'next'}} as any)
            .mockRejectedValueOnce(new Error('Service Unavailable'));
        const modal = React.createRef<UpdateSessionPermissionModal>();
        render(<UpdateSessionPermissionModal ref={modal} session={SESSION} onCancel={() => {}} onSubmit={() => Promise.resolve(true)}/>);
        await act(async () => modal.current!.showModal());
        expect(await screen.findByText('Could not load who has access. Close this and try again.')).toBeInTheDocument();
        expect(modal.current!.state.userListLoaded).toBe(false);
    });

    it('says when that could not be read', async () => {
        setup().mockRejectedValue(new Error('Service Unavailable'));
        await open();
        expect(await screen.findByText('Could not load who has access. Close this and try again.')).toBeInTheDocument();
    });
});
