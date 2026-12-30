import React from 'react';
import {act, cleanup, render, screen, waitFor, within} from '@testing-library/react';
import {vi} from 'vitest';
import userEvent from '@testing-library/user-event';
import VirtualDesktopCreateSessionForm from './virtual-desktop-create-session-form';
import {initTestAppContext} from '../../../test-support';
import {AppContext} from '../../../common';
import {compareNeedPrices, cpuSizeLabel, softwareChoicesForNeed, stripTrailingArch} from '../desktop-sizes';

const size = (name: string, cpus: number, gib: number, opts: {arch?: string, gpu?: string, gpuMem?: number, level?: string, confirmed?: boolean, burstable?: boolean} = {}) => ({
    InstanceType: name,
    VCpuInfo: {DefaultVCpus: cpus},
    MemoryInfo: {SizeInMiB: gib * 1024},
    ProcessorInfo: {SupportedArchitectures: [opts.arch ?? 'x86_64']},
    BurstablePerformanceSupported: opts.burstable ?? false,
    GpuInfo: opts.gpu ? {Gpus: [{Manufacturer: 'NVIDIA', Name: opts.gpu, Count: 1, MemoryInfo: {SizeInMiB: opts.gpuMem ?? 24576}}]} : undefined,
    IdeaAvailability: opts.level ? {level: opts.level, ...(opts.confirmed !== undefined ? {confirmed: opts.confirmed} : {})} : undefined,
});

const STACKS = [
    {stack_id: 's-arm', base_os: 'ubuntu2404', enabled: true, description: 'Data science on ARM', name: 'Ubuntu 24.04 - arm64', architecture: 'arm64', gpu: 'NO_GPU', min_storage: {value: 30, unit: 'gb'}},
    {stack_id: 's-lin', base_os: 'rocky9', enabled: true, description: 'General engineering', name: 'Rocky 9', architecture: 'x86_64', gpu: 'NO_GPU', min_storage: {value: 40, unit: 'gb'}},
    {stack_id: 's-win', base_os: 'windows2022', enabled: true, description: 'Office and CAD', name: 'Windows 2022', architecture: 'x86_64', gpu: 'NO_GPU', min_storage: {value: 100, unit: 'gb'}},
    {stack_id: 's-gpu', base_os: 'rocky9', enabled: true, description: 'GPU visualization', name: 'Rocky 9 NVIDIA', architecture: 'x86_64', gpu: 'NVIDIA', min_storage: {value: 60, unit: 'gb'}},
];

const REAL_CLUSTER_OSES = ['amazonlinux2023', 'rhel8', 'rhel9', 'rhel10', 'rocky8', 'rocky9', 'rocky10', 'ubuntu2204', 'ubuntu2404', 'ubuntu2604', 'windows2019', 'windows2022', 'windows2025'];
const REAL_CLUSTER_STACKS = [
    ...([
        ['al2023', 'amazonlinux2023', 'Amazon Linux 2023'],
        ['rhel8', 'rhel8', 'RHEL 8'], ['rhel9', 'rhel9', 'RHEL 9'], ['rhel10', 'rhel10', 'RHEL 10'],
        ['rocky8', 'rocky8', 'Rocky Linux 8'], ['rocky9', 'rocky9', 'Rocky Linux 9'], ['rocky10', 'rocky10', 'Rocky Linux 10'],
        ['u22', 'ubuntu2204', 'Ubuntu 22.04'], ['u24', 'ubuntu2404', 'Ubuntu 24.04'], ['u26', 'ubuntu2604', 'Ubuntu 26.04'],
    ] as const).flatMap(([id, os, label]) => [
        {stack_id: `ss-${id}-arm64`, base_os: os, enabled: true, name: `${label} - arm64`, description: `${label} - arm64`, architecture: 'arm64', gpu: 'NO_GPU', min_storage: {value: 30, unit: 'gb'}},
        {stack_id: `ss-${id}-x86`, base_os: os, enabled: true, name: `${label} - x86_64`, description: `${label} - x86_64`, architecture: 'x86_64', gpu: 'NO_GPU', min_storage: {value: 40, unit: 'gb'}},
    ]),
    {stack_id: 'ss-win2019', base_os: 'windows2019', enabled: true, name: 'Windows 2019', description: 'Windows 2019', architecture: 'x86_64', gpu: 'NO_GPU', min_storage: {value: 100, unit: 'gb'}},
    {stack_id: 'ss-win2022', base_os: 'windows2022', enabled: true, name: 'Windows 2022', description: 'Windows 2022', architecture: 'x86_64', gpu: 'NO_GPU', min_storage: {value: 100, unit: 'gb'}},
    {stack_id: 'ss-win2025', base_os: 'windows2025', enabled: true, name: 'Windows 2025', description: 'Windows 2025', architecture: 'x86_64', gpu: 'NO_GPU', min_storage: {value: 100, unit: 'gb'}},
];

function renderForm(projects: any[], props: any = {}, sizes: any[] = [], rates: {[type: string]: number} = {}, stacks = STACKS) {
    const context = initTestAppContext();
    const clients = context.client();
    vi.spyOn(clients.auth(), 'listUsersInGroup').mockResolvedValue({listing: [{username: 'alex', email: 'alex@example.com'}]} as any);
    vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: ['rocky9', 'windows2022', 'rocky10', 'ubuntu2404']} as any);
    const listSoftwareStacks = vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockResolvedValue({listing: stacks} as any);
    const listAllowed = vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockImplementation(({software_stack}: any) =>
        Promise.resolve({
            listing: sizes.filter(t => {
                const gpuMatch = !!t.GpuInfo === (software_stack.gpu !== 'NO_GPU');
                const archMatch = !software_stack.architecture || t.ProcessorInfo.SupportedArchitectures.includes(software_stack.architecture);
                return gpuMatch && archMatch;
            })
        } as any));
    const getProject = vi.spyOn(clients.projects(), 'getProject').mockRejectedValue({errorCode: 'UNAUTHORIZED_ACCESS'});
    const getUserProjects = vi.spyOn(clients.projects(), 'getUserProjects').mockResolvedValue({projects} as any);
    const getRates = vi.spyOn(clients.myCosts(), 'getInstanceTypeRates').mockResolvedValue({currency: 'USD', rates});
    const getLaunchProgress = vi.spyOn(clients.virtualDesktopUtils(), 'getLaunchProgress').mockResolvedValue({zones: []});
    const form = React.createRef<VirtualDesktopCreateSessionForm>();
    render(<VirtualDesktopCreateSessionForm ref={form} projects={projects} maxRootVolumeMemory={500}
                                            onSubmit={() => Promise.resolve(true)} onDismiss={() => {}} {...props}/>);
    return {form, listSoftwareStacks, listAllowed, getProject, getUserProjects, getRates, getLaunchProgress, clients};
}

const ONE = [{project_id: 'p1', title: 'One', description: 'First project'}];
const TWO = [{project_id: 'p1', title: 'One', description: 'First project'}, {project_id: 'p2', title: 'Two', description: 'Second project'}];

async function open(projects: any[], props: any = {}, sizes: any[] = [], rates: {[type: string]: number} = {}, stacks = STACKS) {
    const rendered = renderForm(projects, props, sizes, rates, stacks);
    await act(async () => rendered.form.current!.showModal());
    return rendered;
}

async function pickNeed(name: 'Can run on ARM' | 'Needs x64' | 'Needs a GPU') {
    await userEvent.click(await screen.findByRole('button', {name: new RegExp(name)}));
}

async function pickStack(name: string | RegExp) {
    const matcher = typeof name === 'string' ? new RegExp(name) : name;
    await userEvent.click(await screen.findByRole('button', {name: matcher}));
}

async function pickSize(pattern: RegExp) {
    await userEvent.click(await screen.findByRole('radio', {name: pattern}));
}

async function choose(label: string, option: string) {
    await userEvent.click(screen.getByRole('button', {name: label}));
    await userEvent.click(await screen.findByRole('option', {name: new RegExp(option)}));
}

const radios = (group: string) => within(screen.getByRole('radiogroup', {name: group})).getAllByRole('radio') as HTMLInputElement[];
const sizeNames = () => radios('Desktop size').map(r => r.value);
const chosen = () => radios('Desktop size').find(radio => radio.checked)?.value;

async function rename(name: string) {
    const field = screen.getByRole('textbox', {name: 'Desktop name'});
    await userEvent.clear(field);
    await userEvent.type(field, name);
}

async function openStep(label: RegExp) {
    const heading = screen.getAllByRole('heading', {level: 3}).find(h => label.test(h.textContent ?? ''));
    if (!heading) throw new Error(`No outline heading matching ${label}`);
    await userEvent.click(within(heading).getByRole('button'));
}

async function openAllTypes(): Promise<string[]> {
    await userEvent.click(await screen.findByRole('button', {name: /^All \d+ types$/}));
    return radios('Instance type').map(r => r.value);
}

describe('launch panel questionnaire', () => {
    afterEach(() => vi.restoreAllMocks());

    it('docks as a labelled panel, not a modal', async () => {
        await open(TWO);
        expect(screen.getByRole('complementary', {name: 'New desktop'})).toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('does not ask for a project the person may not belong to', async () => {
        const {getProject} = await open(TWO);
        expect(getProject).not.toHaveBeenCalled();
    });

    it('renders the complete vertical outline from the start with later steps closed until earlier ones are answered', async () => {
        await open(TWO);
        expect(screen.getAllByRole('heading', {level: 3}).map(h => h.textContent)).toEqual([
            'Which project pays for it?', 'Work', 'Software', 'Machine', 'Name and storage'
        ]);
        expect(screen.getByRole('button', {name: /One/})).toBeInTheDocument();
        expect(screen.queryByRole('region', {name: 'What does your work need?'})).not.toBeInTheDocument();
        expect(screen.queryByRole('region', {name: 'Software'})).not.toBeInTheDocument();
        expect(screen.queryByRole('textbox', {name: 'Desktop name'})).not.toBeInTheDocument();
        expect(screen.getByText('Choose a project')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
    });

    it('auto-selects the only project as a non-button row saying Only option and opens straight to What does your work need?', async () => {
        const {listSoftwareStacks} = await open(ONE);
        await waitFor(() => expect(listSoftwareStacks).toHaveBeenCalledWith(expect.objectContaining({project_id: 'p1'})));
        const projectHeading = screen.getAllByRole('heading', {level: 3})[0];
        expect(projectHeading).toHaveTextContent('Project');
        expect(projectHeading).toHaveTextContent('One');
        expect(projectHeading).toHaveTextContent('Only option');
        expect(within(projectHeading).queryByRole('button')).not.toBeInTheDocument();
        expect(await screen.findByRole('region', {name: 'What does your work need?'})).toBeInTheDocument();
        expect(screen.getByText('Choose what your work needs')).toBeInTheDocument();
    });

    it('auto-settles Work when only one architecture exists as a non-button row saying Only option for this project', async () => {
        const SIZES = [size('m7i.2xlarge', 8, 32)];
        const x64Only = [STACKS[1], STACKS[2]]; // Rocky 9 + Windows 2022 (only x64)
        await open(ONE, {}, SIZES, {'m7i.2xlarge': 0.42}, x64Only);
        expect(await screen.findByRole('region', {name: 'Software'})).toBeInTheDocument();
        const workHeading = screen.getAllByRole('heading', {level: 3})[1];
        expect(workHeading).toHaveTextContent('Needs x64');
        expect(workHeading).toHaveTextContent('Only option for this project');
        expect(within(workHeading).queryByRole('button')).not.toBeInTheDocument();
    });

    it('auto-settles sole need and sole software stack as non-button rows, landing on Machine with no preselected size', async () => {
        const SIZES = [size('m7i.2xlarge', 8, 32)];
        await open(ONE, {}, SIZES, {'m7i.2xlarge': 0.42}, [STACKS[1]]);
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.2xlarge']));
        const headings = screen.getAllByRole('heading', {level: 3});
        expect(within(headings[0]).queryByRole('button')).not.toBeInTheDocument();
        expect(within(headings[1]).queryByRole('button')).not.toBeInTheDocument();
        expect(within(headings[2]).queryByRole('button')).not.toBeInTheDocument();
        expect(headings[1]).toHaveTextContent('Only option for this project');
        expect(headings[2]).toHaveTextContent('Only option');
        expect(chosen()).toBeUndefined();
        expect(screen.getByText('Choose a size')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
        await pickSize(/m7i\.2xlarge/);
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        expect(screen.getByText('$3.36')).toBeInTheDocument();
    });

    it('reopens finished rows via their heading buttons without invalidating answers, and closes again with nothing changed', async () => {
        await open(TWO, {}, [size('m7i.2xlarge', 8, 32)], {'m7i.2xlarge': 0.42});
        await userEvent.click(screen.getByRole('button', {name: /One/}));
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m7i\.2xlarge/);
        await waitFor(() => expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled());
        expect(screen.queryByRole('button', {name: /Change/i})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: /Keep current/i})).not.toBeInTheDocument();
        // reopen Work: Launch desktop and receipt stay available
        await openStep(/^Work/);
        const workBtn = within(screen.getAllByRole('heading', {level: 3})[1]).getByRole('button');
        expect(workBtn).toHaveAttribute('aria-expanded', 'true');
        expect(workBtn).toHaveAttribute('aria-controls', 'vd-outline-panel-needs');
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        expect(screen.getByText('$3.36')).toBeInTheDocument();
        // pressing Work heading again closes it with nothing changed
        await userEvent.click(workBtn);
        expect(workBtn).toHaveAttribute('aria-expanded', 'false');
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        // reopen Software and close again
        await openStep(/^Software/);
        const swBtn = within(screen.getAllByRole('heading', {level: 3})[2]).getByRole('button');
        expect(swBtn).toHaveAttribute('aria-expanded', 'true');
        await userEvent.click(swBtn);
        expect(swBtn).toHaveAttribute('aria-expanded', 'false');
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        // reopen Project and switch -> clears later answers
        await openStep(/^Project/);
        await userEvent.click(screen.getByRole('button', {name: /Two/}));
        expect(screen.getAllByRole('heading', {level: 3})[0]).toHaveTextContent('Two');
        expect(screen.getByText('Choose what your work needs')).toBeInTheDocument();
    });

    it('tells someone with no project what to do', async () => {
        await open([]);
        expect(screen.getByText("You aren't in a project yet. Ask your administrator to add you.")).toBeInTheDocument();
    });

    it('says when the projects themselves could not be loaded', async () => {
        await open([], {projectsLoadFailed: true});
        expect(screen.getByRole('alert')).toHaveTextContent('Your projects could not be loaded. Close this form and try again.');
    });

    it('does not call a failed request an empty list', async () => {
        const {clients, form} = renderForm(ONE);
        vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockRejectedValue({errorCode: 'GENERAL_ERROR'});
        await act(async () => form.current!.showModal());
        expect(await screen.findByText('The software stacks could not be loaded. Close this form and try again.')).toBeInTheDocument();
    });

    it('keeps rare network/session controls hidden until expanded and shows locked session type as plain text', async () => {
        await open(ONE, {}, [size('m7i.xlarge', 4, 16), size('m7g.xlarge', 4, 16, {arch: 'arm64'})]);
        await pickNeed('Needs x64');
        await pickStack(/Windows 2022/);
        await pickSize(/m7i\.xlarge/);
        await waitFor(() => expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled());
        expect(screen.queryByRole('textbox', {name: 'Network subnet'})).not.toBeInTheDocument();
        expect(screen.getByText(/At least 100 GiB/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Network and session'}));
        expect(screen.getByRole('textbox', {name: 'Network subnet'})).toBeInTheDocument();
        expect(screen.getByText(/required for Windows/)).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Session type'})).not.toBeInTheDocument();
        expect(screen.queryByRole('switch', {name: /Use any EC2 instance type/})).not.toBeInTheDocument();
    });
});

describe('What does your work need? step', () => {
    afterEach(() => vi.restoreAllMocks());

    it('shows three answers in ARM-first order with nothing preselected, live computed same-size comparison, and honest GPU from-price', async () => {
        const sizes = [
            size('t3.large', 2, 8, {burstable: true}),
            size('m8g.large', 2, 8, {arch: 'arm64'}),
            size('m8g.xlarge', 4, 16, {arch: 'arm64'}),
            size('m8i.large', 2, 8),
            size('m8i.xlarge', 4, 16),
            size('g4dn.xlarge', 4, 16, {gpu: 'T4', gpuMem: 16384}),
            size('g6.xlarge', 4, 16, {gpu: 'L4', gpuMem: 23034}),
        ];
        const rates = {'t3.large': 0.08, 'm8g.large': 0.09, 'm8g.xlarge': 0.16, 'm8i.large': 0.11, 'm8i.xlarge': 0.24, 'g4dn.xlarge': 0.53, 'g6.xlarge': 0.80};
        await open(ONE, {}, sizes, rates, STACKS);
        const step = await screen.findByRole('region', {name: 'What does your work need?'});
        const buttons = within(step).getAllByRole('button');
        expect(buttons.map(b => b.textContent)).toEqual([
            expect.stringMatching(/^Can run on ARM/),
            expect.stringMatching(/^Needs x64/),
            expect.stringMatching(/^Needs a GPU/),
        ]);
        // nothing preselected
        for (const btn of buttons) expect(btn).not.toHaveAttribute('aria-current');
        // AWS Graviton kept once in ARM help
        expect(within(buttons[0]).getByText(/AWS Graviton/)).toBeInTheDocument();
        // live computed 50% more (0.24 vs 0.16 at 4 vCPU · 16 GiB)
        await waitFor(() => expect(within(step).getByText('Linux prices for 4 vCPU · 16 GiB. Windows costs more.')).toBeInTheDocument());
        expect(within(buttons[0]).getByText('$0.16/h')).toBeInTheDocument();
        expect(within(buttons[0]).getByText('Lowest price')).toBeInTheDocument();
        expect(within(buttons[1]).getByText('$0.24/h')).toBeInTheDocument();
        expect(within(buttons[1]).getByText('50% more than ARM (+$0.08/h)')).toBeInTheDocument();
        // GPU shows cheapest offered price as "from $0.53/h" and names no card or memory here
        expect(buttons[2]).toHaveTextContent('from $0.53/h');
        expect(within(buttons[2]).getByText('Choose the card in the Machine step')).toBeInTheDocument();
        expect(buttons[2]).not.toHaveTextContent(/T4|L4|16 GB|22 GB/);
        expect(within(step).queryByText(/Not sure\? Pick x64/i)).not.toBeInTheDocument();
        expect(within(step).queryByText(/will not run on ARM/i)).not.toBeInTheDocument();
        // Finished row keeps the same words
        await userEvent.click(buttons[2]);
        expect(screen.getAllByRole('heading', {level: 3})[1]).toHaveTextContent('Needs a GPU');
    });

    it('hides unavailable answers (two-answer project) and omits ARM warning when ARM is absent', async () => {
        const sizes = [size('m8i.xlarge', 4, 16), size('g4dn.xlarge', 4, 16, {gpu: 'T4', gpuMem: 16384})];
        const rates = {'m8i.xlarge': 0.21, 'g4dn.xlarge': 0.53};
        await open(ONE, {}, sizes, rates, [STACKS[1], STACKS[3]]);
        const step = await screen.findByRole('region', {name: 'What does your work need?'});
        const buttons = within(step).getAllByRole('button');
        expect(buttons).toHaveLength(2);
        expect(within(step).queryByRole('button', {name: /Can run on ARM/})).not.toBeInTheDocument();
        expect(within(step).queryByText(/will not run on ARM/)).not.toBeInTheDocument();
        await waitFor(() => expect(within(step).getByText('Prices compare 4 vCPU · 16 GiB.')).toBeInTheDocument());
        expect(within(step).queryByText(/more than ARM/)).not.toBeInTheDocument();
    });

    it('leaves price comparison out completely when no live prices exist', async () => {
        const sizes = [size('m8g.xlarge', 4, 16, {arch: 'arm64'}), size('m8i.xlarge', 4, 16), size('g4dn.xlarge', 4, 16, {gpu: 'T4'})];
        await open(ONE, {}, sizes, {}, STACKS);
        const step = await screen.findByRole('region', {name: 'What does your work need?'});
        // let prefetch settle
        await act(async () => { await Promise.resolve(); });
        expect(within(step).queryByText(/\/h/)).not.toBeInTheDocument();
        expect(within(step).queryByText(/%/)).not.toBeInTheDocument();
        expect(within(step).queryByText(/Prices compare/)).not.toBeInTheDocument();
        expect(within(step).queryByText(/Lowest price/)).not.toBeInTheDocument();
    });

    it('does not call a size with many cores and little memory a large-model size', () => {
        expect(cpuSizeLabel(size('c8g.8xlarge', 32, 64))).toBe('Many cores: parallel jobs');
        expect(cpuSizeLabel(size('m8g.8xlarge', 32, 128))).toBe('Large models');
    });

    it('compares smallest offered size with equal vCPU and at least equal memory', () => {
        const cmp = compareNeedPrices({
            arm: {offered: [size('m8g.xlarge', 4, 16, {arch: 'arm64'})], rateOf: () => 0.20},
            x64: {offered: [size('r8i.xlarge', 4, 32)], rateOf: () => 0.30},
        });
        expect(cmp.sharedSize).toEqual({vcpus: 4, gib: 16});
        expect(cmp.prices.arm).toMatchObject({vcpus: 4, gib: 16, rate: 0.20});
        expect(cmp.prices.x64).toMatchObject({vcpus: 4, gib: 32, rate: 0.30});
        expect(cmp.x64DiffPct).toBe(50);
    });

    it('lists ARM GPU stacks under Needs a GPU and marks them ARM', async () => {
        const armGpuStacks = [
            STACKS[0],
            STACKS[1],
            {stack_id: 's-gpu-arm', base_os: 'ubuntu2404', enabled: true, name: 'Ubuntu 24.04 ML - arm64', description: 'GPU ML on ARM', architecture: 'arm64', gpu: 'NVIDIA', min_storage: {value: 60, unit: 'gb'}},
            STACKS[3],
        ];
        await open(ONE, {}, [], {}, armGpuStacks);
        await pickNeed('Needs a GPU');
        const step = await screen.findByRole('region', {name: 'Software'});
        const armGpuBtn = within(step).getByRole('button', {name: /Ubuntu 24\.04 ML/});
        expect(armGpuBtn).toHaveTextContent('ARM · NVIDIA GPU');
        expect(within(step).getByRole('button', {name: /Rocky 9 NVIDIA/})).not.toHaveTextContent('ARM');
    });
});

describe('software filtering, oddly named stacks, and changing work need', () => {
    afterEach(() => vi.restoreAllMocks());

    it('filters 23 real-cluster stacks by need, strips processor words, shows chips/search only when earned, and drops Processor control', async () => {
        const armSizes = [size('m8g.xlarge', 4, 16, {arch: 'arm64'}), size('m8g.2xlarge', 8, 32, {arch: 'arm64'}), size('m8g.4xlarge', 16, 64, {arch: 'arm64'}), size('c8g.8xlarge', 32, 64, {arch: 'arm64'})];
        const x86Sizes = [size('m8i.xlarge', 4, 16), size('m8i.2xlarge', 8, 32), size('m8i.4xlarge', 16, 64), size('m8i.8xlarge', 32, 128)];
        const rates = {'m8g.xlarge': 0.18, 'm8g.2xlarge': 0.36, 'm8g.4xlarge': 0.72, 'c8g.8xlarge': 1.28, 'm8i.xlarge': 0.21, 'm8i.2xlarge': 0.42, 'm8i.4xlarge': 0.85, 'm8i.8xlarge': 1.69};
        const {clients, form} = renderForm(ONE, {}, [...armSizes, ...x86Sizes], rates, REAL_CLUSTER_STACKS as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: REAL_CLUSTER_OSES} as any);
        await act(async () => form.current!.showModal());
        // 2 answers: ARM + x64 (no GPU)
        const needsStep = await screen.findByRole('region', {name: 'What does your work need?'});
        expect(within(needsStep).getAllByRole('button')).toHaveLength(2);
        await pickNeed('Can run on ARM');
        // 10 ARM Linux stacks: no Linux/Windows chips (all Linux), search shown (> 8), no "Needs a GPU" chip
        const swStep = await screen.findByRole('region', {name: 'Software'});
        expect(within(swStep).queryByRole('group', {name: 'Filter software'})).not.toBeInTheDocument();
        expect(within(swStep).queryByRole('button', {name: 'Needs a GPU'})).not.toBeInTheDocument();
        expect(within(swStep).getByRole('searchbox', {name: 'Find software'})).toBeInTheDocument();
        const rows = within(swStep).getAllByRole('listitem').map(li => li.textContent?.trim());
        expect(rows).toEqual([
            'Amazon Linux 2023', 'RHEL 8', 'RHEL 9', 'RHEL 10',
            'Rocky Linux 8', 'Rocky Linux 9', 'Rocky Linux 10',
            'Ubuntu 22.04', 'Ubuntu 24.04', 'Ubuntu 26.04',
        ]);
        // Pick Ubuntu 24.04 -> Machine has NO Processor switcher and NO Graviton subtitle on any size row
        await pickStack(/^Ubuntu 24\.04$/);
        await waitFor(() => expect(sizeNames()).toEqual(['m8g.xlarge', 'm8g.2xlarge', 'm8g.4xlarge', 'c8g.8xlarge']));
        expect(screen.queryByRole('group', {name: 'Processor'})).not.toBeInTheDocument();
        expect(screen.queryByText(/Graviton/)).not.toBeInTheDocument();
    });

    it('handles oddly named admin stacks without emptying names or hiding collisions', () => {
        expect(stripTrailingArch('arm64')).toBe('arm64');
        expect(stripTrailingArch('Ubuntu 24.04 Graviton')).toBe('Ubuntu 24.04');
        expect(stripTrailingArch('Custom CFD build - team A')).toBe('Custom CFD build - team A');
        const choices = softwareChoicesForNeed([
            {stack_id: 's1', base_os: 'rocky9', gpu: 'NO_GPU', architecture: 'x86_64', name: 'Rocky Linux 9 - x86_64'},
            {stack_id: 's2', base_os: 'rocky9', gpu: 'NO_GPU', architecture: 'x86_64', name: 'Rocky Linux 9 (x86_64)'},
            {stack_id: 's3', base_os: 'rocky9', gpu: 'NO_GPU', architecture: 'x86_64', name: 'x86_64'},
            {stack_id: 's4', base_os: 'rocky9', gpu: 'NO_GPU', architecture: 'x86_64', name: 'Custom CFD build - team A'},
        ], 'x64');
        expect(choices.map(c => c.title)).toEqual([
            'Custom CFD build - team A', 'Rocky Linux 9 - x86_64', 'Rocky Linux 9 (x86_64)', 'x86_64',
        ]);
    });

    it('changing work need keeps matching system, typed minimums, custom name, and edited storage', async () => {
        const onSubmit = vi.fn().mockResolvedValue(true);
        const x86Sizes = [size('m8i.2xlarge', 8, 32), size('m8i.4xlarge', 16, 64)];
        const armSizes = [size('m8g.2xlarge', 8, 32, {arch: 'arm64'}), size('m8g.4xlarge', 16, 64, {arch: 'arm64'})];
        const rates = {'m8i.2xlarge': 0.42, 'm8i.4xlarge': 0.85, 'm8g.2xlarge': 0.36, 'm8g.4xlarge': 0.72};
        const {clients, form} = renderForm(ONE, {onSubmit}, [...x86Sizes, ...armSizes], rates, REAL_CLUSTER_STACKS as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: REAL_CLUSTER_OSES} as any);
        await act(async () => form.current!.showModal());
        await pickNeed('Needs x64');
        // x64 has both Linux and Windows -> chips appear
        expect(screen.getByRole('button', {name: 'Windows'})).toBeInTheDocument();
        await pickStack(/^Ubuntu 24\.04$/);
        await waitFor(() => expect(sizeNames()).toEqual(['m8i.2xlarge', 'm8i.4xlarge']));
        // set typed minimums, custom name, and edited storage
        await userEvent.type(screen.getByRole('textbox', {name: 'Min vCPU'}), '8');
        await userEvent.type(screen.getByRole('textbox', {name: /^Min memory/}), '32');
        expect(chosen()).toBe('m8i.2xlarge');
        await openStep(/^Name and storage/);
        await rename('cfd-arm-box');
        const storage = screen.getByRole('textbox', {name: 'Storage (GiB)'});
        await userEvent.clear(storage);
        await userEvent.type(storage, '150');
        // Change work need to ARM -> keeps Ubuntu 24.04, typed minimums, custom name, and storage 150
        await openStep(/^Work/);
        await pickNeed('Can run on ARM');
        await waitFor(() => expect(chosen()).toBe('m8g.2xlarge'));
        expect(screen.getByRole('region', {name: 'Machine'})).toBeInTheDocument();
        expect(screen.getAllByRole('heading', {level: 3})[2]).toHaveTextContent('Ubuntu 24.04');
        expect(screen.getByRole('textbox', {name: 'Min vCPU'})).toHaveValue('8');
        expect(screen.getByRole('textbox', {name: /^Min memory/})).toHaveValue('32');
        const detailsHeading = screen.getAllByRole('heading', {level: 3})[4];
        expect(detailsHeading).toHaveTextContent('cfd-arm-box');
        expect(detailsHeading).toHaveTextContent('150 GiB');
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith('cfd-arm-box', '', 'p1', 'ubuntu2404', 'ss-u24-arm64', 'VIRTUAL', 'm8g.2xlarge', 150, false, '', false, expect.stringMatching(/^[0-9a-f-]{8,}$/i));
    });

    it('changing work need when system is unavailable in new need opens Software while still preserving minimums, name, and storage', async () => {
        const x86Sizes = [size('m8i.xlarge', 4, 16), size('m8i.2xlarge', 8, 32)];
        const armSizes = [size('m8g.xlarge', 4, 16, {arch: 'arm64'}), size('m8g.2xlarge', 8, 32, {arch: 'arm64'})];
        const {clients, form} = renderForm(ONE, {}, [...x86Sizes, ...armSizes], {}, REAL_CLUSTER_STACKS as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: REAL_CLUSTER_OSES} as any);
        await act(async () => form.current!.showModal());
        await pickNeed('Needs x64');
        await pickStack(/^Windows 2022$/);
        await waitFor(() => expect(sizeNames()).toEqual(['m8i.xlarge', 'm8i.2xlarge']));
        await userEvent.type(screen.getByRole('textbox', {name: 'Min vCPU'}), '8');
        await openStep(/^Name and storage/);
        await rename('kept-name');
        const storage = screen.getByRole('textbox', {name: 'Storage (GiB)'});
        await userEvent.clear(storage);
        await userEvent.type(storage, '180');
        // Windows doesn't exist on ARM -> visibly clears Software & Machine, opens Software, then picking Rocky Linux 9 keeps all edits
        await openStep(/^Work/);
        await pickNeed('Can run on ARM');
        expect(await screen.findByRole('region', {name: 'Software'})).toBeInTheDocument();
        expect(screen.getAllByRole('heading', {level: 3})[3]).toHaveTextContent(/^Machine$/);
        await pickStack(/^Rocky Linux 9$/);
        await waitFor(() => expect(chosen()).toBe('m8g.2xlarge'));
        expect(screen.getByRole('textbox', {name: 'Min vCPU'})).toHaveValue('8');
        await openStep(/^Name and storage/);
        expect(screen.getByRole('textbox', {name: 'Desktop name'})).toHaveValue('kept-name');
        expect(screen.getByRole('textbox', {name: 'Storage (GiB)'})).toHaveValue('180');
    });
});

describe('click count journeys', () => {
    afterEach(() => vi.restoreAllMocks());

    it('launches one project -> ARM -> Ubuntu -> Everyday in 4 clicks', async () => {
        const onSubmit = vi.fn().mockResolvedValue(true);
        const armSizes = [
            size('m8g.xlarge', 4, 16, {arch: 'arm64'}),
            size('m8g.2xlarge', 8, 32, {arch: 'arm64'}),
            size('m8g.4xlarge', 16, 64, {arch: 'arm64'}),
            size('c8g.8xlarge', 32, 64, {arch: 'arm64'}),
        ];
        const {clients, form} = renderForm(ONE, {onSubmit}, armSizes, {'m8g.xlarge': 0.18, 'm8g.2xlarge': 0.36, 'm8g.4xlarge': 0.72, 'c8g.8xlarge': 1.28}, REAL_CLUSTER_STACKS as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: REAL_CLUSTER_OSES} as any);
        await act(async () => form.current!.showModal());
        // Click 1: Can run on ARM
        await pickNeed('Can run on ARM');
        // Click 2: Ubuntu 24.04
        await pickStack(/^Ubuntu 24\.04$/);
        // Click 3: Everyday size
        await pickSize(/Everyday/);
        // Click 4: Launch desktop
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith(expect.any(String), '', 'p1', 'ubuntu2404', 'ss-u24-arm64', 'VIRTUAL', 'm8g.2xlarge', 30, false, '', false, expect.stringMatching(/^[0-9a-f-]{8,}$/i));
    });

    it('launches one project -> GPU in 4 clicks or fewer', async () => {
        const onSubmit = vi.fn().mockResolvedValue(true);
        const gpuStacks = [
            STACKS[0],
            STACKS[1],
            STACKS[3],
            {stack_id: 's-gpu-win', base_os: 'windows2022', enabled: true, name: 'Windows 2022 NVIDIA', description: 'Windows GPU', architecture: 'x86_64', gpu: 'NVIDIA', min_storage: {value: 150, unit: 'gb'}},
        ];
        const gpuSizes = [size('g4dn.xlarge', 4, 16, {gpu: 'T4', gpuMem: 16384}), size('g6.2xlarge', 8, 32, {gpu: 'L4', gpuMem: 23034})];
        await open(ONE, {onSubmit}, gpuSizes, {'g4dn.xlarge': 0.53, 'g6.2xlarge': 0.98}, gpuStacks);
        // Click 1: Needs a GPU
        await pickNeed('Needs a GPU');
        // Click 2: Rocky 9 NVIDIA
        await pickStack(/Rocky 9 NVIDIA/);
        // Click 3: NVIDIA L4 card
        await pickSize(/NVIDIA L4 · 22 GB/);
        // Click 4: Launch desktop
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith(expect.any(String), '', 'p1', 'rocky9', 's-gpu', 'VIRTUAL', 'g6.2xlarge', 60, false, '', false, expect.stringMatching(/^[0-9a-f-]{8,}$/i));
    });
});

describe('administrator view', () => {
    afterEach(() => vi.restoreAllMocks());

    it('asks for User first, never exposes all projects beforehand, and supports custom instance type', async () => {
        const {getUserProjects} = await open(TWO, {isAdminView: true}, [size('m7i.xlarge', 4, 16)]);
        expect(screen.getByRole('combobox', {name: 'User'})).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: /One/})).not.toBeInTheDocument();
        await userEvent.type(screen.getByRole('combobox', {name: 'User'}), 'alex{Enter}');
        await waitFor(() => expect(getUserProjects).toHaveBeenCalledWith({username: 'alex'}));
        await userEvent.click(await screen.findByRole('button', {name: /One/}));
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        // before picking a size, Name and storage is a waiting row showing only its title
        await waitFor(() => expect(screen.getAllByRole('heading', {level: 3})[5]).toHaveTextContent(/^Name and storage$/));
        await pickSize(/m7i\.xlarge/);
        expect(screen.getByRole('textbox', {name: 'Desktop name'})).toHaveValue('alex-rocky9-m7i.xlarge');
        await userEvent.click(screen.getByRole('button', {name: 'Network and session'}));
        await userEvent.click(screen.getByRole('switch', {name: /Use any EC2 instance type/}));
        expect(screen.getByRole('textbox', {name: 'EC2 instance type'})).toBeInTheDocument();
    });

    it('uses a separate draft for User, never commits on blur, discards draft on re-close, and submits the loaded person', async () => {
        const onSubmit = vi.fn().mockResolvedValue(true);
        const {getUserProjects} = await open(ONE, {isAdminView: true, onSubmit}, [size('m7i.xlarge', 4, 16)], {}, [STACKS[1]]);
        const input = screen.getByRole('combobox', {name: 'User'});
        await userEvent.type(input, 'al');
        await userEvent.tab();
        expect(getUserProjects).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole('option', {name: /alex/}));
        await waitFor(() => expect(getUserProjects).toHaveBeenCalledWith({username: 'alex'}));
        await pickSize(/m7i\.xlarge/);
        await waitFor(() => expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled());
        await openStep(/^User/);
        const reopenInput = screen.getByRole('combobox', {name: 'User'});
        await userEvent.clear(reopenInput);
        await userEvent.type(reopenInput, 'smi');
        // Pressing the open User heading again closes it without changing the loaded user
        await openStep(/Who is this desktop for/);
        expect(getUserProjects).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled());
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith(expect.any(String), 'alex', 'p1', 'rocky9', 's-lin', 'VIRTUAL', 'm7i.xlarge', 40, false, '', false, expect.stringMatching(/^[0-9a-f-]{8,}$/i));
    });

    it('offers Use any EC2 instance type in the Machine empty state when a stack has zero allowed sizes (admin only)', async () => {
        const onSubmit = vi.fn().mockResolvedValue(true);
        await open(ONE, {isAdminView: true, onSubmit}, [], {}, [STACKS[1]]);
        await userEvent.type(screen.getByRole('combobox', {name: 'User'}), 'alex{Enter}');
        const trigger = await screen.findByRole('button', {name: 'Use any EC2 instance type'});
        await userEvent.click(trigger);
        const typeInput = screen.getByRole('textbox', {name: 'EC2 instance type'});
        await userEvent.type(typeInput, 'm8i.4xlarge');
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith('alex-rocky9-m8i.4xlarge', 'alex', 'p1', 'rocky9', 's-lin', 'VIRTUAL', 'm8i.4xlarge', 40, false, '', true, expect.stringMatching(/^[0-9a-f-]{8,}$/i));

        // Regular users never see the custom EC2 trigger in the empty state
        cleanup();
        await open(ONE, {isAdminView: false}, [], {}, [STACKS[1]]);
        expect(await screen.findByText(/No sizes are allowed for this stack/)).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Use any EC2 instance type'})).not.toBeInTheDocument();
    });
});

describe('desktop name', () => {
    afterEach(() => vi.restoreAllMocks());
    const nameField = () => screen.getByRole('textbox', {name: 'Desktop name'});
    const SIZES = [size('m7i.xlarge', 4, 16), size('m7i.2xlarge', 8, 32)];
    const me = () => vi.spyOn(AppContext.get().auth(), 'getUsername').mockReturnValue('demo');

    it('shows without size until picked, then follows each pick and typed minimum', async () => {
        const {form} = renderForm(ONE, {}, SIZES);
        me();
        await act(async () => form.current!.showModal());
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await waitFor(() => expect(sizeNames()).toHaveLength(2));
        expect(screen.getAllByRole('heading', {level: 3})[4]).toHaveTextContent(/^Name and storage$/);
        expect(screen.getByText('Choose a size')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
        await pickSize(/m7i\.xlarge/);
        expect(nameField()).toHaveValue('demo-rocky9-m7i.xlarge');
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        await openStep(/^Machine/);
        await userEvent.type(screen.getByRole('textbox', {name: 'Min vCPU'}), '8');
        expect(screen.getAllByRole('heading', {level: 3})[4]).toHaveTextContent('demo-rocky9-m7i.2xlarge');
    });

    it('is never changed once the person has typed in it, even when they clear it', async () => {
        await open(ONE, {}, SIZES);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m7i\.2xlarge/);
        await rename('wing$');
        expect(screen.getAllByText('Use 1 to 64 letters, digits, spaces, dots, underscores or hyphens.')).toHaveLength(2);
        await rename('wing');
        await openStep(/^Machine/);
        await pickSize(/m7i\.xlarge/);
        expect(nameField()).toHaveValue('wing');
        await userEvent.clear(nameField());
        await openStep(/^Machine/);
        await pickSize(/m7i\.2xlarge/);
        expect(nameField()).toHaveValue('');
        expect(screen.getByText('Name the desktop')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
    });

    it('adds a number rather than repeat a name the person already uses', async () => {
        const {form} = renderForm(ONE, {takenNames: ['demo-rocky9-m7i.2xlarge', 'demo-rocky9-m7i.2xlarge-2']}, SIZES);
        me();
        await act(async () => form.current!.showModal());
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m7i\.2xlarge/);
        expect(nameField()).toHaveValue('demo-rocky9-m7i.2xlarge-3');
    });

    it('uses the chosen person for an administrator, and never outgrows the limit', () => {
        initTestAppContext();
        const form = new VirtualDesktopCreateSessionForm({isAdminView: true, maxRootVolumeMemory: 500, onSubmit: () => Promise.resolve(true), onDismiss: () => {}});
        const values = {...form.initialValues(), user_name: 'alex', base_os: 'rocky9', instance_type: 'm7i.xlarge'};
        expect(form.automaticName(values)).toBe('alex-rocky9-m7i.xlarge');
        expect(form.automaticName({...values, instance_type: ''})).toBe('alex-rocky9');
        expect(form.automaticName({...values, instance_type: 'x'.repeat(80)})).toHaveLength(64);
    });
});

describe('launch panel sizes', () => {
    afterEach(() => vi.restoreAllMocks());

    const LADDER = [size('m7i.medium', 1, 4), size('m7i.large', 2, 8), size('m7i.xlarge', 4, 16), size('m7i.2xlarge', 8, 32), size('z1d.3xlarge', 12, 96),
        size('m7i.4xlarge', 16, 64), size('m7i.8xlarge', 32, 128), size('m7i.12xlarge', 48, 192), size('m7i.16xlarge', 64, 256)];

    const WITH_GPU = [...LADDER, size('g4dn.xlarge', 4, 16, {gpu: 'T4', gpuMem: 16384}), size('g6.xlarge', 4, 16, {gpu: 'L4', gpuMem: 23034, level: 'unavailable'}), size('g6.2xlarge', 8, 32, {gpu: 'L4', gpuMem: 23034}), size('g6.8xlarge', 32, 128, {gpu: 'L4', gpuMem: 23034})];
    const RATES = {...Object.fromEntries(LADDER.map((t, i) => [t.InstanceType, i + 1])), 'z1d.3xlarge': 5.5, 'g4dn.xlarge': 0.5, 'g6.xlarge': 0.8, 'g6.2xlarge': 0.98, 'g6.8xlarge': 2};

    it('shows four honest CPU size labels with nothing preselected, plus searchable All N types', async () => {
        await open(ONE, {}, LADDER, RATES);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.xlarge', 'm7i.2xlarge', 'm7i.4xlarge', 'm7i.8xlarge']));
        expect(chosen()).toBeUndefined();
        const labels = radios('Desktop size').map(r => r.closest('label')!.textContent);
        expect(labels[0]).toContain('Light: editing, scripts');
        expect(labels[0]).toContain('4 vCPU · 16 GiB');
        expect(labels[0]).toContain('m7i.xlarge');
        expect(labels[1]).toContain('Everyday');
        expect(labels[2]).toContain('Heavy: builds, simulations');
        expect(labels[3]).toContain('Large models');
        // All N types still works and filters by family and query
        const all = await openAllTypes();
        expect(all).toContain('m7i.medium');
        expect(screen.getByRole('button', {name: 'Back to suggestions'})).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Memory'}));
        expect(radios('Instance type').map(r => r.value)).toEqual(['z1d.3xlarge']);
        await userEvent.type(screen.getByRole('searchbox', {name: 'Filter instance types'}), 'm7i.2');
        expect(radios('Instance type').map(r => r.value)).toEqual(['m7i.2xlarge']);
    });

    it('leads GPU suggestions with card and memory, nothing preselected, and filters by GPU model', async () => {
        await open(ONE, {}, WITH_GPU, RATES);
        await pickNeed('Needs a GPU');
        await waitFor(() => expect(sizeNames()).toEqual(['g6.2xlarge', 'g4dn.xlarge']));
        expect(chosen()).toBeUndefined();
        const labels = radios('Desktop size').map(r => r.closest('label')!.textContent);
        expect(labels[0]).toContain('NVIDIA L4 · 22 GB');
        expect(labels[1]).toContain('NVIDIA T4 · 16 GB');
        // picking a GPU model selects the newest startable match
        await choose('GPU', '^NVIDIA L4$');
        expect(sizeNames()).toEqual(['g6.2xlarge', 'g6.8xlarge', 'g6.xlarge']);
        expect(chosen()).toBe('g6.2xlarge');
        await userEvent.type(screen.getByRole('textbox', {name: 'Min vCPU'}), '16');
        expect(sizeNames()).toEqual(['g6.8xlarge']);
        expect(chosen()).toBe('g6.8xlarge');
        await userEvent.click(screen.getByRole('button', {name: 'Clear'}));
        expect(chosen()).toBeUndefined();
    });

    it('finds and selects the newest startable size with typed vCPU and memory, and Enter never launches', async () => {
        const onSubmit = vi.fn().mockResolvedValue(true);
        await open(ONE, {onSubmit}, WITH_GPU, RATES);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await waitFor(() => expect(sizeNames()).toHaveLength(4));
        expect(chosen()).toBeUndefined();
        const cpu = screen.getByRole('textbox', {name: 'Min vCPU'}), memory = screen.getByRole('textbox', {name: /^Min memory/});
        await userEvent.type(memory, '64');
        expect(sizeNames()).toEqual(['m7i.4xlarge', 'm7i.8xlarge', 'm7i.12xlarge', 'm7i.16xlarge']);
        expect(chosen()).toBe('m7i.4xlarge');
        await userEvent.click(screen.getByRole('button', {name: 'Show 1 more'}));
        expect(sizeNames()).toContain('z1d.3xlarge');
        await userEvent.type(cpu, '32{Enter}');
        expect(chosen()).toBe('m7i.8xlarge');
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        expect(onSubmit).not.toHaveBeenCalled();
        await userEvent.type(cpu, '0');
        expect(screen.getByText(/No size for this stack has all of that/)).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
        await userEvent.click(screen.getByRole('button', {name: 'Clear'}));
        expect(chosen()).toBeUndefined();
    });

    it('groups All types by family newest generation first (10 > 9 > 8) and explains blocked or ARM searches', async () => {
        const sizes = [
            size('m8i.2xlarge', 8, 32),
            size('r10i.2xlarge', 8, 64),
            size('r9i.2xlarge', 8, 64),
            size('r8i.2xlarge', 8, 64),
            size('r9g.2xlarge', 8, 64, {arch: 'arm64'}),
        ];
        const rates = {'r10i.2xlarge': 0.72, 'r9i.2xlarge': 0.68, 'r8i.2xlarge': 0.64, 'm8i.2xlarge': 0.44, 'r9g.2xlarge': 0.52};
        await open(ONE, {deniedInstanceTypes: ['g5']}, sizes, rates);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        const all = await openAllTypes();
        expect(all).toEqual(['r10i.2xlarge', 'r9i.2xlarge', 'm8i.2xlarge', 'r8i.2xlarge']);
        const headings = Array.from(document.querySelectorAll('.vd-size-group__head')).map(n => n.textContent);
        expect(headings).toEqual(['r10i', 'r9i', 'm8i', 'r8i']);
        const search = screen.getByRole('searchbox', {name: 'Filter instance types'});
        await userEvent.type(search, 'g5');
        expect(screen.getByText(/g5 is blocked by an administrator on this cluster\./)).toBeInTheDocument();
        await userEvent.clear(search);
        await userEvent.type(search, 'r9g');
        expect(screen.getByText(/r9g uses an ARM processor\./)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Switch to ARM'}));
        await waitFor(() => expect(radios('Instance type').map(r => r.value)).toEqual(['r9g.2xlarge']));
    });

    it('asks again for sizes that failed to load early, and says nothing until the stack is picked', async () => {
        const {listAllowed, form, clients} = renderForm(ONE, {}, [size('m7i.xlarge', 4, 16)]);
        listAllowed.mockRejectedValue(new Error('Service Unavailable'));
        await act(async () => form.current!.showModal());
        await screen.findByRole('region', {name: 'What does your work need?'});
        expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockResolvedValue({listing: [size('m7i.xlarge', 4, 16)]} as any);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.xlarge']));
    });

    it('hides ARM sizes on Windows without using the Graviton subtitle', async () => {
        const sizes = [size('m7i.large', 2, 8), size('m7a.large', 2, 8), size('m7g.large', 2, 8, {arch: 'arm64'})];
        const {clients, form} = renderForm(ONE, {}, sizes);
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockResolvedValue({listing: sizes} as any);
        await act(async () => form.current!.showModal());
        await pickNeed('Needs x64');
        await pickStack(/Windows 2022/);
        await waitFor(() => expect(sizeNames()).toHaveLength(1));
        expect((await openAllTypes()).sort()).toEqual(['m7a.large', 'm7i.large']);
        expect(screen.getByText((_, node) => node?.textContent === '2 types allowed for this stack · ARM types are hidden on Windows' && node.classList.contains('vd-launch__note'))).toBeInTheDocument();
        expect(screen.queryByText(/Graviton/)).not.toBeInTheDocument();
    });

    it('lets a family deny beat the allowed list', async () => {
        const sizes = [size('g4dn.xlarge', 4, 16, {gpu: 'T4'}), size('g6.xlarge', 4, 16, {gpu: 'L4'}), size('m7i.large', 2, 8)];
        await open(ONE, {deniedInstanceTypes: ['g4dn', 'm7i.large']}, sizes);
        await pickNeed('Needs a GPU');
        await waitFor(() => expect(sizeNames()).toEqual(['g6.xlarge']));
        expect(screen.queryByText('g4dn.xlarge')).not.toBeInTheDocument();
    });

    it('prices from list rates and falls back to recorded ones', async () => {
        const costs = {currency: 'USD', bySession: new Map(), rates: new Map([['m7i.2xlarge', 0.5]])};
        await open(ONE, {costs}, [size('m7i.large', 2, 8), size('m7i.2xlarge', 8, 32)], {'m7i.large': 2.24});
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await waitFor(() => expect(screen.getAllByText('$2.24/h')[0]).toBeVisible());
        expect(screen.getAllByText('$0.50/h')[0]).toBeVisible();
        await pickSize(/m7i\.2xlarge/);
        expect(screen.getByText('$4.00')).toBeInTheDocument();
        expect(screen.getByText('8-hour day')).toBeInTheDocument();
        expect(screen.queryByText(/prices aren't available/)).not.toBeInTheDocument();
    });

    it('says once that prices are unknown, with no estimate and Launch enabled once a size is picked', async () => {
        await open(ONE, {}, [size('m7i.large', 2, 8), size('m7i.2xlarge', 8, 32)]);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        expect(await screen.findByText("Hourly prices aren't available on this cluster yet.")).toBeInTheDocument();
        expect(screen.queryByText(/8-hour day/)).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
        await pickSize(/m7i\.2xlarge/);
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
    });

    it('offers a like-for-like size when the chosen one is unavailable', async () => {
        await open(ONE, {}, [size('m7i.large', 2, 8, {level: 'unavailable'}), size('m7a.large', 2, 8, {level: 'available'})]);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await openAllTypes();
        await userEvent.click(await screen.findByRole('radio', {name: /m7i\.large/}));
        await userEvent.click(screen.getByRole('button', {name: 'Switch to m7a.large'}));
        expect(within(screen.getByRole('radiogroup', {name: 'Instance type'})).getByRole('radio', {name: /m7a\.large/})).toBeChecked();
    });

    it('shows the project budget left in the ledger', async () => {
        const {getProject, form} = renderForm(ONE);
        getProject.mockResolvedValue({project: {project_id: 'p1', enable_budgets: true, budget: {budget_limit: {amount: 5000}, actual_spend: {amount: 1820}}}} as any);
        await act(async () => form.current!.showModal());
        expect(await screen.findByTestId('launch-budget')).toHaveTextContent('$3,180 of $5,000 left');
    });
});

describe('GPU replacement and state resilience', () => {
    afterEach(() => vi.restoreAllMocks());

    it('never offers a different GPU model as replacement for an unavailable GPU size', async () => {
        const sizes = [
            size('g6e.2xlarge', 8, 64, {gpu: 'L40S', gpuMem: 46068, level: 'unavailable'}),
            size('g4dn.4xlarge', 16, 64, {gpu: 'T4', gpuMem: 16384, level: 'available'}),
        ];
        await open(ONE, {}, sizes, {'g6e.2xlarge': 2.24, 'g4dn.4xlarge': 1.20});
        await pickNeed('Needs a GPU');
        await waitFor(() => expect(sizeNames()).toEqual(['g4dn.4xlarge', 'g6e.2xlarge']));
        await pickSize(/g6e\.2xlarge/);
        expect(screen.getByText(/g6e\.2xlarge is unavailable right now/)).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: /Switch to/})).not.toBeInTheDocument();
    });

    it('keeps chosen size when toggling Hibernate if still offered, and clears with announcement otherwise', async () => {
        const sizes = [size('m7i.xlarge', 4, 16), size('m7i.2xlarge', 8, 32), size('m7i.4xlarge', 16, 64)];
        const {clients, form} = renderForm(ONE, {}, sizes);
        const listAllowed = vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockImplementation(({hibernation_support}: any) =>
            Promise.resolve({listing: hibernation_support ? sizes.filter(s => s.InstanceType !== 'm7i.xlarge') : sizes} as any));
        await act(async () => form.current!.showModal());
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m7i\.2xlarge/);
        const hib = screen.getByRole('switch', {name: /^Hibernate/});
        await userEvent.click(hib);
        await waitFor(() => expect(listAllowed).toHaveBeenCalledWith(expect.objectContaining({hibernation_support: true})));
        expect(screen.getAllByRole('heading', {level: 3})[3]).toHaveTextContent('m7i.2xlarge');
        // turn off, pick m7i.xlarge (not offered with hibernation), turn on -> clears, opens Machine & announces
        await userEvent.click(hib);
        await openStep(/^Machine/);
        await waitFor(() => expect(chosen()).toBe('m7i.2xlarge'));
        await pickSize(/m7i\.xlarge/);
        await userEvent.click(screen.getByRole('switch', {name: /^Hibernate/}));
        await waitFor(() => expect(chosen()).toBeUndefined());
        expect(screen.getByText(/m7i\.xlarge is not available with hibernation; choose another size\./)).toBeInTheDocument();
    });

    it('follows storage minimum up and down until edited, then never drops below minimum', async () => {
        const sizes = [size('m7i.xlarge', 4, 16), size('m7i.4xlarge', 16, 64), size('m7i.8xlarge', 32, 128)];
        await open(ONE, {}, sizes);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m7i\.4xlarge/);
        const storage = () => screen.getByRole('textbox', {name: 'Storage (GiB)'});
        const hib = () => screen.getByRole('switch', {name: /^Hibernate/});
        expect(storage()).toHaveValue('40');
        await userEvent.click(hib());
        await waitFor(() => expect(storage()).toHaveValue('124'));
        await openStep(/^Machine/);
        await pickSize(/m7i\.xlarge/);
        expect(storage()).toHaveValue('61');
        await userEvent.click(hib());
        await waitFor(() => expect(storage()).toHaveValue('40'));
        await userEvent.clear(storage());
        await userEvent.type(storage(), '150');
        await openStep(/^Machine/);
        await pickSize(/m7i\.4xlarge/);
        await userEvent.click(hib());
        await waitFor(() => expect(storage()).toHaveValue('150'));
        await openStep(/^Machine/);
        await pickSize(/m7i\.8xlarge/);
        expect(storage()).toHaveValue('207');
        await userEvent.click(hib());
        await waitFor(() => expect(storage()).toHaveValue('207'));
    });

    it('retires in-flight stack, comparison prefetch, and size loads when project changes mid-load', async () => {
        const deferred = <T,>() => {
            let resolve!: (v: T) => void, reject!: (e: any) => void;
            const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
            return {promise, resolve, reject};
        };
        const p1PrefetchArm = deferred<any>(), p1PrefetchX64 = deferred<any>(), p1Sizes = deferred<any>();
        const {clients, form} = renderForm(TWO, {}, []);
        let project1 = true;
        vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockImplementation(({project_id}: any) => {
            project1 = project_id === 'p1';
            return Promise.resolve({listing: project1 ? [STACKS[0], STACKS[1]] : [STACKS[1]]} as any);
        });
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockImplementation(({software_stack}: any) => {
            if (project1 && software_stack.stack_id === 's-arm') return p1PrefetchArm.promise as any;
            if (project1 && software_stack.stack_id === 's-lin') return p1PrefetchX64.promise as any;
            return Promise.resolve({listing: [size('m7i.xlarge', 4, 16)]} as any);
        });
        vi.spyOn(clients.myCosts(), 'getInstanceTypeRates').mockResolvedValue({currency: 'USD', rates: {'m8g.xlarge': 0.16, 'm8i.xlarge': 0.99}});
        await act(async () => form.current!.showModal());
        // Project 1 starts prefetching comparison prices (still in flight)
        await userEvent.click(screen.getByRole('button', {name: /One/}));
        await screen.findByRole('region', {name: 'What does your work need?'});
        // Switch to Project 2 mid-load (only x64 -> auto-settles straight to Machine)
        await openStep(/^Project/);
        await userEvent.click(screen.getByRole('button', {name: /Two/}));
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.xlarge']));
        // Resolve/reject stale Project 1 prefetches -> must NOT leak errors or corrupt Project 2 state
        await act(async () => {
            p1PrefetchArm.resolve({listing: [size('m8g.xlarge', 4, 16, {arch: 'arm64'})]});
            p1PrefetchX64.reject(new Error('stale failure'));
        });
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getAllByRole('heading', {level: 3})[0]).toHaveTextContent('Two');
        // Also verify retired size load error on project change (Needs x64 was evicted when its prefetch rejected)
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockReturnValue(p1Sizes.promise as any);
        await openStep(/^Project/);
        await userEvent.click(screen.getByRole('button', {name: /One/}));
        await pickNeed('Needs x64');
        expect(screen.getByRole('status', {name: 'Loading desktop sizes'})).toBeInTheDocument();
        await openStep(/^Project/);
        await userEvent.click(screen.getByRole('button', {name: /Two/}));
        await act(async () => { p1Sizes.reject(new Error('retired size failure')); });
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
});

describe('launch panel submit', () => {
    afterEach(() => vi.restoreAllMocks());

    it('shows a submit error in the panel and keeps it open with exact payload', async () => {
        const form = React.createRef<VirtualDesktopCreateSessionForm>();
        const onSubmit = vi.fn(() => {
            form.current!.setError('INVALID_PARAMS', 'The project budget is used up.');
            return Promise.resolve(false);
        });
        const context = initTestAppContext();
        const clients = context.client();
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: ['rocky9']} as any);
        vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockResolvedValue({listing: [STACKS[1]]} as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockResolvedValue({listing: [size('m7i.large', 2, 8)]} as any);
        vi.spyOn(clients.projects(), 'getProject').mockRejectedValue({});
        vi.spyOn(clients.myCosts(), 'getInstanceTypeRates').mockRejectedValue({});
        render(<VirtualDesktopCreateSessionForm ref={form} projects={ONE} maxRootVolumeMemory={500} onSubmit={onSubmit} onDismiss={() => {}}/>);
        await act(async () => form.current!.showModal());
        await pickSize(/m7i\.large/);
        await rename('wing-viz');
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith('wing-viz', '', 'p1', 'rocky9', 's-lin', 'VIRTUAL', 'm7i.large', 40, false, '', false, expect.stringMatching(/^[0-9a-f-]{8,}$/i));
        const panel = screen.getByRole('complementary', {name: 'New desktop'});
        expect(within(panel).getByRole('alert')).toHaveTextContent('The project budget is used up.');
    });

    it('says what is happening during the slow submit and blocks a second one', async () => {
        let answer: (value: boolean) => void = () => {};
        const onSubmit = vi.fn(() => new Promise<boolean>(resolve => {answer = resolve;}));
        const {form} = await open(ONE, {onSubmit});
        vi.spyOn(form.current!, 'validate').mockReturnValue({});
        await act(async () => {form.current!.handleSubmit();});
        expect(screen.getByText('Asking AWS for your desktop')).toBeInTheDocument();
        await act(async () => {form.current!.handleSubmit();});
        expect(onSubmit).toHaveBeenCalledTimes(1);
        await act(async () => answer(true));
        expect(screen.queryByText('Asking AWS for your desktop')).not.toBeInTheDocument();
    });
});

describe('software choices', () => {
    afterEach(() => vi.restoreAllMocks());

    it('does not name the image in a software choice', () => {
        const form = new VirtualDesktopCreateSessionForm({projects: [], maxRootVolumeMemory: 500, onSubmit: () => Promise.resolve(true), onDismiss: () => {}});
        expect(form.generateSoftwareStackListing([{enabled: true, description: 'Rocky 9 with GPU', name: 'rocky9-gpu', ami_id: 'ami-0123', base_os: 'rocky9', stack_id: 's1'}]))
            .toEqual([{title: 'rocky9-gpu', description: 'Rocky 9 with GPU', value: 's1'}]);
    });

    it('says which stacks have a GPU', () => {
        const form = new VirtualDesktopCreateSessionForm({projects: [], maxRootVolumeMemory: 500, onSubmit: () => Promise.resolve(true), onDismiss: () => {}});
        expect(form.generateSoftwareStackListing([{enabled: true, description: 'Rocky 9', name: 'rocky9', gpu: 'NVIDIA', stack_id: 's1'}])[0].description).toBe('Rocky 9 · NVIDIA GPU');
    });

    it('warns in the choice and names what to use instead', () => {
        const form = new VirtualDesktopCreateSessionForm({projects: [], maxRootVolumeMemory: 500, onSubmit: () => Promise.resolve(true), onDismiss: () => {}});
        const [choice] = form.generateSoftwareStackListing([{
            enabled: true, description: 'Rocky 9 pinned', name: 'rocky9-pinned', stack_id: 's1',
            expiry_warning: 'Past its expiry date, 2026-01-01. Use Rocky 9 instead.'
        }]);
        expect(choice.description).toBe('Rocky 9 pinned · Past its expiry date, 2026-01-01. Use Rocky 9 instead.');
    });
});

describe('outline rules 2 to 8 and accessibility', () => {
    afterEach(() => vi.restoreAllMocks());

    it('rule 2: opens one step at a time in place, moves focus to the opened heading, announces answer and next question, and marks closed panels inert', async () => {
        await open(TWO, {}, [size('m8i.2xlarge', 8, 32)], {'m8i.2xlarge': 0.42});
        const regions = () => Array.from(document.querySelectorAll('.vd-outline__wrap'));
        // Only Project is open initially; every other panel is inert and aria-hidden
        expect(regions().filter(el => !el.hasAttribute('inert'))).toHaveLength(1);
        expect(document.activeElement).toBe(screen.getAllByRole('heading', {level: 3})[0].firstElementChild);
        expect(within(screen.getAllByRole('heading', {level: 3})[0]).queryByRole('button')).not.toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', {name: /One/}));
        await screen.findByRole('region', {name: 'What does your work need?'});
        expect(regions().filter(el => !el.hasAttribute('inert'))).toHaveLength(1);
        expect(document.activeElement).toBe(screen.getAllByRole('heading', {level: 3})[1].firstElementChild);
        expect(screen.getByText('Project One selected. What does your work need?')).toBeInTheDocument();

        await pickNeed('Needs x64');
        await screen.findByRole('region', {name: 'Software'});
        expect(regions().filter(el => !el.hasAttribute('inert'))).toHaveLength(1);
        expect(document.activeElement).toBe(screen.getAllByRole('heading', {level: 3})[2].firstElementChild);
        expect(screen.getByText('Needs x64 selected. Which system?')).toBeInTheDocument();

        // Reopening an answered step moves focus to its toggle button
        await openStep(/^Project/);
        expect(document.activeElement).toBe(within(screen.getAllByRole('heading', {level: 3})[0]).getByRole('button'));
    });

    it('rule 3 and 4: reopening a finished step with a missing later answer still names the first missing answer, and with all answers keeps Launch and receipt ready', async () => {
        await open(TWO, {}, [size('m8i.2xlarge', 8, 32)], {'m8i.2xlarge': 0.42});
        await userEvent.click(screen.getByRole('button', {name: /One/}));
        await pickNeed('Needs x64');
        // Software is still missing -> reopen Project, footer still names Choose software
        await openStep(/^Project/);
        expect(screen.getByText('Choose software')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
        // Close Project without changing -> returns to first missing step (Software)
        await openStep(/Which project pays for it/);
        expect(screen.getByRole('region', {name: 'Software'})).toBeInTheDocument();

        // Finish Software and Machine
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m8i\.2xlarge/);
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        // Reopen Software: Launch desktop stays enabled and receipt stays visible
        await openStep(/^Software/);
        expect(screen.getByRole('region', {name: 'Software'})).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        expect(screen.getByText('$3.36')).toBeInTheDocument();
        // Pressing Software heading again closes all steps with nothing changed
        await openStep(/Which system/);
        expect(Array.from(document.querySelectorAll('.vd-outline__wrap')).filter(el => !el.hasAttribute('inert'))).toHaveLength(0);
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
    });

    it('rule 5: changing an earlier answer keeps compatible later answers and visibly clears incompatible ones', async () => {
        const stacksWithExpiry = [
            STACKS[0],
            {...STACKS[1], expiry_warning: 'Past its expiry date, 2026-01-01. Use Rocky 10 instead.'},
            STACKS[2],
        ];
        const sizes = [size('m8i.2xlarge', 8, 32), size('m8g.2xlarge', 8, 32, {arch: 'arm64'})];
        await open(ONE, {}, sizes, {'m8i.2xlarge': 0.42, 'm8g.2xlarge': 0.36}, stacksWithExpiry);
        await pickNeed('Needs x64');
        await pickStack(/Windows 2022/);
        await pickSize(/m8i\.2xlarge/);
        // Reopen Work and switch to ARM (only 1 ARM stack: Ubuntu 24.04) -> Software updates to Ubuntu 24.04, Machine clears
        await openStep(/^Work/);
        await pickNeed('Can run on ARM');
        await waitFor(() => expect(sizeNames()).toEqual(['m8g.2xlarge']));
        const headings = screen.getAllByRole('heading', {level: 3});
        expect(headings[1]).toHaveTextContent('Can run on ARM');
        expect(headings[2]).toHaveTextContent('Ubuntu 24.04');
        expect(headings[3]).toHaveTextContent('How big?');
        expect(screen.getByText('Choose a size')).toBeInTheDocument();
    });

    it('rule 6: single-option Project, Work, and Software settle themselves with Only option copy and no button element', async () => {
        await open(ONE, {}, [size('m8i.2xlarge', 8, 32)], {'m8i.2xlarge': 0.42}, [STACKS[1]]);
        await waitFor(() => expect(sizeNames()).toEqual(['m8i.2xlarge']));
        const [proj, work, sw, machine] = screen.getAllByRole('heading', {level: 3});
        for (const row of [proj, work, sw]) {
            expect(within(row).queryByRole('button')).not.toBeInTheDocument();
            expect(row).toHaveTextContent(/Only option/);
        }
        await pickSize(/m8i\.2xlarge/);
        expect(within(machine).getByRole('button')).toBeInTheDocument();
    });

    it('rule 7 and 8: Name and storage shows values closed, opens after size pick without hiding Machine (with size and hourly price), shows Software expiry warning, and errors open and focus the field', async () => {
        const stacksWithExpiry = [
            {...STACKS[1], expiry_warning: 'Retires 2026-06-01. Use Rocky 10 instead.'},
            STACKS[2],
        ];
        const {form} = await open(ONE, {}, [size('m8i.2xlarge', 8, 32)], {'m8i.2xlarge': 0.42}, stacksWithExpiry);
        await pickStack(/^Rocky 9\b.*General/);
        await waitFor(() => expect(sizeNames()).toEqual(['m8i.2xlarge']));
        // Before picking a size, Software row carries its expiry warning and Name and storage is a quiet waiting row
        expect(screen.getAllByRole('heading', {level: 3})[2]).toHaveTextContent('Retires 2026-06-01. Use Rocky 10 instead.');
        expect(screen.getAllByRole('heading', {level: 3})[4]).toHaveTextContent(/^Name and storage$/);

        // Picking a size closes Machine to its size + copper hourly price and opens Name and storage below it
        await pickSize(/m8i\.2xlarge/);
        const machineRow = screen.getAllByRole('heading', {level: 3})[3];
        expect(machineRow).toHaveTextContent('m8i.2xlarge');
        expect(machineRow).toHaveTextContent('$0.42/h');
        expect(screen.getByRole('region', {name: 'Name and storage'})).toBeInTheDocument();
        await openStep(/^Name and storage/);
        expect(screen.getAllByRole('heading', {level: 3})[4]).toHaveTextContent('40 GiB · Hibernate off');
        await openStep(/^Name and storage/);

        // Enter an invalid storage value, close Name and storage, then submit -> opens Name and storage and focuses Storage (GiB)
        const storage = screen.getByRole('textbox', {name: 'Storage (GiB)'});
        await userEvent.clear(storage);
        await userEvent.type(storage, '5');
        await openStep(/^Name and storage/);
        expect(screen.queryByRole('region', {name: 'Name and storage'})).not.toBeInTheDocument();
        await act(async () => { form.current!.handleSubmit(); });
        expect(screen.getByRole('region', {name: 'Name and storage'})).toBeInTheDocument();
        expect(document.activeElement).toBe(screen.getByRole('textbox', {name: 'Storage (GiB)'}));

        // Fix storage, enter invalid name, close Name and storage, then submit -> opens Name and storage and focuses Desktop name
        await userEvent.clear(screen.getByRole('textbox', {name: 'Storage (GiB)'}));
        await userEvent.type(screen.getByRole('textbox', {name: 'Storage (GiB)'}), '60');
        await rename('bad$name');
        await openStep(/^Name and storage/);
        expect(screen.queryByRole('region', {name: 'Name and storage'})).not.toBeInTheDocument();
        await act(async () => { form.current!.handleSubmit(); });
        expect(screen.getByRole('region', {name: 'Name and storage'})).toBeInTheDocument();
        expect(document.activeElement).toBe(screen.getByRole('textbox', {name: 'Desktop name'}));
    });

    it('settles panel scroll on a whole step row so no earlier row is cut in half under the header', async () => {
        const {form} = await open(TWO, {}, [size('m8i.2xlarge', 8, 32)], {'m8i.2xlarge': 0.42});
        await userEvent.click(screen.getByRole('button', {name: /One/}));
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m8i\.2xlarge/);

        const inst = form.current!;
        const body = inst.bodyRef.current!;
        // Simulate a 675px scroller where Project (16..82), Work (82..130), Software (130..196),
        // Machine (196..262) and Name and storage (262..700) overflow by 25px.
        Object.defineProperty(body, 'clientHeight', {configurable: true, value: 675});
        Object.defineProperty(body, 'scrollHeight', {configurable: true, value: 700});
        body.scrollTop = 0;
        vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({top: 100, bottom: 775, height: 675} as DOMRect);
        const rects: Record<string, [number, number]> = {
            project: [16, 82],
            needs: [82, 130],
            software: [130, 196],
            machine: [196, 262],
            details: [262, 700],
        };
        for (const [k, [top, bottom]] of Object.entries(rects)) {
            const el = inst.stepRefs[k as keyof typeof inst.stepRefs]!;
            vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => ({
                top: 100 + top - body.scrollTop,
                bottom: 100 + bottom - body.scrollTop,
                height: bottom - top,
            } as DOMRect));
        }
        const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 1; });
        inst.keepStepInView('details');
        rafSpy.mockRestore();
        // Should snap cleanly to Work's top edge (82px), not mid-Project (37px).
        expect(body.scrollTop).toBe(82);
    });
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return {promise, resolve, reject};
}

describe('live launch zones', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    async function readyGpuForm(
        sizes = [
            size('g6e.2xlarge', 8, 64, {gpu: 'L40S', gpuMem: 46068, level: 'available'}),
            size('g6e.4xlarge', 16, 128, {gpu: 'L40S', gpuMem: 46068, level: 'available'}),
        ],
        onSubmit: (...args: any[]) => Promise<boolean> = () => Promise.resolve(true),
    ) {
        const rendered = await open(ONE, {onSubmit}, sizes, {'g6e.2xlarge': 2.24, 'g6e.4xlarge': 4.48}, [STACKS[3]]);
        await pickSize(/g6e\.2xlarge/);
        await rename('cfd-gpu');
        return rendered;
    }

    it('renders zones in server order with plain names, empty-zone fallback, all statuses, and explains zone once', async () => {
        const submit = deferred<boolean>();
        const onSubmit = vi.fn((..._args: any[]) => submit.promise);
        const {getLaunchProgress} = await readyGpuForm(undefined, onSubmit);
        vi.useFakeTimers();

        getLaunchProgress.mockResolvedValueOnce({
            zones: [
                {zone: 'us-east-2a', status: 'no-capacity'},
                {zone: '', status: 'not-offered'},
                {zone: 'us-east-2c', status: 'trying'},
                {zone: 'us-east-2d', status: 'waiting'},
                {zone: 'us-east-2e', status: 'started'},
                {zone: 'us-east-2f', status: 'failed'},
            ],
        });

        await act(async () => {
            screen.getByRole('button', {name: 'Launch desktop'}).click();
        });
        // No zones yet: compact live block shows what is being asked for
        expect(screen.getByText((_, el) => el?.className === 'vd-launch-progress__title' && el.textContent === 'Asking AWS for g6e.2xlarge')).toBeInTheDocument();
        expect(screen.queryByText(/AWS's separate sites/i)).not.toBeInTheDocument();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
        });

        const launchId = onSubmit.mock.calls[0][11];
        expect(getLaunchProgress).toHaveBeenCalledWith({launch_id: launchId});
        expect(screen.getAllByText("A zone is one of AWS's separate sites in this region.")).toHaveLength(1);

        const rows = Array.from(document.querySelectorAll('.vd-launch-progress__zones li')).map(li => li.textContent?.replace(/\s+/g, ' ').trim());
        expect(rows).toEqual([
            'Zone A (us-east-2a)No capacity',
            'Zone 2Not offered',
            'Zone C (us-east-2c)Asking…',
            'Zone D (us-east-2d)Not needed',
            'Zone E (us-east-2e)Started',
            'Zone F (us-east-2f)Failed',
        ]);

        await act(async () => {
            submit.resolve(true);
            await Promise.resolve();
        });
    });

    it('never overlaps polls while an earlier poll is still in flight', async () => {
        const submit = deferred<boolean>();
        const poll1 = deferred<{zones: {zone: string, status: string}[]}>();
        const {getLaunchProgress} = await readyGpuForm(undefined, () => submit.promise);
        vi.useFakeTimers();
        getLaunchProgress.mockReturnValueOnce(poll1.promise).mockResolvedValue({zones: [{zone: 'us-east-2a', status: 'trying'}]});

        await act(async () => { screen.getByRole('button', {name: 'Launch desktop'}).click(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(getLaunchProgress).toHaveBeenCalledTimes(1);

        // 5 more seconds pass while poll 1 is still pending: no second poll starts
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        expect(getLaunchProgress).toHaveBeenCalledTimes(1);

        // Once poll 1 settles, poll 2 waits 1 full second
        await act(async () => { poll1.resolve({zones: [{zone: 'us-east-2a', status: 'trying'}]}); await Promise.resolve(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(999); });
        expect(getLaunchProgress).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(getLaunchProgress).toHaveBeenCalledTimes(2);

        await act(async () => { submit.resolve(true); await Promise.resolve(); });
    });

    it('stops polling on settle and on unmount', async () => {
        const submit = deferred<boolean>();
        const {getLaunchProgress} = await readyGpuForm(undefined, () => submit.promise);
        vi.useFakeTimers();
        getLaunchProgress.mockResolvedValue({zones: [{zone: 'us-east-2a', status: 'trying'}]});

        await act(async () => { screen.getByRole('button', {name: 'Launch desktop'}).click(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(getLaunchProgress).toHaveBeenCalledTimes(1);

        await act(async () => { submit.resolve(true); await Promise.resolve(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
        expect(getLaunchProgress).toHaveBeenCalledTimes(1);

        // Unmount during active submit stops polling too
        vi.useRealTimers();
        cleanup();
        const submit2 = deferred<boolean>();
        const rendered2 = await readyGpuForm(undefined, () => submit2.promise);
        vi.useFakeTimers();
        rendered2.getLaunchProgress.mockResolvedValue({zones: [{zone: 'us-east-2a', status: 'trying'}]});
        await act(async () => { screen.getByRole('button', {name: 'Launch desktop'}).click(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(rendered2.getLaunchProgress).toHaveBeenCalledTimes(1);
        cleanup();
        await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
        expect(rendered2.getLaunchProgress).toHaveBeenCalledTimes(1);
    });

    it('ignores late poll responses from a stale launch id', async () => {
        const submit1 = deferred<boolean>();
        const submit2 = deferred<boolean>();
        const poll1 = deferred<{zones: {zone: string, status: string}[]}>();
        let calls = 0;
        const {form, getLaunchProgress} = await readyGpuForm(undefined, () => (++calls === 1 ? submit1.promise : submit2.promise));
        vi.useFakeTimers();
        getLaunchProgress.mockReturnValueOnce(poll1.promise).mockResolvedValue({zones: [{zone: 'us-east-2c', status: 'trying'}]});

        // Start launch 1 and trigger its first poll (left in flight)
        await act(async () => { screen.getByRole('button', {name: 'Launch desktop'}).click(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(getLaunchProgress).toHaveBeenCalledTimes(1);

        // Launch 2 starts before launch 1's poll settles
        await act(async () => { form.current!.setState({submitting: false}); });
        await act(async () => { void form.current!.handleSubmit(); });

        // Now stale poll 1 resolves with Zone A: must be ignored
        await act(async () => {
            poll1.resolve({zones: [{zone: 'us-east-2a', status: 'no-capacity'}]});
            await Promise.resolve();
        });
        expect(screen.queryByText(/us-east-2a/)).not.toBeInTheDocument();

        // Launch 2's own poll shows Zone C
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(screen.getByText(/us-east-2c/)).toBeInTheDocument();

        await act(async () => { submit1.resolve(false); submit2.resolve(true); await Promise.resolve(); });
    });

    it('keeps the last zone state without alarming when a poll fails and announces each settled zone once', async () => {
        const submit = deferred<boolean>();
        const {getLaunchProgress} = await readyGpuForm(undefined, () => submit.promise);
        vi.useFakeTimers();
        getLaunchProgress
            .mockResolvedValueOnce({zones: [{zone: 'us-east-2a', status: 'trying'}, {zone: 'us-east-2b', status: 'waiting'}]})
            .mockResolvedValueOnce({zones: [{zone: 'us-east-2a', status: 'no-capacity'}, {zone: 'us-east-2b', status: 'trying'}]})
            .mockRejectedValueOnce(new Error('network blip'))
            .mockResolvedValueOnce({zones: [{zone: 'us-east-2a', status: 'no-capacity'}, {zone: 'us-east-2b', status: 'trying'}]})
            .mockResolvedValueOnce({zones: [{zone: 'us-east-2a', status: 'no-capacity'}, {zone: 'us-east-2b', status: 'started'}]});

        await act(async () => { screen.getByRole('button', {name: 'Launch desktop'}).click(); });
        const live = document.querySelector('.ui-sr-only[aria-live="polite"]') as HTMLElement;
        const initialText = live.textContent;

        // Poll 1: trying/waiting -> no zone announcement
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(live.textContent).toBe(initialText);

        // Poll 2: Zone A settles -> announced once
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(live.textContent).toBe('Zone A (us-east-2a): no capacity.');

        // Poll 3 fails -> keeps Zone A & Zone B on screen, no alert shown
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        const zoneList = document.querySelector('.vd-launch-progress__zones') as HTMLElement;
        expect(within(zoneList).getByText(/us-east-2a/)).toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        // Poll 4 repeats same settled state -> does not re-announce Zone A
        live.textContent = '';
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(live.textContent).toBe('');

        // Poll 5: Zone B settles as started -> announces Zone B only
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(live.textContent).toBe('Zone B (us-east-2b): started.');

        await act(async () => { submit.resolve(true); await Promise.resolve(); });
    });

    it('keeps settled zones on all-refused with a like-for-like swap, refreshes sizes, picks swap while keeping answers, and clears the block', async () => {
        const submit = deferred<boolean>();
        let formRef: VirtualDesktopCreateSessionForm | null = null;
        const serverMsg = 'AWS has no g6e.2xlarge available right now. We tried all 3 zones this cluster uses. This is a shortage at AWS, so an administrator cannot fix it. Choose another size, or try again later.';
        const onSubmit = vi.fn(() => submit.promise.then(ok => {
            if (!ok) formRef?.setError('CREATE_SESSION_FAILED', serverMsg);
            return ok;
        }));
        const initialSizes = [
            size('g6e.2xlarge', 8, 64, {gpu: 'L40S', gpuMem: 46068, level: 'available'}),
            size('g6e.4xlarge', 16, 128, {gpu: 'L40S', gpuMem: 46068, level: 'available', confirmed: true}),
        ];
        const refreshedSizes = [
            size('g6e.2xlarge', 8, 64, {gpu: 'L40S', gpuMem: 46068, level: 'unavailable'}),
            size('g6e.4xlarge', 16, 128, {gpu: 'L40S', gpuMem: 46068, level: 'available', confirmed: true}),
        ];
        const {form, getLaunchProgress, listAllowed} = await readyGpuForm(initialSizes, onSubmit);
        formRef = form.current;
        const callsBefore = listAllowed.mock.calls.length;
        listAllowed.mockResolvedValue({listing: refreshedSizes} as any);
        getLaunchProgress.mockResolvedValue({
            zones: [
                {zone: 'us-east-2a', status: 'no-capacity'},
                {zone: 'us-east-2b', status: 'no-capacity'},
                {zone: 'us-east-2c', status: 'no-capacity'},
            ],
        });

        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        await act(async () => { submit.resolve(false); await Promise.resolve(); });

        // Settled zones + server message shown once (not duplicated) + swap button
        await waitFor(() => expect(screen.getByRole('button', {name: /^Switch to g6e\.4xlarge/})).toBeInTheDocument());
        expect(screen.getAllByText(serverMsg)).toHaveLength(1);
        const zoneList = document.querySelector('.vd-launch-progress__zones') as HTMLElement;
        expect(within(zoneList).getByText(/us-east-2a/)).toBeInTheDocument();
        expect(within(zoneList).getByText(/us-east-2c/)).toBeInTheDocument();

        // Size listing was refreshed so g6e.2xlarge now shows Unavailable
        await waitFor(() => expect(listAllowed.mock.calls.length).toBeGreaterThan(callsBefore));
        await waitFor(() => expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0));

        // Picking the swap selects g6e.4xlarge, clears refusal block, and keeps custom name & project
        await userEvent.click(screen.getByRole('button', {name: /^Switch to g6e\.4xlarge/}));
        expect(screen.queryByText(serverMsg)).not.toBeInTheDocument();
        expect(document.querySelector('.vd-launch-progress__zones')).toBeNull();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        expect(screen.getByRole('textbox', {name: 'Desktop name'})).toHaveValue('cfd-gpu');
        expect(screen.getAllByText('g6e.4xlarge').length).toBeGreaterThan(0);
    });

    it('offers Choose another size when all zones refuse and no like-for-like size exists, opening Machine and keeping other answers', async () => {
        const submit = deferred<boolean>();
        let formRef: VirtualDesktopCreateSessionForm | null = null;
        const serverMsg = 'AWS has no g6e.2xlarge available right now. We tried all 2 zones this cluster uses. This is a shortage at AWS, so an administrator cannot fix it. Choose another size, or try again later.';
        const onSubmit = vi.fn(() => submit.promise.then(ok => {
            if (!ok) formRef?.setError('CREATE_SESSION_FAILED', serverMsg);
            return ok;
        }));
        const sizes = [
            size('g6e.2xlarge', 8, 64, {gpu: 'L40S', gpuMem: 46068, level: 'available'}),
            size('g6.2xlarge', 8, 32, {gpu: 'L4', gpuMem: 23034, level: 'available'}),
        ];
        const {form, getLaunchProgress} = await readyGpuForm(sizes, onSubmit);
        formRef = form.current;
        getLaunchProgress.mockResolvedValue({
            zones: [
                {zone: 'us-east-2a', status: 'no-capacity'},
                {zone: 'us-east-2b', status: 'not-offered'},
            ],
        });

        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        await act(async () => { submit.resolve(false); await Promise.resolve(); });

        await waitFor(() => expect(screen.getByRole('button', {name: 'Choose another size'})).toBeInTheDocument());
        expect(screen.queryByRole('button', {name: /^Switch to /})).not.toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', {name: 'Choose another size'}));
        expect(screen.getByRole('region', {name: 'Machine'})).not.toHaveAttribute('inert');

        // Picking another size clears the refusal block and preserves custom name
        await pickSize(/g6\.2xlarge/);
        expect(screen.queryByText(serverMsg)).not.toBeInTheDocument();
        expect(screen.getByRole('textbox', {name: 'Desktop name'})).toHaveValue('cfd-gpu');
    });

    it('keeps non-capacity errors unchanged with the standard form alert', async () => {
        const submit = deferred<boolean>();
        let formRef: VirtualDesktopCreateSessionForm | null = null;
        const limitMsg = 'This cluster has reached its limit for g6e.2xlarge. Choose a smaller size, or ask an administrator to raise the limit.';
        const onSubmit = vi.fn(() => submit.promise.then(ok => {
            if (!ok) formRef?.setError('CREATE_SESSION_FAILED', limitMsg);
            return ok;
        }));
        const {form, getLaunchProgress} = await readyGpuForm(undefined, onSubmit);
        formRef = form.current;
        getLaunchProgress.mockResolvedValue({
            zones: [
                {zone: 'us-east-2a', status: 'failed'},
                {zone: 'us-east-2b', status: 'waiting'},
            ],
        });

        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        await act(async () => { submit.resolve(false); await Promise.resolve(); });

        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(limitMsg));
        expect(screen.queryByText(/us-east-2a/)).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
    });

    it('prints Likely available vs Available on GPU sizes while keeping available CPU sizes quiet', async () => {
        const sizes = [
            size('m8i.2xlarge', 8, 32, {level: 'available', confirmed: false}),
            size('m8i.4xlarge', 16, 64, {level: 'available', confirmed: true}),
            size('g6.2xlarge', 8, 32, {gpu: 'L4', gpuMem: 23034, level: 'available', confirmed: false}),
            size('g6e.2xlarge', 8, 64, {gpu: 'L40S', gpuMem: 46068, level: 'available', confirmed: true}),
        ];
        await open(ONE, {}, sizes, {'m8i.2xlarge': 0.42, 'm8i.4xlarge': 0.84, 'g6.2xlarge': 0.98, 'g6e.2xlarge': 2.24}, STACKS);

        // CPU sizes stay quiet when available
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b/);
        const cpuRegion = screen.getByRole('region', {name: 'Machine'});
        await waitFor(() => expect(within(cpuRegion).getByText('m8i.2xlarge')).toBeInTheDocument());
        expect(within(cpuRegion).queryByText(/Likely available/i)).not.toBeInTheDocument();
        expect(within(cpuRegion).queryByText(/^Available$/)).not.toBeInTheDocument();

        // GPU sizes show Likely available when unconfirmed and Available when confirmed
        await openStep(/^Work/);
        await pickNeed('Needs a GPU');
        const gpuRegion = screen.getByRole('region', {name: 'Machine'});
        await waitFor(() => expect(within(gpuRegion).getByText('g6.2xlarge')).toBeInTheDocument());
        expect(within(gpuRegion).getByText('Likely available')).toBeInTheDocument();
        expect(within(gpuRegion).getByText('Available')).toBeInTheDocument();
    });

    it('clears the refusal block when launching again via Try again with a new launch id', async () => {
        const submit1 = deferred<boolean>();
        const submit2 = deferred<boolean>();
        let formRef: VirtualDesktopCreateSessionForm | null = null;
        const serverMsg = 'AWS has no g6e.2xlarge available right now. We tried all 2 zones this cluster uses. This is a shortage at AWS, so an administrator cannot fix it. Choose another size, or try again later.';
        let count = 0;
        const onSubmit = vi.fn((..._args: any[]) => (++count === 1 ? submit1.promise : submit2.promise).then(ok => {
            if (!ok) formRef?.setError('CREATE_SESSION_FAILED', serverMsg);
            return ok;
        }));
        const {form, getLaunchProgress} = await readyGpuForm([size('g6e.2xlarge', 8, 64, {gpu: 'L40S', gpuMem: 46068, level: 'available'})], onSubmit);
        formRef = form.current;
        getLaunchProgress.mockResolvedValueOnce({
            zones: [{zone: 'us-east-2a', status: 'no-capacity'}, {zone: 'us-east-2b', status: 'no-capacity'}],
        });

        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        await act(async () => { submit1.resolve(false); await Promise.resolve(); });
        await waitFor(() => expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument());

        await userEvent.click(screen.getByRole('button', {name: 'Try again'}));
        expect(onSubmit).toHaveBeenCalledTimes(2);
        expect(onSubmit.mock.calls[0][11]).not.toBe(onSubmit.mock.calls[1][11]);
        expect(screen.queryByText(serverMsg)).not.toBeInTheDocument();
        expect(document.querySelector('.vd-launch-progress__zones')).toBeNull();

        await act(async () => { submit2.resolve(true); await Promise.resolve(); });
    });
});
