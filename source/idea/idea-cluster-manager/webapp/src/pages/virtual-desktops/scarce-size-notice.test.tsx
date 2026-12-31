import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ScarceSizeNotice from './components/scarce-size-notice';
import { levelOf, likeForLike, needsNewerSize, newerLikeForLike } from '../../components/availability/availability';
import { AppContext } from '../../common';
import { initTestAppContext } from '../../test-support';

const size = (name: string, cpus: number, gib: number, zones: Record<string, string>, gpu = 'NVIDIA', arch = 'x86_64', gpuModel = 'L40S', gpuCount = 1) => ({
    InstanceType: name,
    VCpuInfo: { DefaultVCpus: cpus },
    MemoryInfo: { SizeInMiB: gib * 1024 },
    ProcessorInfo: { SupportedArchitectures: [arch] },
    GpuInfo: gpu ? { Gpus: [{ Manufacturer: gpu, Name: gpuModel, Count: gpuCount, MemoryInfo: { SizeInMiB: 49152 } }] } : undefined,
    IdeaAvailability: { level: Object.values(zones).includes('available') ? 'available' : 'unavailable', zones, desktop_zone: 'us-east-2a' },
});

const G6E = size('g6e.2xlarge', 8, 64, { 'us-east-2a': 'unavailable', 'us-east-2c': 'unavailable' });
const G6E_4XL = size('g6e.4xlarge', 16, 128, { 'us-east-2a': 'available', 'us-east-2c': 'available' });
const G6E_ONLY_C = size('g6e.4xlarge', 16, 128, { 'us-east-2a': 'unavailable', 'us-east-2c': 'available' });
const G7E_DIFF_GPU = size('g7e.2xlarge', 8, 64, { 'us-east-2a': 'available', 'us-east-2c': 'available' }, 'NVIDIA', 'x86_64', 'RTX PRO 6000');
const G4DN_T4 = size('g4dn.4xlarge', 16, 64, { 'us-east-2a': 'available', 'us-east-2c': 'available' }, 'NVIDIA', 'x86_64', 'T4');
const G6_SMALLER = size('g6e.xlarge', 4, 32, { 'us-east-2a': 'available' });
const ARM = size('g5g.2xlarge', 8, 64, { 'us-east-2a': 'available' }, 'NVIDIA', 'arm64', 'L40S');
const AMD = size('g4ad.2xlarge', 8, 64, { 'us-east-2a': 'available' }, 'AMD', 'x86_64', 'V520');

describe('like-for-like', () => {
    it('picks an available size with at least the CPUs and memory, same architecture and same GPU model', () => {
        expect(likeForLike(G6E, [G6E, G6_SMALLER, ARM, AMD, G7E_DIFF_GPU, G4DN_T4, G6E_4XL], 'us-east-2a')?.InstanceType).toBe('g6e.4xlarge');
        expect(likeForLike(G6E, [G6E, G7E_DIFF_GPU, G4DN_T4], 'us-east-2a')).toBeUndefined();
    });
    it("judges the desktop's own zone, not the cluster's best", () => {
        expect(levelOf(G6E_ONLY_C)).toBe('available');
        expect(likeForLike(G6E, [G6E, G6E_ONLY_C], 'us-east-2a')).toBeUndefined();
    });
});

function renderNotice(listing: any[], session: any = {}) {
    initTestAppContext();
    vi.spyOn(AppContext.get().client().virtualDesktopUtils(), 'listAllowedInstanceTypesForSession').mockResolvedValue({ listing } as any);
    const client = { updateSession: vi.fn().mockResolvedValue({ session: { idea_session_id: 's-1' } }) };
    const onStart = vi.fn().mockResolvedValue(true);
    render(<ScarceSizeNotice client={client as any} onStart={onStart} session={{
        idea_session_id: 's-1', state: 'STOPPED', hibernation_enabled: false,
        server: { instance_id: 'i-1', instance_type: 'g6e.2xlarge' }, ...session,
    } as any}/>);
    return { client, onStart };
}

describe('ScarceSizeNotice', () => {
    it('offers the like-for-like size, compares them, then changes the size and starts', async () => {
        const { client, onStart } = renderNotice([G6E, G6E_4XL]);
        await userEvent.click(await screen.findByText('Start on g6e.4xlarge instead'));
        expect(screen.getByText('Same disk, files, IP address and zone. You can switch back whenever it is stopped.')).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Start on g6e.4xlarge' }));
        expect(client.updateSession).toHaveBeenCalledWith({ session: { idea_session_id: 's-1', server: { instance_id: 'i-1', instance_type: 'g6e.4xlarge' } } });
        await waitFor(() => expect(onStart).toHaveBeenCalled());
    });

    it('says starting may fail and changes nothing when no similar size has capacity in its zone', async () => {
        renderNotice([G6E, G6E_ONLY_C, G4DN_T4]);
        expect(await screen.findByText(/nothing changes: the desktop stays stopped/)).toBeInTheDocument();
        expect(screen.queryByText(/instead/)).not.toBeInTheDocument();
    });

    it('stays quiet for a running desktop and offers switch back when stopped after a change', async () => {
        renderNotice([G6E, G6E_4XL], { state: 'READY' });
        await new Promise(r => setTimeout(r, 0));
        expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();
        const { client } = renderNotice([G6E_4XL], { server: { instance_id: 'i-1', instance_type: 'g6e.4xlarge' }, previous_instance_type: 'g6e.2xlarge' });
        await userEvent.click(await screen.findByText('Switch back'));
        expect(client.updateSession).toHaveBeenCalledWith({ session: { idea_session_id: 's-1', server: { instance_id: 'i-1', instance_type: 'g6e.2xlarge' } } });
    });
});

const cpu = (name: string, cpus: number, gib: number, current = true, zones: Record<string, string> = {}) => ({
    InstanceType: name, CurrentGeneration: current,
    VCpuInfo: { DefaultVCpus: cpus }, MemoryInfo: { SizeInMiB: gib * 1024 },
    ProcessorInfo: { SupportedArchitectures: ['x86_64'] },
    IdeaAvailability: { level: 'available', zones, desktop_zone: 'us-east-2a' },
});
const M5 = cpu('m5.2xlarge', 8, 32, false);
const M7I = cpu('m7i.2xlarge', 8, 32);
const M8I = cpu('m8i.2xlarge', 8, 32, true, { 'us-east-2a': 'unavailable' });
const C7I = cpu('c7i.4xlarge', 16, 32);

describe('newer size', () => {
    it('is the newest current size of the same kind that fits and is not unavailable in the zone', () => {
        expect(needsNewerSize(M5, [M5, M7I, M8I, C7I])).toBe('previous');
        expect(needsNewerSize(M7I, [M5, M7I])).toBeUndefined();
        expect(needsNewerSize(M7I, [C7I])).toBe('withdrawn');
        expect(newerLikeForLike(M5, [M5, M7I, M8I, C7I], 'us-east-2a')?.InstanceType).toBe('m7i.2xlarge');
        expect(newerLikeForLike(M5, [M5, M7I, M8I, C7I])?.InstanceType).toBe('m8i.2xlarge');
    });

    it('a stopped previous-generation desktop is offered the current size, moved without starting', async () => {
        initTestAppContext();
        vi.spyOn(AppContext.get().client().virtualDesktopUtils(), 'listAllowedInstanceTypesForSession')
            .mockResolvedValue({ listing: [M5, M7I], current: M5 } as any);
        const client = { updateSession: vi.fn().mockResolvedValue({ session: { idea_session_id: 's-1' } }) };
        const onStart = vi.fn();
        render(<ScarceSizeNotice client={client as any} onStart={onStart} session={{
            idea_session_id: 's-1', state: 'STOPPED', hibernation_enabled: false,
            server: { instance_id: 'i-1', instance_type: 'm5.2xlarge' },
        } as any}/>);
        expect(await screen.findByText('m5.2xlarge is a previous-generation type')).toBeInTheDocument();
        await userEvent.click(screen.getByText('Move to m7i.2xlarge'));
        expect(screen.queryByText('GPU')).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Move to m7i.2xlarge' }));
        expect(client.updateSession).toHaveBeenCalledWith({ session: { idea_session_id: 's-1', server: { instance_id: 'i-1', instance_type: 'm7i.2xlarge' } } });
        expect(onStart).not.toHaveBeenCalled();
    });
});

describe('scheduler readings', () => {
    it('a size reads its own reading, else its family (the HPC families read launches by family)', async () => {
        const { levelFromReadings } = await import('../../components/availability/availability');
        const readings = { 'c7i.2xlarge': { level: 'limited' }, hpc7a: { level: 'unavailable' } };
        expect(levelFromReadings(readings, 'c7i.2xlarge')).toBe('limited');
        expect(levelFromReadings(readings, 'hpc7a.96xlarge')).toBe('unavailable');
        expect(levelFromReadings(readings, 'm7i.2xlarge')).toBeUndefined();
        expect(levelFromReadings(undefined, 'c7i.2xlarge')).toBeUndefined();
    });
});

describe('launch sizes', () => {
    it('shows CPU or GPU sizes by the checkbox and hides nothing for availability', async () => {
        const { launchSizes } = await import('../../components/availability/availability');
        const gpu = (name: string, level?: string) => ({ InstanceType: name, GpuInfo: { Gpus: [{ Manufacturer: 'NVIDIA' }] }, IdeaAvailability: level ? { level } : undefined });
        const cpu = (name: string, level?: string) => ({ InstanceType: name, IdeaAvailability: level ? { level } : undefined });
        const listing = [cpu('c7i.2xlarge', 'available'), cpu('m7i.2xlarge', 'unavailable'), gpu('g6e.2xlarge', 'unavailable'), gpu('g7.4xlarge', 'available')];
        const names = (l: any[]) => l.map(t => t.InstanceType);
        expect(names(launchSizes(listing, false))).toEqual(['c7i.2xlarge', 'm7i.2xlarge']);
        expect(names(launchSizes(listing, true))).toEqual(['g6e.2xlarge', 'g7.4xlarge']);
        // software that only runs on a GPU shows GPU sizes without the box
        expect(names(launchSizes([gpu('g7.4xlarge', 'available')], false))).toEqual(['g7.4xlarge']);
    });
});

describe('InstanceTypeLevels confirmed vs likely', () => {
    it('prints Likely available unless confirmed is true', async () => {
        const { InstanceTypeLevels } = await import('../../components/availability/availability');
        render(<InstanceTypeLevels types={['g6.2xlarge', 'g6e.2xlarge']} readings={{
            'g6.2xlarge': { level: 'available', confirmed: false },
            'g6e.2xlarge': { level: 'available', confirmed: true },
        }}/>);
        expect(screen.getByText('Likely available')).toBeInTheDocument();
        expect(screen.getByText('Available')).toBeInTheDocument();
    });
});
