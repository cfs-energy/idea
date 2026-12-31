import { readFileSync } from 'node:fs';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { POPUP_BLOCKED_MESSAGE } from './desktop-connection';
import MyVirtualDesktopSessions, { matchesOsFilter, mergeSessions, needsQuickRefresh } from './my-virtual-desktop-sessions';
import { initTestAppContext } from '../../test-support';
import { AppContext } from '../../common';

const STOPPED_SESSION = {
    idea_session_id: 'session-1',
    dcv_session_id: 'dcv-1',
    name: 'my-desktop',
    owner: 'someuser',
    state: 'STOPPED',
    base_os: 'amazonlinux2023'
};

const PROJECT_ID = 'project-1';
const SHARED_INSTANCE_PROFILE_ARN = 'arn:aws:iam::111111111111:instance-profile/idea-test-vdc-host-instance-profile';
const PROJECT_INSTANCE_PROFILE_ARN = 'arn:aws:iam::111111111111:instance-profile/idea/idea-test/projects/idea-test-p1-project';
const AI_ACCESS_PENDING_TEXT = /cannot use the project's AI models yet/;

/** Renders the page with one stopped session and returns the flashbar items raised by the page, which
 * is where a failed session action has to end up. */
async function startSessionAndCaptureFlashbar(resumeSessionsResult: any, getProject?: any) {
    const context = initTestAppContext();

    const clusterSettings = context.getClusterSettingsService();
    vi.spyOn(clusterSettings, 'getDirectoryServiceSettings').mockResolvedValue({ provider: 'openldap' });
    vi.spyOn(clusterSettings, 'getVirtualDesktopSettings').mockResolvedValue({
        dcv_session: {
            idle_autostop_delay_max: 0,
            max_root_volume_memory: { value: 500, unit: 'gb' },
            working_hours: { start_up_time: '09:00', shut_down_time: '17:00' }
        }
    });

    const projects = context.client().projects();
    vi.spyOn(projects, 'getUserProjects').mockResolvedValue({ projects: [] } as any);
    vi.spyOn(projects, 'getProject').mockImplementation(getProject ?? (() => Promise.resolve({ project: undefined } as any)));

    const virtualDesktop = context.client().virtualDesktop();
    // a STOPPED session is skipped by fetchSessionScreenshots, so no screenshot API is needed.
    vi.spyOn(virtualDesktop, 'listSessions').mockResolvedValue({ listing: [STOPPED_SESSION] } as any);
    const resumeSessions = vi.spyOn(virtualDesktop, 'resumeSessions');
    if (resumeSessionsResult instanceof Error) {
        resumeSessions.mockRejectedValue(resumeSessionsResult);
    } else {
        resumeSessions.mockResolvedValue(resumeSessionsResult);
    }

    const flashbarItems: any[] = [];
    const onFlashbarChange = (event: any) => {
        flashbarItems.push(...event.items);
    };

    const user = userEvent.setup();
    render(
        <MemoryRouter>
            <MyVirtualDesktopSessions
                ideaPageId="my-virtual-desktop-sessions"
                onPageChange={() => {}}
                sideNavHeader={{ text: 'IDEA', href: '#/' }}
                sideNavItems={[]}
                onSideNavChange={() => {}}
                onFlashbarChange={onFlashbarChange}
                flashbarItems={[]}
            />
        </MemoryRouter>
    );

    // the first render in a file pays the module load, so allow for it.
    await screen.findByText('my-desktop', {}, { timeout: 10000 });
    // a stopped desktop leads with Start
    await user.click(await screen.findByRole('button', { name: 'Start' }));
    await waitFor(() => expect(resumeSessions).toHaveBeenCalled());
    return flashbarItems;
}

/** Flashbar content is a React node; render it to read the copy the user sees. */
function flashbarText(item: any): string {
    const { container } = render(<div>{item.content}</div>);
    return container.textContent ?? '';
}

describe('my virtual desktop sessions', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('shows one page heading and keeps every action in the Actions menu', async () => {
        await renderSessionWithSchedule('START_ALL_DAY', '/home/virtual-desktops');
        expect(screen.getAllByRole('heading', { name: 'My desktops' })).toHaveLength(1);
        expect(screen.getByRole('button', { name: 'Launch desktop' })).toBeInTheDocument();
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: /Actions/i }));
        for (const item of ['Connect', 'Share desktop', 'Show info', 'Schedule', 'Rename or resize']) {
            expect(screen.getAllByText(item).length).toBeGreaterThan(0);
        }
        await user.click(screen.getByText('Desktop state'));
        for (const item of ['Stop', 'Reboot', 'Terminate']) {
            expect(screen.getByRole('menuitem', { name: item })).toBeInTheDocument();
        }
    });

    it('does not request a project on page load, which fails for anyone outside it', async () => {
        const getProject = vi.fn();
        await startSessionAndCaptureFlashbar({ success: [STOPPED_SESSION], failed: [] }, getProject);
        expect(getProject).not.toHaveBeenCalled();
    });

    it('reports a session action the controller refused', async () => {
        const items = await startSessionAndCaptureFlashbar({
            success: [],
            failed: [{ ...STOPPED_SESSION, failure_reason: 'Instance type is not available in this subnet' }]
        });

        const errors = items.filter((item) => item.type === 'error');
        expect(errors).toHaveLength(1);
        expect(flashbarText(errors[0])).toContain(
            'Could not start virtual desktop my-desktop: Instance type is not available in this subnet'
        );
    });

    it('reports a session action that failed with no reason', async () => {
        const items = await startSessionAndCaptureFlashbar({
            success: [],
            failed: [{ idea_session_id: 'session-1' }]
        });

        const errors = items.filter((item) => item.type === 'error');
        expect(errors).toHaveLength(1);
        expect(flashbarText(errors[0])).toContain(
            'Could not start this desktop. No reason was returned, contact your administrator.'
        );
    });

    it('reports a session action that failed with an api error', async () => {
        const items = await startSessionAndCaptureFlashbar(
            Object.assign(new Error(), { errorCode: 'SESSION_NOT_FOUND', message: 'Session not found' })
        );

        const errors = items.filter((item) => item.type === 'error');
        expect(errors).toHaveLength(1);
        expect(flashbarText(errors[0])).toContain('Could not start virtual desktop: Session not found');
    });
});

async function renderSessionWithSchedule(scheduleType: 'START_ALL_DAY' | 'WORKING_HOURS', path = '/', state = 'STOPPED', session: object = {}, userProjects: object[] = []) {
    const context = initTestAppContext();

    const clusterSettings = context.getClusterSettingsService();
    vi.spyOn(clusterSettings, 'getDirectoryServiceSettings').mockResolvedValue({ provider: 'openldap' });
    vi.spyOn(clusterSettings, 'getVirtualDesktopSettings').mockResolvedValue({
        dcv_session: {
            idle_autostop_delay_max: 60,
            max_root_volume_memory: { value: 500, unit: 'gb' },
            working_hours: { start_up_time: '09:00', shut_down_time: '17:00' }
        }
    });

    const projects = context.client().projects();
    vi.spyOn(projects, 'getUserProjects').mockResolvedValue({ projects: userProjects } as any);
    vi.spyOn(projects, 'getProject').mockResolvedValue({ project: undefined } as any);

    const daySchedule = { schedule_type: scheduleType };
    const virtualDesktop = context.client().virtualDesktop();
    vi.spyOn(virtualDesktop, 'listSessions').mockResolvedValue({
        listing: [{
            ...STOPPED_SESSION,
            ...session,
            state,
            idle_autostop_delay: 30,
            schedule: {
                monday: daySchedule,
                tuesday: daySchedule,
                wednesday: daySchedule,
                thursday: daySchedule,
                friday: daySchedule,
                saturday: daySchedule,
                sunday: daySchedule
            }
        }]
    } as any);

    vi.spyOn(virtualDesktop, 'getSessionScreenshot').mockResolvedValue({ screenshots: [] } as any);
    const flashbarItems: any[] = [];
    render(
        <MemoryRouter initialEntries={[path]}>
            <MyVirtualDesktopSessions
                ideaPageId="my-virtual-desktop-sessions"
                onPageChange={() => {}}
                sideNavHeader={{ text: 'IDEA', href: '#/' }}
                sideNavItems={[]}
                onSideNavChange={() => {}}
                onFlashbarChange={(event: any) => flashbarItems.push(...event.items)}
                flashbarItems={[]}
            />
        </MemoryRouter>
    );

    await screen.findByText((session as any).name ?? 'my-desktop', {}, { timeout: 10000 });
    return { virtualDesktop, flashbarItems };
}

describe('my virtual desktop sessions idle badge', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('says always on and no idle stop when today starts all day', async () => {
        await renderSessionWithSchedule('START_ALL_DAY');
        expect(screen.getByText('Always on')).toBeInTheDocument();
        expect(screen.queryByText(/min idle/)).not.toBeInTheDocument();
    });

    it('says when a working-hours desktop runs and when it stops', async () => {
        await renderSessionWithSchedule('WORKING_HOURS');
        expect(screen.getByText('Runs 09:00–17:00 UTC, then stops after 30 min idle')).toBeInTheDocument();
    });
});

/** Renders the page with desktops in one Bedrock project, each named with the instance profile the
 * controller recorded against it. */
async function renderSessionsInBedrockProject(recordedInstanceProfileArns: (string | undefined)[]) {
    const context = initTestAppContext();

    const clusterSettings = context.getClusterSettingsService();
    vi.spyOn(clusterSettings, 'getDirectoryServiceSettings').mockResolvedValue({ provider: 'openldap' });
    vi.spyOn(clusterSettings, 'getVirtualDesktopSettings').mockResolvedValue({
        dcv_session: {
            idle_autostop_delay_max: 0,
            max_root_volume_memory: { value: 500, unit: 'gb' },
            working_hours: { start_up_time: '09:00', shut_down_time: '17:00' }
        }
    });

    const projects = context.client().projects();
    vi.spyOn(projects, 'getUserProjects').mockResolvedValue({
        projects: [
            {
                project_id: PROJECT_ID,
                name: 'project-a',
                title: 'Project A',
                enabled: true,
                bedrock: {
                    enabled: true,
                    model_ids: ['vendor.model-a'],
                    instance_profile_arn: PROJECT_INSTANCE_PROFILE_ARN
                }
            }
        ]
    } as any);
    vi.spyOn(projects, 'getProject').mockResolvedValue({ project: undefined } as any);

    const virtualDesktop = context.client().virtualDesktop();
    vi.spyOn(virtualDesktop, 'listSessions').mockResolvedValue({
        listing: recordedInstanceProfileArns.map((instanceProfileArn, index) => ({
            ...STOPPED_SESSION,
            idea_session_id: `session-${index}`,
            name: `my-desktop-${index}`,
            project: { project_id: PROJECT_ID, name: 'project-a', title: 'Project A' },
            server: { instance_id: `i-0000000000000000${index}`, instance_profile_arn: instanceProfileArn }
        }))
    } as any);

    render(
        <MemoryRouter>
            <MyVirtualDesktopSessions
                ideaPageId="my-virtual-desktop-sessions"
                onPageChange={() => {}}
                sideNavHeader={{ text: 'IDEA', href: '#/' }}
                sideNavItems={[]}
                onSideNavChange={() => {}}
                onFlashbarChange={() => {}}
                flashbarItems={[]}
            />
        </MemoryRouter>
    );

    await screen.findByText('my-desktop-0', {}, { timeout: 10000 });
}

describe('my virtual desktop sessions project ai access', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('marks a desktop that is not on its project instance profile', async () => {
        await renderSessionsInBedrockProject([SHARED_INSTANCE_PROFILE_ARN]);
        expect(await screen.findByText(AI_ACCESS_PENDING_TEXT)).toBeInTheDocument();
        // the fixture is STOPPED, so the notice has to say what to do instead of promising a repair
        expect(screen.getByText(/Start it and it will come up with them/)).toBeInTheDocument();
    });

    it('marks a desktop whose instance profile was never recorded', async () => {
        // a desktop from before the controller recorded it: unknown is not access.
        await renderSessionsInBedrockProject([undefined]);
        expect(await screen.findByText(AI_ACCESS_PENDING_TEXT)).toBeInTheDocument();
    });

    it('says nothing about a desktop that is on its project instance profile', async () => {
        // both desktops are in the same project, so exactly one marker also proves the
        // project record was loaded before the assertion.
        await renderSessionsInBedrockProject([SHARED_INSTANCE_PROFILE_ARN, PROJECT_INSTANCE_PROFILE_ARN]);
        expect(await screen.findByText(AI_ACCESS_PENDING_TEXT)).toBeInTheDocument();
        expect(screen.getAllByText(AI_ACCESS_PENDING_TEXT)).toHaveLength(1);
    });
});


describe('desktop connection failures', () => {
    afterEach(() => vi.restoreAllMocks());

    it.each(['connect', 'download'])('shows a rejected %s request in the flashbar', async (action) => {
        const { virtualDesktop, flashbarItems } = await renderSessionWithSchedule('START_ALL_DAY', '/', 'READY');
        const request = vi.spyOn(virtualDesktop, 'getSessionConnectionInfo').mockRejectedValue(new Error('Your desktop session is restarting.'));
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);
        const user = userEvent.setup();
        if (action === 'connect') {
            await user.click(screen.getByRole('button', { name: 'Connect' }));
        } else {
            await user.click(screen.getByRole('button', { name: 'DCV client file' }));
        }
        await waitFor(() => expect(flashbarItems.some(item => flashbarText(item).includes('Your desktop session is restarting.'))).toBe(true));
        expect(request).toHaveBeenCalledWith({ connection_info: { idea_session_id: 'session-1', idea_session_owner: 'someuser', dcv_session_id: 'dcv-1' } });
        expect(open).not.toHaveBeenCalled();
    });

    it('shows a failure reason returned in a successful response', async () => {
        const { virtualDesktop, flashbarItems } = await renderSessionWithSchedule('START_ALL_DAY', '/', 'READY');
        vi.spyOn(virtualDesktop, 'getSessionConnectionInfo').mockResolvedValue({ connection_info: { failure_reason: 'The session could not restart after 3 attempts.' } });
        await userEvent.setup().click(screen.getByRole('button', { name: 'Connect' }));
        await waitFor(() => expect(flashbarItems.some(item => flashbarText(item).includes('could not restart after 3 attempts'))).toBe(true));
    });
});

/** Renders the page with whatever the listing answers, for 20 desktops or none. */
async function renderListing(listSessions: any, setup?: (virtualDesktop: any) => void, route = '/') {
    const context = initTestAppContext();
    const clusterSettings = context.getClusterSettingsService();
    vi.spyOn(clusterSettings, 'getDirectoryServiceSettings').mockResolvedValue({ provider: 'openldap' });
    vi.spyOn(clusterSettings, 'getVirtualDesktopSettings').mockResolvedValue({
        dcv_session: { idle_autostop_delay_max: 0, max_root_volume_memory: { value: 500, unit: 'gb' }, working_hours: {} }
    });
    vi.spyOn(context.client().projects(), 'getUserProjects').mockResolvedValue({ projects: [] } as any);
    const virtualDesktop = context.client().virtualDesktop();
    vi.spyOn(virtualDesktop, 'listSessions').mockImplementation(listSessions);
    setup?.(virtualDesktop);
    const flashbarItems: any[] = [];
    render(
        <MemoryRouter initialEntries={[route]}>
            <MyVirtualDesktopSessions
                ideaPageId="my-virtual-desktop-sessions"
                onPageChange={() => {}}
                sideNavHeader={{ text: 'IDEA', href: '#/' }}
                sideNavItems={[]}
                onSideNavChange={() => {}}
                onFlashbarChange={(event: any) => flashbarItems.push(...event.items)}
                flashbarItems={[]}
            />
        </MemoryRouter>
    );
    return { virtualDesktop, flashbarItems };
}

const twentyLinuxDesktops = Array.from({ length: 20 }, (_, index) => ({
    ...STOPPED_SESSION,
    idea_session_id: `session-${index}`,
    name: `desktop-${index}`,
    updated_on: '2020-01-01T00:00:00Z'
}));

describe('a listing that failed', () => {
    afterEach(() => vi.restoreAllMocks());

    it('never says there are no desktops when the first load failed, and can try again', async () => {
        const list = vi.fn().mockRejectedValueOnce(new Error('Service Unavailable')).mockResolvedValue({ listing: twentyLinuxDesktops });
        const { flashbarItems } = await renderListing(list);
        expect(await screen.findByText('Your desktops could not be loaded. They are not affected.', {}, { timeout: 10000 })).toBeInTheDocument();
        expect(screen.queryByText('No desktops yet')).not.toBeInTheDocument();
        expect(flashbarItems).toEqual([]);
        await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
        expect(await screen.findByText('desktop-19')).toBeInTheDocument();
        expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
    });

    it('keeps the rows and says so when a later refresh fails', async () => {
        const list = vi.fn().mockResolvedValueOnce({ listing: twentyLinuxDesktops }).mockRejectedValue(new Error('Service Unavailable'));
        await renderListing(list);
        await screen.findByText('desktop-19', {}, { timeout: 10000 });
        await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh desktops' }));
        expect(await screen.findByText('Could not refresh. Showing the last known state.')).toBeInTheDocument();
        expect(screen.getByText('desktop-19')).toBeInTheDocument();
    });

    it('shows that a refresh is running while the cards stay on screen', async () => {
        let finish: (value: unknown) => void = () => {};
        const list = vi.fn().mockResolvedValueOnce({ listing: twentyLinuxDesktops }).mockReturnValue(new Promise(resolve => { finish = resolve; }));
        await renderListing(list);
        await screen.findByText('desktop-19', {}, { timeout: 10000 });
        await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh desktops' }));
        expect(await screen.findByLabelText('Refreshing your desktops')).toBeInTheDocument();
        expect(screen.getByText('desktop-19')).toBeInTheDocument();
        finish({ listing: twentyLinuxDesktops });
        await waitFor(() => expect(screen.queryByLabelText('Refreshing your desktops')).not.toBeInTheDocument());
    });
});

describe('what a new desktop costs', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    async function renderOne(session: any, summary: () => Promise<any>) {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getDirectoryServiceSettings').mockResolvedValue({ provider: 'openldap' });
        vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockResolvedValue({ dcv_session: { idle_autostop_delay_max: 0, max_root_volume_memory: { value: 500, unit: 'gb' }, working_hours: {} } } as any);
        vi.spyOn(context.client().projects(), 'getUserProjects').mockResolvedValue({ projects: [] } as any);
        vi.spyOn(context.client().virtualDesktop(), 'listSessions').mockResolvedValue({ listing: [{ ...STOPPED_SESSION, base_os: 'rhel10', server: { instance_type: 'g7e.2xlarge' }, ...session }] } as any);
        vi.spyOn(context.client().myCosts(), 'getSummary').mockImplementation(summary);
        vi.spyOn(context.client().myCosts(), 'getInstanceTypeRates').mockResolvedValue({ currency: 'USD', rates: { 'g7e.2xlarge': 3.36 } });
        render(<MemoryRouter><MyVirtualDesktopSessions ideaPageId="my-virtual-desktop-sessions" onPageChange={() => {}} sideNavHeader={{ text: 'IDEA', href: '#/' }}
            sideNavItems={[]} onSideNavChange={() => {}} onFlashbarChange={() => {}} flashbarItems={[]}/></MemoryRouter>);
        await screen.findByText('my-desktop', {}, { timeout: 10000 });
    }

    it('shows the list price and a running estimate before anything is recorded', async () => {
        await renderOne({ state: 'PROVISIONING', created_on: new Date(Date.now() - 30 * 60e3).toISOString() }, async () => ({ currency: 'USD', window: 'last_30_days' }));
        expect(await screen.findByText(/^\$3\.36\/h/)).toBeInTheDocument();
        expect(screen.getByText('\u2248 $1.68')).toBeInTheDocument();
        expect(screen.getByText(/so far/)).toBeInTheDocument();
        expect(screen.queryByText(/No price|No cost recorded/)).not.toBeInTheDocument();
    });

    it('still shows the list price when the cost summary cannot be read', async () => {
        await renderOne({ state: 'READY', created_on: '2026-01-01T00:00:00Z' }, () => Promise.reject(new Error('down')));
        expect(await screen.findByText(/^\$3\.36\/h/)).toBeInTheDocument();
        expect(screen.queryByText(/No cost recorded/)).not.toBeInTheDocument();
    });

    it('opens the launch panel from a desktop whose host was released', async () => {
        await renderOne({ state: 'ERROR', dcv_session_id: undefined, failure_reason: 'The GPU driver failed to install. The host has been released.' }, async () => ({}));
        expect(screen.queryByRole('button', { name: 'Reboot' })).not.toBeInTheDocument();
        await userEvent.setup().click(await screen.findByRole('button', { name: 'Launch again' }));
        expect(await screen.findByRole('complementary', { name: 'New desktop' })).toBeInTheDocument();
    });
});

describe('the operating system filter', () => {
    afterEach(() => vi.restoreAllMocks());

    const filter = async (name: string) => {
        const user = userEvent.setup();
        await user.click(within(screen.getByRole('group', { name: 'Operating system' })).getByRole('button', { name }));
    };

    it('keeps the cards on screen while a filter loads', async () => {
        let answer: (value: any) => void = () => {};
        const list = vi.fn(({ filters }: any) => filters[0].value === 'windows'
            ? new Promise(resolve => { answer = resolve; })
            : Promise.resolve({ listing: twentyLinuxDesktops }));
        await renderListing(list);
        await screen.findByText('desktop-19', {}, { timeout: 10000 });
        await filter('Windows');
        expect(screen.queryByLabelText('Loading your desktops')).toBeNull();
        answer({ listing: [] });
    });

    it('says a filter matched nothing, and offers the way back', async () => {
        const list = vi.fn(({ filters }: any) => Promise.resolve({ listing: filters[0].value === 'windows' ? [] : twentyLinuxDesktops }));
        await renderListing(list);
        await screen.findByText('desktop-19', {}, { timeout: 10000 });
        await filter('Windows');
        expect(await screen.findByText('No Windows desktops.')).toBeInTheDocument();
        expect(screen.queryByText('No desktops yet')).not.toBeInTheDocument();
        await userEvent.setup().click(screen.getByRole('button', { name: 'Show all desktops' }));
        expect(await screen.findByText('desktop-19')).toBeInTheDocument();
    });

    it('hides a recently changed row the filter excludes, which the merge keeps on purpose', async () => {
        const fresh = { ...STOPPED_SESSION, name: 'just-changed', updated_on: new Date().toISOString() };
        expect(mergeSessions(new Map([['session-1', fresh as any]]), [], true).size).toBe(1);
        const list = vi.fn(({ filters }: any) => Promise.resolve({ listing: filters[0].value === 'windows' ? [] : [fresh] }));
        await renderListing(list);
        await screen.findByText('just-changed', {}, { timeout: 10000 });
        await filter('Windows');
        expect(await screen.findByText('No Windows desktops.')).toBeInTheDocument();
        expect(screen.queryByText('just-changed')).not.toBeInTheDocument();
    });

    it('ignores the answer to an older filter that arrives late', async () => {
        let answerAll: (value: any) => void = () => {};
        const list = vi.fn()
            .mockResolvedValueOnce({ listing: [] })
            .mockResolvedValueOnce({ listing: [] })
            .mockImplementationOnce(() => new Promise(resolve => { answerAll = resolve; }))
            .mockResolvedValue({ listing: [{ ...STOPPED_SESSION, name: 'win', base_os: 'windows2022' }] });
        await renderListing(list);
        await screen.findByText('No desktops yet', {}, { timeout: 10000 });
        await filter('Linux');
        await filter('All');
        await filter('Windows');
        await screen.findByText('win');
        answerAll({ listing: [] });
        await act(async () => {});
        expect(screen.getByText('win')).toBeInTheDocument();
    });

    it('sorts every operating system', () => {
        expect(matchesOsFilter({ base_os: 'windows2022' } as any, 'windows')).toBe(true);
        expect(matchesOsFilter({ base_os: 'rocky9' } as any, 'windows')).toBe(false);
        expect(matchesOsFilter({ software_stack: { base_os: 'windows2025' } } as any, 'linux')).toBe(false);
        expect(matchesOsFilter({ base_os: 'ubuntu2604' } as any, 'linux')).toBe(true);
        expect(matchesOsFilter({ base_os: 'ubuntu2604' } as any, '$all')).toBe(true);
    });
});

describe('launching with projects that failed to load', () => {
    afterEach(() => vi.restoreAllMocks());

    it('tries again when the form opens, so a passing failure does not read as no projects', async () => {
        let getUserProjects: any;
        await renderListing(vi.fn().mockResolvedValue({ listing: [] }), () => {
            const clients = AppContext.get().client();
            getUserProjects = vi.spyOn(clients.projects(), 'getUserProjects')
                .mockRejectedValueOnce(new Error('Service Unavailable'))
                .mockResolvedValue({ projects: [{ project_id: 'p1', title: 'Physics' }] } as any);
            vi.spyOn(clients.auth(), 'listUsersInGroup').mockResolvedValue({ listing: [] } as any);
            vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({ listing: [] } as any);
            vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockResolvedValue({ listing: [] } as any);
        });
        await screen.findByText('No desktops yet', {}, { timeout: 10000 });
        expect(getUserProjects).toHaveBeenCalledTimes(1);
        await userEvent.setup().click(screen.getAllByRole('button', { name: 'Launch desktop' })[0]);
        await waitFor(() => expect(getUserProjects).toHaveBeenCalledTimes(2));
        expect(await screen.findByText('Physics')).toBeInTheDocument();
        expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
    });
});

describe('arriving from Launch desktop on Home', () => {
    afterEach(() => vi.restoreAllMocks());

    const quietForm = () => {
        const clients = AppContext.get().client();
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({ listing: [] } as any);
        vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockResolvedValue({ listing: [] } as any);
    };

    it('opens the New desktop panel at its first question', async () => {
        await renderListing(vi.fn().mockResolvedValue({ listing: [STOPPED_SESSION] }), quietForm, '/home/virtual-desktops?launch=1');
        expect(await screen.findByRole('complementary', { name: 'New desktop' }, { timeout: 10000 })).toBeInTheDocument();
        // the name comes last, once the system and size can fill it in
        expect(screen.queryByRole('textbox', { name: 'Desktop name' })).not.toBeInTheDocument();
        // closed is closed: the parameter is gone, so nothing opens it again
        await userEvent.setup().click(screen.getByRole('button', { name: 'Close new desktop' }));
        expect(screen.queryByRole('complementary', { name: 'New desktop' })).not.toBeInTheDocument();
    });

    it('leaves the panel closed on a plain visit', async () => {
        await renderListing(vi.fn().mockResolvedValue({ listing: [STOPPED_SESSION] }), quietForm, '/home/virtual-desktops');
        await screen.findByText('my-desktop', {}, { timeout: 10000 });
        expect(screen.queryByRole('complementary', { name: 'New desktop' })).not.toBeInTheDocument();
    });
});

describe('connecting with pop-ups blocked', () => {
    afterEach(() => vi.restoreAllMocks());

    it('says the browser blocked the tab, and only then', async () => {
        const { virtualDesktop, flashbarItems } = await renderSessionWithSchedule('START_ALL_DAY', '/', 'READY');
        vi.spyOn(virtualDesktop, 'getSessionConnectionInfo').mockResolvedValue({ connection_info: { endpoint: 'https://cluster.example', web_url_path: '/dcv', access_token: 'token', dcv_session_id: 'dcv-1' } } as any);
        const open = vi.spyOn(window, 'open').mockReturnValueOnce(null).mockReturnValueOnce({} as any);
        const user = userEvent.setup();
        const connect = screen.getByRole('button', { name: 'Connect' });
        await user.click(connect);
        await waitFor(() => expect(flashbarItems.map(flashbarText)).toContain(POPUP_BLOCKED_MESSAGE));
        const raised = flashbarItems.length;
        await waitFor(() => expect(connect).not.toHaveAttribute('aria-busy'));
        await user.click(connect);
        await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
        expect(flashbarItems).toHaveLength(raised);
    });
});

describe('opening rename or resize', () => {
    afterEach(() => vi.restoreAllMocks());

    it('reports a failed request instead of doing nothing', async () => {
        const { flashbarItems } = await renderSessionWithSchedule('START_ALL_DAY');
        vi.spyOn(AppContext.get().client().virtualDesktopUtils(), 'listAllowedInstanceTypesForSession').mockRejectedValue(new Error('Service Unavailable'));
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Actions' }));
        await user.click(screen.getByText('Rename or resize'));
        await waitFor(() => expect(flashbarItems.map(flashbarText)).toContain('Could not update virtual desktop: Service Unavailable'));
    });

    const resize = async (legacyName: string, newName?: string) => {
        const { virtualDesktop } = await renderSessionWithSchedule('START_ALL_DAY', '/', 'STOPPED', { name: legacyName, server: { instance_id: 'i-marker', instance_type: 't3.large' } });
        vi.spyOn(AppContext.get().client().virtualDesktopUtils(), 'listAllowedInstanceTypesForSession').mockResolvedValue({ listing: [] } as any);
        const updateSession = vi.spyOn(virtualDesktop, 'updateSession').mockResolvedValue({ session: { ...STOPPED_SESSION, name: legacyName } } as any);
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Actions' }));
        await user.click(screen.getByText('Rename or resize'));
        const name = await screen.findByDisplayValue(legacyName);
        if (newName !== undefined) {
            await user.clear(name);
            await user.type(name, newName);
        }
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
        return updateSession;
    };

    it('keeps an older desktop name the current rule would refuse', async () => {
        const legacyName = "Marker's desktop (2019) with a name longer than the old limit";
        const updateSession = await resize(legacyName);
        await waitFor(() => expect(updateSession).toHaveBeenCalledTimes(1));
        expect(updateSession.mock.calls[0][0].session!.name).toBe(legacyName);
    });

    it('checks a changed name against the server rule', async () => {
        const updateSession = await resize('marker-desktop', 'marker (copy)');
        // the rule shows as help text and, once refused, as the field's error
        await waitFor(() => expect(screen.getAllByText('Use 1 to 64 letters, digits, spaces, dots, underscores or hyphens.')).toHaveLength(2));
        expect(updateSession).not.toHaveBeenCalled();
    });

    it('starts over when another desktop is picked while the panel is open', async () => {
        const stopped = ['first', 'second'].map(name => ({
            ...STOPPED_SESSION, idea_session_id: `session-${name}`, name, server: { instance_id: `i-${name}`, instance_type: 'm8i.xlarge' },
        }));
        let updateSession: any;
        await renderListing(vi.fn().mockResolvedValue({ listing: stopped }), (virtualDesktop) => {
            updateSession = vi.spyOn(virtualDesktop, 'updateSession').mockResolvedValue({} as any);
        });
        vi.spyOn(AppContext.get().client().virtualDesktopUtils(), 'listAllowedInstanceTypesForSession').mockResolvedValue({ listing: [] } as any);
        const user = userEvent.setup();
        for (const [index, name] of ['first', 'second'].entries()) {
            await user.click((await screen.findAllByRole('button', { name: 'Actions' }))[index]);
            await user.click(screen.getByText('Rename or resize'));
            expect(await screen.findByDisplayValue(name)).toBeInTheDocument();
        }
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
        await waitFor(() => expect(updateSession).toHaveBeenCalledTimes(1));
        expect(updateSession.mock.calls[0][0].session).toMatchObject({ idea_session_id: 'session-second', name: 'second' });
    });

    it('starts on the current size, explains ARM/GPU/blocked gaps, and opens New desktop carrying over project and system', async () => {
        const x64Sizes = [
            { InstanceType: 'm7i.2xlarge', VCpuInfo: { DefaultVCpus: 8 }, MemoryInfo: { SizeInMiB: 32768 }, ProcessorInfo: { SupportedArchitectures: ['x86_64'] }, CurrentGeneration: true },
            { InstanceType: 'm8i.2xlarge', VCpuInfo: { DefaultVCpus: 8 }, MemoryInfo: { SizeInMiB: 32768 }, ProcessorInfo: { SupportedArchitectures: ['x86_64'] }, CurrentGeneration: true },
            { InstanceType: 'r8i.4xlarge', VCpuInfo: { DefaultVCpus: 16 }, MemoryInfo: { SizeInMiB: 131072 }, ProcessorInfo: { SupportedArchitectures: ['x86_64'] }, CurrentGeneration: true },
        ];
        const armSizes = [
            { InstanceType: 'r9g.2xlarge', VCpuInfo: { DefaultVCpus: 8 }, MemoryInfo: { SizeInMiB: 65536 }, ProcessorInfo: { SupportedArchitectures: ['arm64'] }, CurrentGeneration: true },
            { InstanceType: 'r8g.2xlarge', VCpuInfo: { DefaultVCpus: 8 }, MemoryInfo: { SizeInMiB: 65536 }, ProcessorInfo: { SupportedArchitectures: ['arm64'] }, CurrentGeneration: true },
        ];
        const gpuSizes = [
            { InstanceType: 'g6.2xlarge', VCpuInfo: { DefaultVCpus: 8 }, MemoryInfo: { SizeInMiB: 32768 }, ProcessorInfo: { SupportedArchitectures: ['x86_64'] }, GpuInfo: { Gpus: [{ Count: 1, Name: 'L4', Manufacturer: 'NVIDIA', MemoryInfo: { SizeInMiB: 23034 } }] }, CurrentGeneration: true },
        ];
        const stacks = [
            { stack_id: 's-rocky-x64', name: 'Rocky 9 (x86_64)', description: 'Rocky 9 x64', base_os: 'rocky9', architecture: 'x86_64', gpu: 'NO_GPU', enabled: true, min_storage: { value: 40, unit: 'gb' } },
            { stack_id: 's-rocky-arm', name: 'Rocky 9 (arm64)', description: 'Rocky 9 ARM', base_os: 'rocky9', architecture: 'arm64', gpu: 'NO_GPU', enabled: true, min_storage: { value: 40, unit: 'gb' } },
            { stack_id: 's-rocky-gpu', name: 'Rocky 9 NVIDIA', description: 'Rocky 9 GPU', base_os: 'rocky9', architecture: 'x86_64', gpu: 'NVIDIA', enabled: true, min_storage: { value: 60, unit: 'gb' } },
        ];
        const { virtualDesktop } = await renderSessionWithSchedule('START_ALL_DAY', '/', 'STOPPED', {
            name: 'cfd-box',
            base_os: 'rocky9',
            project: { project_id: 'p-cfd', title: 'CFD Lab' },
            software_stack: stacks[0] as any,
            server: { instance_id: 'i-cfd', instance_type: 'm7i.2xlarge' },
        }, [{ project_id: 'p-cfd', title: 'CFD Lab' }, { project_id: 'p-other', title: 'Other' }]);
        const clients = AppContext.get().client();
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({ listing: ['rocky9'] } as any);
        vi.spyOn(virtualDesktop, 'listSoftwareStacks').mockResolvedValue({ listing: stacks } as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypesForSession').mockResolvedValue({
            listing: x64Sizes,
            current: x64Sizes[0],
            denied: ['g5'],
        } as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockImplementation(({ software_stack }: any) => {
            if (!software_stack) return Promise.resolve({ listing: [...x64Sizes, ...armSizes, ...gpuSizes], denied: ['g5'] } as any);
            if (software_stack.architecture === 'arm64') return Promise.resolve({ listing: armSizes, denied: ['g5'] } as any);
            if (software_stack.gpu === 'NVIDIA') return Promise.resolve({ listing: gpuSizes, denied: ['g5'] } as any);
            return Promise.resolve({ listing: x64Sizes, denied: ['g5'] } as any);
        });
        vi.spyOn(clients.myCosts(), 'getInstanceTypeRates').mockResolvedValue({
            currency: 'USD',
            rates: { 'm7i.2xlarge': 0.40, 'm8i.2xlarge': 0.42, 'r8i.4xlarge': 1.05, 'r9g.2xlarge': 0.48, 'r8g.2xlarge': 0.46 },
        });

        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Actions' }));
        await user.click(screen.getByText('Rename or resize'));

        // Starts on current size (marked Current), shows scope note, live prices, and gap reasons
        const panel = await screen.findByRole('complementary', { name: 'Rename or resize cfd-box' });
        expect(within(panel).getByText(/This desktop is x64 without a GPU\. Its disk and everything on it stay when you resize\./)).toBeInTheDocument();
        const currentRadio = within(panel).getByRole('radio', { name: /m7i\.2xlarge/ }) as HTMLInputElement;
        expect(currentRadio.checked).toBe(true);
        expect(currentRadio.closest('label')!.textContent).toContain('Current');
        expect(await within(panel).findByText('$0.42/h')).toBeInTheDocument();
        expect(within(panel).getByText('ARM sizes are not shown because this desktop is x64.')).toBeInTheDocument();
        expect(within(panel).getByText('GPU sizes are not shown because this desktop has no GPU.')).toBeInTheDocument();
        expect(within(panel).getByText('Blocked by an administrator on this cluster: g5.')).toBeInTheDocument();
        expect(within(panel).getByText('A new desktop starts with an empty disk; your home folder and shared storage come along.')).toBeInTheDocument();

        // Searching for r9g inside All types gives the real reason and hands off to New desktop on ARM
        await user.click(within(panel).getByRole('button', { name: 'All 3 types' }));
        const search = within(panel).getByRole('searchbox', { name: 'Filter instance types' });
        await user.type(search, 'g5');
        expect(within(panel).getByText('g5 is blocked by an administrator on this cluster.')).toBeInTheDocument();
        await user.clear(search);
        await user.type(search, 'r9g');
        expect(within(panel).getByText('r9g uses an ARM processor. This desktop is x64 and cannot switch to ARM.')).toBeInTheDocument();

        // Clicking New desktop on ARM opens New desktop with project, ARM need, Rocky 9 ARM, and r9g ready
        await user.click(within(panel).getByRole('button', { name: 'New desktop on ARM' }));
        const launch = await screen.findByRole('complementary', { name: 'New desktop' });
        await waitFor(() => expect(within(launch).getByRole('radio', { name: /r9g\.2xlarge/ })).toBeInTheDocument());
        expect(within(launch).getByText('CFD Lab')).toBeInTheDocument();
        expect(within(launch).getByRole('heading', {level: 3, name: /Work.*Can run on ARM/})).toBeInTheDocument();
        expect(within(launch).getByText('Rocky 9')).toBeInTheDocument();
    });
});

describe('previews at scale', () => {
    afterEach(() => vi.restoreAllMocks());

    it('keeps fetching after one batch fails, and says which previews are unavailable', async () => {
        const ready = twentyLinuxDesktops.slice(0, 6).map((session, index) => ({ ...session, state: 'READY', dcv_session_id: `dcv-${index}` }));
        let getSessionScreenshot: any;
        await renderListing(vi.fn().mockResolvedValue({ listing: ready }), (virtualDesktop) => {
            getSessionScreenshot = vi.spyOn(virtualDesktop, 'getSessionScreenshot')
                .mockRejectedValueOnce(new Error('Service Unavailable'))
                .mockResolvedValue({ success: [{ dcv_session_id: 'dcv-3', image_data: 'aaaa' }, { dcv_session_id: 'dcv-4', image_data: 'aaaa' }, { dcv_session_id: 'dcv-5', image_data: 'aaaa' }] });
        });
        await waitFor(() => expect(screen.getAllByText('Preview unavailable. You can still connect.')).toHaveLength(3), { timeout: 10000 });
        await waitFor(() => expect(getSessionScreenshot).toHaveBeenCalledTimes(2), { timeout: 5000 });
        await waitFor(() => expect(screen.getAllByAltText('Desktop preview')).toHaveLength(3));
    });
});

describe('a refused stop or terminate', () => {
    afterEach(() => vi.restoreAllMocks());

    const stop = async (failed: any) => {
        const { virtualDesktop, flashbarItems } = await renderSessionWithSchedule('START_ALL_DAY', '/', 'READY');
        const stopSessions = vi.spyOn(virtualDesktop, 'stopSessions').mockResolvedValue({ success: [], failed: [failed] } as any);
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Actions' }));
        await user.click(screen.getByText('Desktop state'));
        await user.click(screen.getByRole('menuitem', { name: 'Stop' }));
        // the confirm modal
        const dialog = await screen.findByText(/Are you sure you want to stop/);
        await user.click(within(dialog.closest('[role="dialog"]') as HTMLElement).getAllByRole('button').at(-1)!);
        await waitFor(() => expect(stopSessions).toHaveBeenCalled());
        return { stopSessions, flashbarItems, user };
    };

    it('shows the real reason, not a connections warning, when nobody is connected', async () => {
        const { flashbarItems, stopSessions } = await stop({ ...STOPPED_SESSION, failure_reason: "This desktop isn't running, so it can't be stopped right now." });
        await waitFor(() => expect(flashbarItems.some(item => flashbarText(item).includes("This desktop isn't running"))).toBe(true));
        expect(screen.queryByText('This desktop is in use')).toBeNull();
        expect(stopSessions).toHaveBeenCalledTimes(1);
    });

    it('asks only when someone is connected, then stops with force', async () => {
        const { stopSessions, user } = await stop({ ...STOPPED_SESSION, connection_count: 2, failure_reason: '2 connection(s) are open on this desktop.' });
        const warning = await screen.findByText(/There are 2 open connections/);
        await waitFor(() => expect(warning).toBeVisible());
        await user.click(within(warning.closest('[role="dialog"]') as HTMLElement).getByRole('button', { name: 'Continue' }));
        await waitFor(() => expect(stopSessions).toHaveBeenCalledTimes(2));
        expect(stopSessions.mock.calls[1][0].sessions![0].force).toBe(true);
    });
});

describe('needsQuickRefresh', () => {
    const desktops = (...states: string[]) => new Map(states.map((state, i) => [`s${i}`, { idea_session_id: `s${i}`, dcv_session_id: `d${i}`, state } as any]));

    it('refreshes quickly while a desktop is changing state', () => {
        expect(needsQuickRefresh(desktops('RESUMING'), {}, {}, 0)).toBe(true);
        expect(needsQuickRefresh(desktops('STOPPED'), {}, {}, 0)).toBe(false);
    });

    it('refreshes quickly for a minute after a desktop is ready without a preview', () => {
        const readySince: { [k: string]: number } = {};
        expect(needsQuickRefresh(desktops('READY'), {}, readySince, 1000)).toBe(true);
        expect(needsQuickRefresh(desktops('READY'), {}, readySince, 60_999)).toBe(true);
        expect(needsQuickRefresh(desktops('READY'), {}, readySince, 61_000)).toBe(false);
    });

    it('stops once the preview has arrived', () => {
        expect(needsQuickRefresh(desktops('READY'), { d0: { data: 'x' } }, {}, 0)).toBe(false);
    });
});

describe('listing every desktop', () => {
    it('pages past the first hundred', async () => {
        const {listAllSessions} = await import('./my-virtual-desktop-sessions');
        const desktops = Array.from({length: 230}, (_, i) => ({idea_session_id: `s${i}`}));
        const listSessions = vi.fn(({paginator}: any) => Promise.resolve({
            listing: desktops.slice(paginator.start, paginator.start + paginator.page_size),
            paginator: {total: desktops.length}
        }));
        const listing = await listAllSessions({listSessions} as any, '$all');
        expect(listing).toHaveLength(230);
        expect(listSessions.mock.calls.map(([request]: any) => request.paginator.start)).toEqual([0, 100, 200]);
    });

    it('stops on a short page when the total is missing', async () => {
        const {listAllSessions} = await import('./my-virtual-desktop-sessions');
        const listSessions = vi.fn().mockResolvedValue({listing: [{idea_session_id: 'a'}]});
        expect(await listAllSessions({listSessions} as any, '$all')).toHaveLength(1);
        expect(listSessions).toHaveBeenCalledTimes(1);
    });
});

describe('screenshot order', () => {
    it('puts a desktop never captured after the captured ones, whichever side it is on', async () => {
        const {screenshotOrder} = await import('./my-virtual-desktop-sessions');
        const order = screenshotOrder({seen: {time: Date.parse('2026-01-01')}} as any);
        const seen = {dcv_session_id: 'seen', create_time: '2026-01-01'} as any;
        const fresh = {dcv_session_id: 'fresh', create_time: '2026-01-02'} as any;
        expect([fresh, seen].sort(order).map(item => item.dcv_session_id)).toEqual(['seen', 'fresh']);
        expect([seen, fresh].sort(order).map(item => item.dcv_session_id)).toEqual(['seen', 'fresh']);
    });
});

describe('a desktop whose owner left its project', () => {
    afterEach(() => vi.restoreAllMocks());
    // the controller's words (sessions/virtual_desktop_session_utils.py OWNER_LEFT_PROJECT_MESSAGE)
    const LEFT = "You are no longer a member of this desktop's project, so it cannot be started or connected to. Ask an administrator to move it to one of your projects or to add you back to the project. You can still delete it.";

    it('says why it cannot start', async () => {
        const flashbarItems = await startSessionAndCaptureFlashbar({ success: [], failed: [{ ...STOPPED_SESSION, failure_reason: LEFT }] });
        await waitFor(() => expect(flashbarItems.some(item => flashbarText(item).includes(LEFT))).toBe(true));
    });

    it('says why it cannot connect', async () => {
        const { virtualDesktop, flashbarItems } = await renderSessionWithSchedule('START_ALL_DAY', '/', 'READY');
        vi.spyOn(virtualDesktop, 'getSessionConnectionInfo').mockResolvedValue({ connection_info: { failure_reason: LEFT } } as any);
        await userEvent.setup().click(screen.getByRole('button', { name: 'Connect' }));
        await waitFor(() => expect(flashbarItems.some(item => flashbarText(item).includes(LEFT))).toBe(true));
    });

    it('says why there is no preview when the controller holds the desktop for its project', async () => {
        const ready = [{ ...twentyLinuxDesktops[0], state: 'READY', dcv_session_id: 'dcv-0' }];
        await renderListing(vi.fn().mockResolvedValue({ listing: ready }), (virtualDesktop) => {
            // as the controller answers: the refused request object, dcv_session_id cleared, idea_session_id kept
            vi.spyOn(virtualDesktop, 'getSessionScreenshot').mockImplementation(async (request: any) => ({
                success: [],
                failed: request.screenshots.map((screenshot: any) => ({ ...screenshot, dcv_session_id: undefined, failure_reason: LEFT }))
            }));
        });
        expect(await screen.findByText(LEFT, {}, { timeout: 10000 })).toBeInTheDocument();
        expect(screen.queryByText('Preview unavailable. You can still connect.')).toBeNull();
    });

    it('never shows the broker\'s own failure text on a preview', async () => {
        const ready = [{ ...twentyLinuxDesktops[0], state: 'READY', dcv_session_id: 'dcv-0' }];
        await renderListing(vi.fn().mockResolvedValue({ listing: ready }), (virtualDesktop) => {
            vi.spyOn(virtualDesktop, 'getSessionScreenshot').mockResolvedValue({ success: [], failed: [{ dcv_session_id: 'dcv-0', failure_reason: 'marker broker text' }] });
        });
        expect(await screen.findByText('Preview unavailable. You can still connect.', {}, { timeout: 10000 })).toBeInTheDocument();
        expect(screen.queryByText('marker broker text')).toBeNull();
    });
});

describe('the hold messages the preview card shows', () => {
    // the controller's list, read from its source, must match string for string
    const path = '../../idea-virtual-desktop-controller/src/ideavirtualdesktopcontroller/app/sessions/virtual_desktop_session_utils.py';
    const source = readFileSync(path, 'utf8');
    const block = (name: string) => source.match(new RegExp(`^${name} = \\(\\n([\\s\\S]*?)^\\)`, 'm'))?.[1];
    const literal = (text: string) => [...text.matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map(match => match[2].replace(/\\(.)/g, '$1')).join('');
    const list = block('PROJECT_HOLD_MESSAGES');
    const server = list?.split(',').map(entry => entry.trim()).filter(Boolean).map(name => literal(block(name) ?? ''));

    it('are the controller\'s PROJECT_HOLD_MESSAGES, string for string', async () => {
        const { PROJECT_HOLD_MESSAGES } = await import('./my-virtual-desktop-sessions');
        expect(list).toBeDefined();
        expect(server!.every(message => message.length > 40)).toBe(true);
        expect(PROJECT_HOLD_MESSAGES).toEqual(server);
    });
});
