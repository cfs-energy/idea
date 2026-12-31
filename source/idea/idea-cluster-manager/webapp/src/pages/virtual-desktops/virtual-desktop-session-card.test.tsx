import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VirtualDesktopSessionCard, { describeSchedule, primaryAction, stoppedAgo } from './components/virtual-desktop-session-card';
import { initTestAppContext } from '../../test-support';
import { desktopTerminalReason, shellStore } from '../home/terminal/shell-store';

const BASE = {
    idea_session_id: 'session-1',
    dcv_session_id: 'dcv-1',
    name: 'my-desktop',
    owner: 'someuser',
    base_os: 'amazonlinux2023',
    software_stack: { base_os: 'amazonlinux2023', ami_id: 'ami-0', launch_tenancy: 'default' },
    server: { instance_id: 'i-0123', instance_type: 'm6i.xlarge', private_ip: '10.0.0.5' },
    project: { project_id: 'p1', title: 'Project A' },
    created_on: '2026-01-02T03:04:05Z'
} as any;

function renderCard(state: string, props: any = {}) {
    initTestAppContext();
    const handlers = {
        onLaunchSession: vi.fn().mockResolvedValue(true),
        onStartSession: vi.fn().mockResolvedValue(true),
        onDownloadDcvSessionFile: vi.fn().mockResolvedValue(true),
        onConnectHelp: vi.fn().mockResolvedValue(true)
    };
    const card = (overrides: any = {}) => <VirtualDesktopSessionCard
        virtualDesktopClient={{} as any}
        isActiveDirectory={false}
        session={{ ...BASE, state }}
        {...handlers}
        {...props}
        {...overrides}/>;
    const view = render(card());
    return {...handlers, rerender: (overrides: any) => view.rerender(card(overrides))};
}

describe('primaryAction', () => {
    it.each([
        ['READY', 'Connect', 'connect'],
        ['STOPPED', 'Start', 'start'],
        ['ERROR', 'Show info', 'info'],
        // on its way: nothing to do yet, so no action
        ['PROVISIONING', 'Connect', undefined],
        ['RESUMING', 'Connect', undefined],
        ['STOPPING', 'Start', undefined],
        ['DELETING', 'Connect', undefined]
    ])('%s leads with %s', (state, label, action) => {
        expect(primaryAction({ state } as any, true, false)).toEqual({ label, action });
    });

    it('does not offer Start when the desktop cannot be started from here', () => {
        expect(primaryAction({ state: 'STOPPED' } as any, false, false)).toEqual({ label: 'Connect' });
    });

    it('leads a failed desktop with Reboot when the owner can reboot it', () => {
        expect(primaryAction({ state: 'ERROR' } as any, true, false, true)).toEqual({ label: 'Reboot', action: 'reboot' });
    });

    it('offers another launch, not a reboot, once a failed start has released the host', () => {
        const failed = { state: 'ERROR', failure_reason: 'The GPU driver failed to install. The host has been released.' } as any;
        expect(primaryAction(failed, true, false, false, true)).toEqual({ label: 'Launch again', action: 'launch' });
        // it had a remote session, so its host is its own and can be rebooted
        expect(primaryAction({ ...failed, dcv_session_id: 'd1' }, true, false, true, true)).toEqual({ label: 'Reboot', action: 'reboot' });
    });
});

describe('describeSchedule', () => {
    it('names the cluster timezone the hours run in', () => {
        expect(describeSchedule({ schedule_type: 'CUSTOM_SCHEDULE', start_up_time: '08:00', shut_down_time: '18:00' }, 30, undefined, 'UTC'))
            .toBe('Runs 08:00–18:00 UTC, then stops after 30 min idle');
    });

    it('says what will happen', () => {
        expect(describeSchedule({ schedule_type: 'START_ALL_DAY' }, 30)).toBe('Always on');
        expect(describeSchedule({ schedule_type: 'STOP_ON_IDLE' }, 30)).toBe('Stops after 30 min idle');
        expect(describeSchedule({ schedule_type: 'STOP_ON_IDLE' }, 0)).toBe('Stops when idle');
        expect(describeSchedule({ schedule_type: 'CUSTOM_SCHEDULE', start_up_time: '08:00', shut_down_time: '18:00' }, 0))
            .toBe('Runs 08:00–18:00, then stops when idle');
        expect(describeSchedule({ schedule_type: 'WORKING_HOURS' }, 0, { start_up_time: '09:00', shut_down_time: '17:00' }))
            .toBe('Runs 09:00–17:00, then stops when idle');
        expect(describeSchedule({ schedule_type: 'NO_SCHEDULE' }, 0)).toBe('No schedule today');
    });
});

describe('virtual desktop session card', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each(['ubuntu2604', 'rocky10', 'windows2022', 'amazonlinux2023'])('replaces a black %s preview and still connects', async (base_os) => {
        const data = new Uint8ClampedArray(32 * 32 * 4);
        for (let i = 3; i < data.length; i += 4) data[i] = 255;
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
            drawImage: vi.fn(), getImageData: () => ({ data })
        } as any);
        const handlers = renderCard('READY', { screenshot: 'black', session: { ...BASE, state: 'READY', base_os } });
        fireEvent.load(screen.getByAltText('Desktop preview'));
        expect(screen.getByText('Desktop locked for security.')).toBeInTheDocument();
        expect(screen.getByText('Preview unavailable. Connect to unlock.')).toBeInTheDocument();
        expect(screen.queryByAltText('Desktop preview')).not.toBeInTheDocument();
        const placeholder = screen.getByText('Preview unavailable. Connect to unlock.');
        expect(placeholder.closest('button')).toHaveAccessibleName(/^Connect to /);
        await userEvent.setup().click(placeholder);
        expect(handlers.onLaunchSession).toHaveBeenCalledWith(expect.objectContaining({idea_session_id: BASE.idea_session_id}));
    });

    it.each(['normal', 'canvas unavailable'])('keeps a preview for %s', (kind) => {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
            if (kind === 'canvas unavailable') throw new Error('canvas unavailable');
            return { drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(32 * 32 * 4).fill(255) }) } as any;
        });
        renderCard('READY', { screenshot: 'normal' });
        fireEvent.load(screen.getByAltText('Desktop preview'));
        expect(screen.getByAltText('Desktop preview')).toBeInTheDocument();
        expect(screen.queryByText('Desktop locked for security.')).not.toBeInTheDocument();
    });

    it('allows JPEG noise and clears the locked card when a new preview has content', () => {
        const data = new Uint8ClampedArray(32 * 32 * 4).fill(8);
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
            drawImage: vi.fn(), getImageData: () => ({ data })
        } as any);
        const card = renderCard('READY', { screenshot: 'near-black' });
        fireEvent.load(screen.getByAltText('Desktop preview'));
        expect(screen.getByText('Desktop locked for security.')).toBeInTheDocument();
        data[0] = 9;
        card.rerender({ screenshot: 'new-content' });
        fireEvent.load(screen.getByAltText('Desktop preview'));
        expect(screen.queryByText('Desktop locked for security.')).not.toBeInTheDocument();
        expect(screen.getByAltText('Desktop preview')).toHaveAttribute('src', 'data:image/jpeg;base64,new-content');
    });

    it('connects a ready desktop from the primary button', async () => {
        const handlers = renderCard('READY');
        await userEvent.setup().click(screen.getByRole('button', { name: 'Connect' }));
        expect(handlers.onLaunchSession).toHaveBeenCalled();
    });

    it('starts a stopped desktop from the primary button', async () => {
        const handlers = renderCard('STOPPED');
        await userEvent.setup().click(screen.getByRole('button', { name: 'Start' }));
        expect(handlers.onStartSession).toHaveBeenCalled();
    });

    it.each([
        ['READY', 'Connect', 'onLaunchSession'],
        ['STOPPED', 'Start', 'onStartSession']
    ])('%s shows progress on %s and ignores a second click until the answer', async (state, name, handler) => {
        let answer: (value: boolean) => void = () => {};
        const request = vi.fn(() => new Promise<boolean>(resolve => { answer = resolve; }));
        renderCard(state, { [handler]: request });
        const button = screen.getByRole('button', { name });
        fireEvent.click(button);
        fireEvent.click(button);
        expect(request).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'true'));
        await act(async () => answer(true));
        expect(button).not.toHaveAttribute('aria-busy');
        fireEvent.click(button);
        expect(request).toHaveBeenCalledTimes(2);
    });

    it('does not start a second connect from the preview while one is out', async () => {
        const request = vi.fn(() => new Promise<boolean>(() => {}));
        renderCard('READY', { onLaunchSession: request });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
        fireEvent.click(screen.getByText('Preview not captured yet'));
        expect(request).toHaveBeenCalledTimes(1);
    });

    it('draws no Start or Connect while a desktop is stopping, and says when Start comes back', () => {
        renderCard('STOPPING');
        expect(screen.queryByRole('button', { name: /^(Start|Connect)$/ })).not.toBeInTheDocument();
        expect(screen.getByText('You can start it again once it has stopped.')).toBeInTheDocument();
    });

    it('shows a placeholder that matches the state', () => {
        renderCard('READY');
        expect(screen.getByText('Preview not captured yet')).toBeInTheDocument();
    });

    it('says a preview failed instead of waiting for it forever, and still connects', async () => {
        const handlers = renderCard('READY', { previewFailed: true });
        expect(screen.queryByText('Preview not captured yet')).not.toBeInTheDocument();
        await userEvent.setup().click(screen.getByText('Preview unavailable. You can still connect.'));
        expect(handlers.onLaunchSession).toHaveBeenCalled();
    });

    it('connects from the not-captured placeholder like the preview', async () => {
        const handlers = renderCard('READY');
        const placeholder = screen.getByText('Preview not captured yet');
        expect(placeholder.closest('button')).toHaveAccessibleName(/^Connect to /);
        await userEvent.setup().click(placeholder);
        expect(handlers.onLaunchSession).toHaveBeenCalled();
    });

    it('connects from the preview with the keyboard too', async () => {
        const handlers = renderCard('READY', { screenshot: 'running' });
        const user = userEvent.setup();
        const preview = screen.getByAltText('Desktop preview').closest('button')!;
        preview.focus();
        await user.keyboard('{Enter}');
        expect(handlers.onLaunchSession).toHaveBeenCalled();
    });

    it('groups the client file with the menu, and leaves it out until the desktop runs', async () => {
        renderCard('READY');
        const file = screen.getByRole('button', {name: 'DCV client file'});
        expect(file.closest('.vd-card__tools')).toContainElement(screen.getByRole('button', {name: 'Actions'}));
        expect(screen.queryByRole('button', {name: 'About the DCV client file'})).not.toBeInTheDocument();
    });

    it('gives a stopped desktop one row: Start, then the menu', () => {
        renderCard('STOPPED');
        const start = screen.getByRole('button', {name: 'Start'});
        expect(start).toHaveClass('ui-btn--primary');
        expect(start.closest('.vd-card__pair')).toContainElement(screen.getByRole('button', {name: 'Actions'}));
        expect(screen.queryByRole('button', {name: 'DCV client file'})).not.toBeInTheDocument();
        expect(document.querySelector('.vd-card__row')).toBeNull();
    });

    it('groups the state actions in an expandable menu group', async () => {
        renderCard('READY');
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', {name: 'Actions'}));
        const group = screen.getByRole('menuitem', {name: 'Desktop state'});
        expect(group).toHaveAttribute('aria-expanded', 'false');
        await user.click(group);
        expect(screen.getByRole('menuitem', {name: 'Reboot'})).toBeInTheDocument();
    });

    it('drops the last capture once the desktop stops', () => {
        const card = renderCard('READY', { screenshot: 'running' });
        expect(screen.getByAltText('Desktop preview')).toBeInTheDocument();
        card.rerender({ session: { ...BASE, state: 'STOPPED' } });
        expect(screen.queryByAltText('Desktop preview')).not.toBeInTheDocument();
        expect(screen.getAllByText('Stopped').length).toBe(1);
    });

    it('gives a stopped desktop a resting screen that starts on click', async () => {
        const fourDaysAgo = new Date(Date.now() - 4 * 86400e3).toISOString();
        const handlers = renderCard('STOPPED', { session: { ...BASE, state: 'STOPPED', hibernation_enabled: true, stopped_on: fourDaysAgo, updated_on: new Date().toISOString() } });
        expect(screen.getByText('Stopped · hibernated')).toBeInTheDocument();
        const slot = screen.getByText('Memory saved').closest('.vd-card__preview')!;
        expect(slot).toHaveClass('vd-card__preview--rest');
        expect(screen.getByText('Stopped 4 days ago')).toBeInTheDocument();
        // name, state and OS come first
        expect(document.querySelector('.vd-card__head')!.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        await userEvent.setup().click(screen.getByRole('button', { name: 'Start my-desktop' }));
        expect(handlers.onStartSession).toHaveBeenCalled();
    });

    it('has the same preview slot in every state', () => {
        for (const state of ['READY', 'STOPPED', 'ERROR', 'RESUMING', 'STOPPING']) {
            const { unmount } = render(<VirtualDesktopSessionCard virtualDesktopClient={{} as any} isActiveDirectory={false} session={{ ...BASE, state }}
                onLaunchSession={vi.fn()} onDownloadDcvSessionFile={vi.fn()} onConnectHelp={vi.fn()}/>);
            expect(document.querySelectorAll('.vd-card__preview').length).toBe(1);
            unmount();
        }
    });

    it('never puts Terminate beside Start; it is in the Actions menu', async () => {
        renderCard('STOPPED', { onDeleteSession: vi.fn().mockResolvedValue(true) });
        expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Terminate' })).not.toBeInTheDocument();
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Actions' }));
        await user.click(screen.getByText('Desktop state'));
        expect(screen.getByRole('menuitem', { name: 'Terminate' })).toBeInTheDocument();
    });

    it('puts OS and instance type in one line and the project in one badge', () => {
        renderCard('READY');
        expect(document.querySelector('.vd-card__spec')).toHaveTextContent('Amazon Linux 2023 · m6i.xlarge');
        // the OS is a name in the sans; only the instance type is data in the mono face
        expect(screen.getByText('m6i.xlarge')).toHaveClass('mono');
        expect(document.querySelector('.vd-card__spec')).not.toHaveClass('mono');
        expect(screen.getByText('Project A')).toBeInTheDocument();
    });

    it('labels the DCV client file and links to client setup from the menu', async () => {
        const handlers = renderCard('READY');
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'DCV client file' }));
        expect(handlers.onDownloadDcvSessionFile).toHaveBeenCalled();
        await user.click(screen.getByRole('button', { name: 'Actions' }));
        await user.click(screen.getByRole('menuitem', { name: /Use the DCV client app/ }));
        expect(handlers.onConnectHelp).toHaveBeenCalled();
    });

    it('leads the info view with plain facts and puts ids behind Technical details', async () => {
        renderCard('ERROR');
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Show info' }));
        for (const label of ['Project', 'State', 'Operating system', 'Size', 'Created']) {
            expect(screen.getByText(label)).toBeInTheDocument();
        }
        expect(screen.getAllByText('Failed')).toHaveLength(2);
        expect(screen.queryByText('ERROR')).not.toBeInTheDocument();
        for (const hidden of ['DCV session ID', 'AMI ID', 'Tenancy']) {
            expect(screen.queryByText(hidden)).not.toBeInTheDocument();
        }
        const section = screen.getByRole('button', { name: 'Technical details' });
        expect(section).toHaveAttribute('aria-expanded', 'false');
        await user.click(section);
        expect(section).toHaveAttribute('aria-expanded', 'true');
        for (const label of ['Desktop ID', 'Remote session ID', 'Instance ID', 'Private IP', 'Image ID']) {
            expect(screen.getByText(label)).toBeInTheDocument();
        }
        expect(screen.getByText('session-1')).toBeInTheDocument();
        expect(screen.getByText('10.0.0.5')).toBeInTheDocument();
    });

    it('shows the plain word for the state in the info view', async () => {
        renderCard('READY');
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Actions' }));
        await user.click(screen.getByRole('menuitem', { name: 'Show info' }));
        expect(screen.getAllByText('Ready')).toHaveLength(2);
        expect(screen.queryByText('READY')).not.toBeInTheDocument();
    });

    // the reason only renders on hover in a browser, so read it from the card
    const reasons = (session: any, isActiveDirectory = false) => {
        const card = new (VirtualDesktopSessionCard as any)({ session: { ...BASE, ...session }, isActiveDirectory });
        return { share: card.canUpdateSessionPermission() ? undefined : card.sharingDisabledReason(), update: card.canUpdateSession() ? undefined : card.updateDisabledReason() };
    };

    it('explains a disabled menu item with its actual cause', () => {
        expect(reasons({ state: 'DELETING' })).toEqual({ share: 'This desktop is being terminated.', update: 'This desktop is being terminated.' });
        expect(reasons({ state: 'READY' }).update).toBe('Stop the desktop to rename or resize it.');
        expect(reasons({ state: 'READY', base_os: 'windows2022' }).share).toMatch(/Windows desktops can only be shared/);
        expect(reasons({ state: 'READY', base_os: 'windows2022' }, true).share).toBeUndefined();
    });
});

describe('a failed desktop', () => {
    const NEXT_STEP = 'This desktop failed. Your shared storage is not affected.';

    it('says what to do even when no reason was recorded, and leads with Reboot', async () => {
        const onRebootSession = vi.fn().mockResolvedValue(true);
        renderCard('ERROR', { session: { ...BASE, state: 'ERROR' }, onRebootSession });
        expect(screen.getByText(NEXT_STEP).closest('.vd-card__preview')).not.toBeNull();
        await userEvent.setup().click(screen.getByRole('button', { name: 'Reboot' }));
        expect(onRebootSession).toHaveBeenCalled();
    });

    it('adds the reason without the log location meant for administrators', () => {
        renderCard('ERROR', { session: { ...BASE, state: 'ERROR', failure_reason: 'The host did not finish starting up. The host startup log is kept in CloudWatch Logs: log group /idea-test/vdc/dcv-host, stream bootstrap_i-0123.' } });
        expect(screen.getByText(NEXT_STEP)).toBeInTheDocument();
        expect(screen.getByText('The host did not finish starting up.')).toBeInTheDocument();
        expect(screen.queryByText(/CloudWatch/)).not.toBeInTheDocument();
    });

    it('says nothing of the kind on a running desktop', () => {
        renderCard('READY');
        expect(screen.queryByText(/This desktop failed/)).not.toBeInTheDocument();
    });
});

describe('preview placeholder', () => {
    const preview = (text: string) => {
        const status = screen.getByText(text).closest('.vd-card__placeholder-body');
        expect(status).not.toBeNull();
        expect(status!.closest('.vd-card__placeholder')).not.toBeNull();
        return status as HTMLElement;
    };

    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();

    it.each([
        ['CREATING', {}], ['INITIALIZING', {}], ['PROVISIONING', {}], ['RESUMING', {}]
    ])('%s %o shows a spinner and how long it has waited, not the state word again', (state, extra: any) => {
        renderCard(state, { session: { ...BASE, state, updated_on: minutesAgo(14), ...extra } });
        expect(preview('14 min').querySelector('.ui-spinner')).not.toBeNull();
        expect(screen.queryByText(/You can leave this page/)).not.toBeInTheDocument();
    });

    it.each([
        ['PROVISIONING', 'Setting up', "Connect opens when it's ready."],
        ['RESUMING', 'Starting', "Connect opens when it's ready."],
        ['STOPPING', 'Stopping', 'You can start it again once it has stopped.'],
        ['DELETING', 'Terminating', 'This desktop is being terminated.']
    ])('%s says its state once, on the status line, and says what it waits for in place of the buttons', (state, status, waiting) => {
        renderCard(state, { session: { ...BASE, state } });
        expect(screen.getByText(waiting)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^(Start|Connect)$|shell/i })).not.toBeInTheDocument();
        expect(screen.getAllByText(status).length).toBe(1);
        expect(screen.queryByText(/Provisioning|Initializing|Creating|Resuming|Deleting/)).not.toBeInTheDocument();
    });

    it.each([
        ['READY', {}, 'Preview not captured yet']
    ])('%s %o shows a line without a spinner', (state, extra, text) => {
        renderCard(state, { session: { ...BASE, state, ...extra } });
        const status = screen.getAllByText(text).map(node => node.closest('.vd-card__placeholder-body')).find(Boolean) as HTMLElement;
        expect(status).toBeTruthy();
        expect(status.querySelector('.ui-spinner')).toBeNull();
    });

    it('drops the spinner once the desktop is ready', () => {
        const card = renderCard('RESUMING', { session: { ...BASE, state: 'RESUMING', updated_on: minutesAgo(5) } });
        expect(preview('5 min').querySelector('.ui-spinner')).not.toBeNull();
        card.rerender({ session: { ...BASE, state: 'READY' } });
        expect(preview('Preview not captured yet').querySelector('.ui-spinner')).toBeNull();
    });
});

describe('desktop recovery', () => {
    it('explains why Connect is unavailable while the session restarts', () => {
        renderCard('INITIALIZING', { session: { ...BASE, state: 'INITIALIZING', recovering: true } });
        expect(screen.getByText('Restarting')).toBeInTheDocument();
        expect(screen.getByText('Try again in a few minutes.').closest('.vd-card__placeholder-body')!.querySelector('.ui-spinner')).not.toBeNull();
        expect(screen.getByText("Connect opens when it's ready.")).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
        expect(screen.queryByText('Preview not captured yet')).not.toBeInTheDocument();
    });

    it('never says Ready beside a restarting session', () => {
        renderCard('READY', { session: { ...BASE, state: 'READY', recovering: true } });
        expect(screen.queryByText('Ready')).not.toBeInTheDocument();
        expect(screen.getByText('Try again in a few minutes.')).toBeInTheDocument();
    });

    it('keeps the READY placeholder clickable', async () => {
        const handlers = renderCard('READY');
        await userEvent.setup().click(screen.getByText('Preview not captured yet'));
        expect(handlers.onLaunchSession).toHaveBeenCalled();
    });
});

describe('Shell action', () => {
    const terminal = async (session: any, targets: any[] = [{ id: 'bastion', label: 'Bastion' }, { id: 'desktop:session-1', label: 'my-desktop' }], props: any = {}) => {
        const context = initTestAppContext();
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
        vi.spyOn(context.auth(), 'getUsername').mockReturnValue(BASE.owner);
        const listTargets = vi.spyOn(context.client().terminal(), 'listTargets').mockResolvedValue({ targets });
        render(<VirtualDesktopSessionCard virtualDesktopClient={{} as any} isActiveDirectory={false} session={{ ...BASE, ...session }}
            onLaunchSession={vi.fn()} onDownloadDcvSessionFile={vi.fn()} onConnectHelp={vi.fn()} {...props}/>);
        return listTargets;
    };
    beforeEach(() => shellStore.reset());
    afterEach(() => { vi.restoreAllMocks(); delete (window as any).idea?.app?.web_terminal_enabled; });

    const SHELL = 'Open a shell on my-desktop';

    it('opens a terminal tab from the shell button beside Connect and from the Actions menu', async () => {
        await terminal({ state: 'READY' });
        const button = await screen.findByRole('button', { name: SHELL });
        await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
        fireEvent.click(button);
        expect(shellStore.get().tabs).toEqual([{ target: 'desktop:session-1', label: 'my-desktop' }]);
        shellStore.close('desktop:session-1');
        await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
        await userEvent.click(screen.getByRole('menuitem', { name: 'Shell' }));
        expect(shellStore.get().active).toBe('desktop:session-1');
    });

    it('pairs with the primary button: outlined in copper, right after it', async () => {
        await terminal({ state: 'READY' });
        const shell = await screen.findByRole('button', { name: SHELL });
        const connect = screen.getByRole('button', { name: 'Connect' });
        expect(shell.textContent).toBe('Shell');
        expect(connect.nextElementSibling).toBe(shell);
        expect(shell).toHaveClass('ui-btn--accent', 'vd-card__key');
        expect(connect).toHaveClass('vd-card__key');
    });

    it('leaves Windows desktops without one, so Connect has the row', async () => {
        await terminal({ state: 'READY', base_os: 'windows2022' });
        expect(screen.queryByRole('button', { name: SHELL })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
    });

    it.each([
        ['a stopped desktop', { state: 'STOPPED' }, 'Start this desktop to use Shell.'],
        ['a broken desktop', { state: 'ERROR' }, 'This desktop is in an error or deleting state.'],
    ])('keeps the shell button, disabled, on %s and says why in the menu', async (_name, session, reason) => {
        await terminal(session);
        expect(screen.getByRole('button', { name: SHELL })).toHaveAttribute('aria-disabled', 'true');
        await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
        expect(screen.getByRole('menuitem', { name: 'Shell' })).toHaveAttribute('aria-disabled', 'true');
        expect(desktopTerminalReason({ ...BASE, ...session } as any, shellStore.get())).toBe(reason);
    });

    it.each([
        ['a desktop whose trust the refresh has not installed yet', { state: 'READY', idea_session_id: 'old' }, 'Shell becomes available after this desktop next starts.'],
    ])('disables the shell button with its reason in the tooltip for %s', async (_name, session, reason) => {
        await terminal(session);
        if (session.state === 'READY') await waitFor(() => expect(shellStore.get().targets).toBeDefined());
        const button = screen.getByRole('button', { name: SHELL });
        expect(button).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(button);
        expect(shellStore.get().tabs).toEqual([]);
        expect(desktopTerminalReason({ ...BASE, ...session } as any, shellStore.get())).toBe(reason);
        fireEvent.focus(button);
        expect((await screen.findAllByText(reason))[0]).toBeInTheDocument();
    });

    it('waits with Connect while the desktop starts: one line, no buttons', async () => {
        await terminal({ state: 'RESUMING' });
        expect(screen.getByText("Connect and Shell open when it's ready.")).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: SHELL })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
    });

    it('opens once the refresh has published the desktop as a target', async () => {
        await terminal({ state: 'READY', idea_session_id: 'old' }, [{ id: 'desktop:old', label: 'my-desktop' }]);
        const button = await screen.findByRole('button', { name: SHELL });
        await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
    });

    it("is not offered on a desktop that is someone else's: the server opens it for its owner only", async () => {
        await terminal({ state: 'READY', owner: 'another-person' });
        expect(screen.queryByRole('button', { name: SHELL })).not.toBeInTheDocument();
    });

    it('is not offered on shared desktops or when Terminal is disabled', async () => {
        await terminal({ state: 'READY' }, undefined, { isSharedSession: true });
        expect(screen.queryByRole('button', { name: SHELL })).not.toBeInTheDocument();
    });

    it('is not offered when the cluster disables Terminal', async () => {
        initTestAppContext();
        (window as any).idea.app.web_terminal_enabled = false;
        const context = initTestAppContext();
        (window as any).idea.app.web_terminal_enabled = false;
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
        render(<VirtualDesktopSessionCard virtualDesktopClient={{} as any} isActiveDirectory={false} session={{ ...BASE, state: 'READY' }}
            onLaunchSession={vi.fn()} onDownloadDcvSessionFile={vi.fn()} onConnectHelp={vi.fn()}/>);
        expect(screen.queryByRole('button', { name: SHELL })).not.toBeInTheDocument();
    });
});

describe('stoppedAgo and compact Home form', () => {
    it('formats how long ago a desktop stopped', () => {
        const now = Date.parse('2026-12-22T12:00:00Z');
        expect(stoppedAgo('2026-12-22T11:59:30Z', now)).toBe('Stopped just now');
        expect(stoppedAgo('2026-12-18T12:00:00Z', now)).toBe('Stopped 4 days ago');
        expect(stoppedAgo(undefined, now)).toBeUndefined();
    });

    it('keeps Home compact: project and Manage stay, addresses, cost and menu stay out', () => {
        renderCard('READY', { compact: true, manageHref: '#/home/virtual-desktops', cost: { rate: '$0.90', window: '$116', windowLabel: 'this month' } });
        expect(screen.getByText('Project A')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Manage my-desktop' })).toHaveAttribute('href', '#/home/virtual-desktops');
        expect(screen.queryByLabelText('Connection details')).not.toBeInTheDocument();
        expect(screen.queryByText('$0.90/h')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Actions' })).not.toBeInTheDocument();
    });
});
