import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import VirtualDesktopDebug from './virtual-desktop-debug';
import { initTestAppContext } from '../../test-support';

function renderPage() {
    render(
        <MemoryRouter>
            <VirtualDesktopDebug
                ideaPageId="virtual-desktop-debug"

                onPageChange={() => {}}
                sideNavHeader={{ text: 'IDEA', href: '#/' }}
                sideNavItems={[]}
                onSideNavChange={() => {}}
                onFlashbarChange={() => {}}
                flashbarItems={[]}
            />
        </MemoryRouter>
    );
}

describe('virtual desktop debug page', () => {
    afterEach(() => vi.restoreAllMocks());

    it('stops spinning and says so when the broker cannot be reached', async () => {
        const dcvClient = initTestAppContext().client().virtualDesktopDCV();
        vi.spyOn(dcvClient, 'describeServers').mockRejectedValue(new Error('Service Unavailable'));
        vi.spyOn(dcvClient, 'describeSessions').mockRejectedValue(new Error('Service Unavailable'));
        renderPage();
        expect(await screen.findByText('Could not reach the broker.')).toBeInTheDocument();
        expect(screen.getByText('Broker unreachable')).toBeInTheDocument();
        expect(document.querySelector('.fa-spin')).toBeNull();
    });

    it('says when there is more than it shows', async () => {
        const dcvClient = initTestAppContext().client().virtualDesktopDCV();
        vi.spyOn(dcvClient, 'describeServers').mockResolvedValue({ response: { servers: [], next_token: 'more' } } as any);
        vi.spyOn(dcvClient, 'describeSessions').mockResolvedValue({ response: { sessions: [] } } as any);
        renderPage();
        expect(await screen.findByText('Showing the first page only.')).toBeInTheDocument();
    });

    // the JSON tree takes its colours from the theme tokens, so both themes render the same markup
    it.each([true, false])('renders the broker health payloads in the JSON viewer (darkMode=%s)', async (darkMode) => {
        const context = initTestAppContext();
        context.setDarkMode(darkMode);
        const dcvClient = context.client().virtualDesktopDCV();
        vi.spyOn(dcvClient, 'describeServers').mockResolvedValue({
            response: { request_id: 'req-1', servers: [{ instance_id: 'i-0abc' }] }
        } as any);
        vi.spyOn(dcvClient, 'describeSessions').mockResolvedValue({
            response: { request_id: 'req-2', sessions: [{ id: 'session-1' }] }
        } as any);

        render(
            <MemoryRouter>
                <VirtualDesktopDebug
                    ideaPageId="virtual-desktop-debug"

                    onPageChange={() => {}}
                    sideNavHeader={{ text: 'IDEA', href: '#/' }}
                    sideNavItems={[]}
                    onSideNavChange={() => {}}
                    onFlashbarChange={() => {}}
                    flashbarItems={[]}
                />
            </MemoryRouter>
        );

        // a table first; the raw payload, without request_id, only behind the expander
        expect(await screen.findByRole('columnheader', { name: /Availability/ })).toBeInTheDocument();
        const raw = screen.getByRole('button', { name: 'Raw broker response (hosts)' });
        expect(raw).toHaveAttribute('aria-expanded', 'false');
        await userEvent.click(raw);
        expect(await screen.findByText('servers')).toBeInTheDocument();
        expect(screen.queryByText('request_id')).toBeNull();
        expect(screen.getAllByText('"i-0abc"').length).toBeGreaterThan(0);
    });
});

describe('instances with no desktop', () => {
    afterEach(() => vi.restoreAllMocks());

    function clients() {
        const context = initTestAppContext();
        const dcvClient = context.client().virtualDesktopDCV();
        vi.spyOn(dcvClient, 'describeServers').mockResolvedValue({ response: { servers: [] } } as any);
        vi.spyOn(dcvClient, 'describeSessions').mockResolvedValue({ response: { sessions: [] } } as any);
        return context.client().virtualDesktopAdmin();
    }

    it('reads the list when the page opens', async () => {
        vi.spyOn(clients(), 'listOrphanInstances').mockResolvedValue({ listing: [{ instance_id: 'i-orphan', state: 'running' }] });
        renderPage();
        await userEvent.click(await screen.findByRole('button', { name: 'Instances' }));
        expect(await screen.findByText('i-orphan')).toBeInTheDocument();
    });

    it('stops and says so when the list cannot be read', async () => {
        vi.spyOn(clients(), 'listOrphanInstances').mockRejectedValue(new Error('denied'));
        renderPage();
        await userEvent.click(await screen.findByRole('button', { name: 'Instances' }));
        expect(await screen.findByText('Could not read these instances.')).toBeInTheDocument();
    });
});

describe('broker hosts', () => {
    afterEach(() => vi.restoreAllMocks());

    it('lists unavailable hosts first with their reason, and sums them up in one line', async () => {
        const dcvClient = initTestAppContext().client().virtualDesktopDCV();
        vi.spyOn(dcvClient, 'describeServers').mockResolvedValue({ response: { servers: [
            { id: 'a', ip: '10.0.0.1', hostname: 'ip-10-0-0-1', availability: 'AVAILABLE', version: '2025.0', host: { aws: { ec2_instance_type: 'g6.2xlarge' } } },
            { id: 'b', ip: '10.0.0.2', hostname: 'ip-10-0-0-2', availability: 'UNAVAILABLE', unavailability_reason: 'SERVER_NOT_READY' },
        ] } } as any);
        vi.spyOn(dcvClient, 'describeSessions').mockResolvedValue({ response: { sessions: { s1: { id: 's1', name: 'Wing', owner: 'ana', state: 'READY' } } } } as any);
        renderPage();
        expect(await screen.findByText('Server not ready')).toBeInTheDocument();
        const rows = screen.getAllByRole('row').slice(1);
        expect(rows[0]).toHaveTextContent('ip-10-0-0-2');
        expect(screen.getByRole('list', { name: 'Broker summary' })).toHaveTextContent('2 hosts, 1 unavailable');
        expect(screen.getByRole('list', { name: 'Broker summary' })).toHaveTextContent('1 session on the broker');
        await userEvent.click(screen.getByRole('button', { name: 'Sessions' }));
        expect(await screen.findByText('Wing')).toBeInTheDocument();
    });
});
