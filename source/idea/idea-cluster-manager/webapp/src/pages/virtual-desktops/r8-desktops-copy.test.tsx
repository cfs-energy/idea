import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import VirtualDesktopSoftwareStackEditForm from './forms/virtual-desktop-software-stack-edit-form';
import { DcvClientHelpModal } from './components/dcv-client-help-modal';
import { initTestAppContext } from '../../test-support';

const STACK = { stack_id: 's', base_os: 'rocky9', name: 'Rocky', projects: [], min_ram: { value: 8, unit: 'gb' }, min_storage: { value: 50, unit: 'gb' } } as any;

describe('stack edit dialog', () => {
    it('asks in the units the lists show, in sentence case, with a verb on the button', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.client().virtualDesktopUtils(), 'listAllowedInstanceTypes').mockResolvedValue({ listing: [] } as any);
        vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({ projects: [] } as any);
        render(<VirtualDesktopSoftwareStackEditForm softwareStack={STACK} onSubmit={() => Promise.resolve(true)} onDismiss={() => {}}/>);
        expect(await screen.findByText('Minimum memory (GiB)')).toBeInTheDocument();
        expect(screen.getByText('Minimum storage (GiB)')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();
        expect(screen.queryByText(/\(GB\)|Submit|Stack Name/)).toBeNull();
    });
});

describe('DCV client help modal', () => {
    const SESSION = { name: 'd1', state: 'READY' } as any;
    const props = { session: SESSION, onDismiss: () => {}, onDownloadDcvSessionFile: () => Promise.resolve(true), onLaunchSession: () => Promise.resolve(true), visible: true };
    const phone = (matches: boolean) => vi.spyOn(window, 'matchMedia').mockImplementation(((media: string) => ({ matches, media, addEventListener: () => {}, removeEventListener: () => {} })) as any);

    it('shows the OS tabs on a wide screen', () => {
        phone(false);
        initTestAppContext();
        render(<DcvClientHelpModal {...props}/>);
        expect(screen.getAllByRole('tab')).toHaveLength(5);
    });

    it('swaps the tab strip for one select on a phone, so no tab is cut off', () => {
        phone(true);
        initTestAppContext();
        render(<DcvClientHelpModal {...props}/>);
        expect(screen.queryAllByRole('tab')).toHaveLength(0);
        expect(screen.getByRole('button', { name: 'Client' })).toBeInTheDocument();
    });
});
