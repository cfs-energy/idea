import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import {vi} from 'vitest';
import IdeaAppLayout from './index';
import IdeaSplitPanel from '../split-panel';
import {Header} from '../../ui';
import {initTestAppContext} from '../../test-support';
import {MaintenanceSettings} from '../../service/cluster-settings-service';
import {formatDateTime} from '../../common/dates';

// Every signed-in page routes through this layout, which is where the banner is rendered.

const layoutProps = {
    ideaPageId: 'test-page',
    onPageChange: () => {},
    sideNavHeader: {text: 'IDEA', href: '#/'},
    sideNavItems: [],
    onSideNavChange: () => {},
    onFlashbarChange: () => {},
    flashbarItems: [],
    content: <p>page body</p>
} as any;

function renderLayout(maintenance: MaintenanceSettings) {
    const context = initTestAppContext();
    const clusterSettings = context.getClusterSettingsService();
    // What the page was served with, and what the poll reads back.
    clusterSettings.maintenance = maintenance;
    vi.spyOn(clusterSettings, 'fetchMaintenance').mockResolvedValue(maintenance);
    return render(
        <MemoryRouter>
            <IdeaAppLayout {...layoutProps} />
        </MemoryRouter>
    );
}

describe('maintenance banner', () => {
    it('shows the message while the window is open', async () => {
        renderLayout({enabled: true, message: 'Scheduler closed for the 26.09 upgrade.', ends_at: ''});

        expect(await screen.findByText('Cluster maintenance')).not.toBeNull();
        expect(screen.getByText('Scheduler closed for the 26.09 upgrade.')).not.toBeNull();
    });

    it('shows nothing while the window is closed', async () => {
        renderLayout({enabled: false, message: 'Scheduler closed for the 26.09 upgrade.', ends_at: ''});

        // The page itself still renders; only the banner is absent.
        expect(await screen.findByText('page body')).not.toBeNull();
        expect(screen.queryByText('Cluster maintenance')).toBeNull();
        expect(screen.queryByText('Scheduler closed for the 26.09 upgrade.')).toBeNull();
    });

    it('adds the end of the window in the reader timezone', async () => {
        renderLayout({enabled: true, message: 'Scheduler closed.', ends_at: '2026-09-15T18:00:00Z'});

        // Rendered in the browser timezone, so the expected text is derived the same way.
        const localEnd = formatDateTime(new Date('2026-09-15T18:00:00Z'));
        expect(await screen.findByText(`Scheduler closed. Expected to end ${localEnd}.`)).not.toBeNull();
    });

    it('falls back to a generic message when the window is opened without one', async () => {
        renderLayout({enabled: true, message: '', ends_at: ''});

        expect(await screen.findByText('This cluster is undergoing maintenance.')).not.toBeNull();
    });

    it('drops an unparsable end time instead of rendering "Invalid date"', async () => {
        renderLayout({enabled: true, message: 'Scheduler closed.', ends_at: 'next tuesday'});

        expect(await screen.findByText('Scheduler closed.')).not.toBeNull();
    });

    it('takes the banner down when the poll reports the window closed', async () => {
        const context = initTestAppContext();
        const clusterSettings = context.getClusterSettingsService();
        clusterSettings.maintenance = {enabled: true, message: 'Scheduler closed.', ends_at: ''};
        vi.spyOn(clusterSettings, 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});

        render(
            <MemoryRouter>
                <IdeaAppLayout {...layoutProps} />
            </MemoryRouter>
        );

        await waitFor(() => expect(screen.queryByText('Cluster maintenance')).toBeNull());
    });
});

describe('shell frame', () => {
    const quiet = {enabled: false, message: '', ends_at: ''};
    const mount = (props: any = {}) => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'fetchMaintenance').mockResolvedValue(quiet);
        return render(<MemoryRouter><IdeaAppLayout {...layoutProps} {...props}/></MemoryRouter>);
    };

    it('has the landmarks, a skip button that lands in the page, and the release in the footer', async () => {
        mount();
        expect(screen.getByRole('banner')).toBeInTheDocument();
        expect(screen.getByRole('navigation', {name: 'Main'})).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Skip to content'}));
        expect(screen.getByRole('main')).toHaveFocus();
        expect(screen.getByRole('main')).toHaveTextContent('page body');
        expect(screen.getByText(/^Release v/)).toBeInTheDocument();
    });

    it('folds the navigation behind the Menu button', async () => {
        const {container} = mount();
        const menu = screen.getByRole('button', {name: 'Menu'});
        expect(menu).toHaveAttribute('aria-expanded', 'false');
        expect(menu).toHaveAttribute('aria-controls', screen.getByRole('navigation', {name: 'Main'}).parentElement!.id);
        await userEvent.click(menu);
        expect(menu).toHaveAttribute('aria-expanded', 'true');
        expect(container.querySelector('.idea-shell--nav-open')).not.toBeNull();
    });

    it('links Help to the documentation for the page, in a new tab', () => {
        mount({ideaPageId: 'my-costs'});
        const help = screen.getByRole('link', {name: /^Help/});
        expect(help).toHaveAttribute('href', 'https://docs.idea-hpc.com/first-time-users/my-costs');
        expect(help).toHaveAttribute('target', '_blank');
        expect(help).toHaveAttribute('rel', 'noopener noreferrer');
        expect(screen.queryByRole('complementary', {name: 'Help'})).toBeNull();
    });

    it('docks a split panel that opens, resizes from the keyboard and runs its actions', async () => {
        const stop = vi.fn(), connect = vi.fn(), onSplitPanelToggle = vi.fn(), onSplitPanelResize = vi.fn();
        mount({
            onSplitPanelToggle, onSplitPanelResize,
            splitPanel: <IdeaSplitPanel title="beamline" description="1 desktop selected" primaryAction={{id: 'connect', text: 'Connect', onClick: connect}}
                                        secondaryActions={[{id: 'stop', text: 'Stop', onClick: stop}]}><p>desktop details</p></IdeaSplitPanel>
        });
        expect(screen.getByRole('heading', {name: 'beamline'})).toBeInTheDocument();
        expect(screen.queryByText('desktop details')).toBeNull();
        await userEvent.click(screen.getByRole('button', {name: 'Open panel'}));
        expect(onSplitPanelToggle.mock.lastCall![0].detail).toEqual({open: true});
        expect(screen.getByText('desktop details')).toBeInTheDocument();

        const handle = screen.getByRole('separator', {name: 'Resize panel'});
        const before = Number(handle.getAttribute('aria-valuenow'));
        fireEvent.keyDown(handle, {key: 'ArrowUp'});
        expect(Number(screen.getByRole('separator', {name: 'Resize panel'}).getAttribute('aria-valuenow'))).toBeGreaterThan(before);
        expect(onSplitPanelResize).toHaveBeenCalled();

        await userEvent.click(screen.getByRole('button', {name: 'Connect'}));
        expect(connect).toHaveBeenCalledTimes(1);
        await userEvent.click(screen.getByRole('button', {name: 'Actions'}));
        await userEvent.click(screen.getByRole('menuitem', {name: 'Stop'}));
        expect(stop).toHaveBeenCalledTimes(1);

        await userEvent.click(screen.getByRole('button', {name: 'Close panel'}));
        expect(screen.queryByText('desktop details')).toBeNull();
    });
});

describe('breadcrumbs', () => {
    const open = (path: string, state?: unknown, items?: {text: string; href: string}[]) => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
        return render(<MemoryRouter initialEntries={[{pathname: path, state}]}><IdeaAppLayout {...layoutProps} breadcrumbItems={items}/></MemoryRouter>);
    };

    it('leaves out a trail of one crumb, which would only repeat the title', async () => {
        open('/somewhere', undefined, [{text: 'My account', href: '#'}]);
        expect(await screen.findByText('page body')).toBeInTheDocument();
        expect(screen.queryByLabelText('Breadcrumbs')).toBeNull();
    });

    it('keeps a trail of two', async () => {
        open('/somewhere', undefined, [{text: 'Reports', href: '#/home/custom-dashboard'}, {text: 'Ops dashboard', href: ''}]);
        expect(await screen.findByLabelText('Breadcrumbs')).toHaveTextContent('Ops dashboard');
    });

    it('titles a record page with its own h1 and drops the section tabs', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});
        vi.spyOn(context.auth(), 'hasModuleAccess').mockReturnValue(true);
        vi.spyOn(context.auth(), 'isModuleAdmin').mockReturnValue(true);
        const header = <Header variant="h1">Daily driver</Header>;
        const {unmount} = render(<MemoryRouter initialEntries={['/virtual-desktop/sessions/abc']}><IdeaAppLayout {...layoutProps} header={header}/></MemoryRouter>);
        expect(await screen.findByRole('heading', {level: 1, name: 'Daily driver'})).toBeInTheDocument();
        expect(screen.queryByRole('tab', {name: 'Sessions'})).toBeNull();
        unmount();
        render(<MemoryRouter initialEntries={['/virtual-desktop/sessions']}><IdeaAppLayout {...layoutProps} header={header}/></MemoryRouter>);
        // the list itself keeps the section title
        expect(await screen.findByRole('heading', {level: 1, name: 'Manage desktops'})).toBeInTheDocument();
    });

    it('says where the retired dashboard went, once, in a notice that can be dismissed', async () => {
        open('/home/active-jobs', {retiredDashboard: true});
        expect(await screen.findByText(/The dashboard has moved here/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Dismiss'}));
        expect(screen.queryByText(/The dashboard has moved here/)).toBeNull();
    });
});

describe('help', () => {
    const open = (props: object) => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});
        return render(<MemoryRouter><IdeaAppLayout {...layoutProps} {...props}/></MemoryRouter>);
    };

    it('sits at the end of the h1 row when there is no breadcrumb', async () => {
        const {container} = open({header: <Header variant="h1" actions={<button type="button">Act</button>}>Page</Header>});
        const help = await screen.findByRole('link', {name: /^Help/});
        // shell.css puts a help-only bar beside the page header, on its row
        const bar = help.closest('.idea-shell__bar--help-only')!;
        expect(bar).not.toBeNull();
        expect(bar.parentElement!.querySelector(':scope > .idea-shell__header')).toHaveTextContent('Page');
        expect(container.querySelector('.ui-header__actions')).not.toContainElement(help);
    });

    it('keeps its own row for a page with no h1 of its own', async () => {
        open({});
        expect((await screen.findByRole('link', {name: /^Help/})).closest('.idea-shell__bar')).not.toBeNull();
    });

    it('is left off the page for a route that does not exist', async () => {
        open({ideaPageId: 'not-found'});
        await screen.findByText('page body');
        expect(screen.queryByRole('link', {name: /^Help/})).toBeNull();
    });
});

describe('a page that crashes', () => {
    it('replaces only the page content: the header and navigation stay', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});
        const Bomb = () => {
            throw new TypeError('Cannot read properties of undefined');
        };
        render(<MemoryRouter><IdeaAppLayout {...layoutProps} content={<Bomb/>}/></MemoryRouter>);
        expect(await screen.findByText('This page hit a problem')).not.toBeNull();
        expect(screen.getByRole('button', {name: 'Skip to content'})).not.toBeNull();
        expect(document.querySelector('.idea-shell__nav')).not.toBeNull();
    });
});
