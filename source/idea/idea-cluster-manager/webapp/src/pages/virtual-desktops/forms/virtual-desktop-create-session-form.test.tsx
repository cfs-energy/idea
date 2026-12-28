import React from 'react';
import {act, cleanup, render, screen, waitFor, within} from '@testing-library/react';
import {vi} from 'vitest';
import userEvent from '@testing-library/user-event';
import VirtualDesktopCreateSessionForm from './virtual-desktop-create-session-form';
import {initTestAppContext} from '../../../test-support';
import {AppContext} from '../../../common';
import {compareNeedPrices, cpuSizeLabel, softwareChoicesForNeed, stripTrailingArch} from '../desktop-sizes';

const size = (name: string, cpus: number, gib: number, opts: {arch?: string, gpu?: string, gpuMem?: number, level?: string, burstable?: boolean} = {}) => ({
    InstanceType: name,
    VCpuInfo: {DefaultVCpus: cpus},
    MemoryInfo: {SizeInMiB: gib * 1024},
    ProcessorInfo: {SupportedArchitectures: [opts.arch ?? 'x86_64']},
    BurstablePerformanceSupported: opts.burstable ?? false,
    GpuInfo: opts.gpu ? {Gpus: [{Manufacturer: 'NVIDIA', Name: opts.gpu, Count: 1, MemoryInfo: {SizeInMiB: opts.gpuMem ?? 24576}}]} : undefined,
    IdeaAvailability: opts.level ? {level: opts.level} : undefined,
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
    const form = React.createRef<VirtualDesktopCreateSessionForm>();
    render(<VirtualDesktopCreateSessionForm ref={form} projects={projects} maxRootVolumeMemory={500}
                                            onSubmit={() => Promise.resolve(true)} onDismiss={() => {}} {...props}/>);
    return {form, listSoftwareStacks, listAllowed, getProject, getUserProjects, getRates, clients};
}

const ONE = [{project_id: 'p1', title: 'One', description: 'First project'}];
const TWO = [{project_id: 'p1', title: 'One', description: 'First project'}, {project_id: 'p2', title: 'Two', description: 'Second project'}];

async function open(projects: any[], props: any = {}, sizes: any[] = [], rates: {[type: string]: number} = {}, stacks = STACKS) {
    const rendered = renderForm(projects, props, sizes, rates, stacks);
    await act(async () => rendered.form.current!.showModal());
    return rendered;
}

async function pickNeed(name: 'Runs on ARM' | 'Needs x64' | 'Needs a GPU') {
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

    it('asks only for Project first when there are multiple, hiding needs, software and machine until chosen', async () => {
        await open(TWO);
        expect(screen.getByRole('button', {name: /One/})).toBeInTheDocument();
        expect(screen.queryByRole('region', {name: 'What does your work need?'})).not.toBeInTheDocument();
        expect(screen.queryByRole('region', {name: 'Software'})).not.toBeInTheDocument();
        expect(screen.queryByRole('textbox', {name: 'Desktop name'})).not.toBeInTheDocument();
        expect(screen.getByText('Choose a project')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
    });

    it('auto-selects the only project without a Change button and opens straight to What does your work need?', async () => {
        const {listSoftwareStacks} = await open(ONE);
        await waitFor(() => expect(listSoftwareStacks).toHaveBeenCalledWith(expect.objectContaining({project_id: 'p1'})));
        expect(screen.getByText('One')).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Change project'})).not.toBeInTheDocument();
        expect(await screen.findByRole('region', {name: 'What does your work need?'})).toBeInTheDocument();
        expect(screen.getByText('Choose what your work needs')).toBeInTheDocument();
    });

    it('auto-settles Needs when only one architecture exists and says so in the ledger', async () => {
        const SIZES = [size('m7i.2xlarge', 8, 32)];
        const x64Only = [STACKS[1], STACKS[2]]; // Rocky 9 + Windows 2022 (only x64)
        await open(ONE, {}, SIZES, {'m7i.2xlarge': 0.42}, x64Only);
        expect(await screen.findByRole('region', {name: 'Software'})).toBeInTheDocument();
        expect(screen.getByText('x64')).toBeInTheDocument();
        expect(screen.getByText('Only option for this project')).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Change work need'})).not.toBeInTheDocument();
    });

    it('auto-settles sole need and sole software stack, landing on Machine with no preselected size', async () => {
        const SIZES = [size('m7i.2xlarge', 8, 32)];
        await open(ONE, {}, SIZES, {'m7i.2xlarge': 0.42}, [STACKS[1]]);
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.2xlarge']));
        expect(screen.queryByRole('button', {name: 'Change work need'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Change software'})).not.toBeInTheDocument();
        expect(screen.getByText('Only option for this project')).toBeInTheDocument();
        expect(chosen()).toBeUndefined();
        expect(screen.getByText('Choose a size')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
        await pickSize(/m7i\.2xlarge/);
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        expect(screen.getByText('$3.36')).toBeInTheDocument();
    });

    it('collapses answered questions into the ledger and lets the user reopen and keep or change them', async () => {
        await open(TWO, {}, [size('m7i.2xlarge', 8, 32)]);
        await userEvent.click(screen.getByRole('button', {name: /One/}));
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m7i\.2xlarge/);
        await waitFor(() => expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled());
        // reopen Needs and keep current
        await userEvent.click(screen.getByRole('button', {name: 'Change work need'}));
        expect(screen.getByText('Choose what your work needs')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
        await userEvent.click(screen.getByRole('button', {name: 'Keep current'}));
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        // reopen Software and keep current
        await userEvent.click(screen.getByRole('button', {name: 'Change software'}));
        expect(screen.getByRole('button', {name: 'Keep current'})).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Keep current'}));
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        // reopen Project and switch
        await userEvent.click(screen.getByRole('button', {name: 'Change project'}));
        await userEvent.click(screen.getByRole('button', {name: /Two/}));
        expect(screen.getByText('Two')).toBeInTheDocument();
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
        expect(screen.getByText(/min 100 GiB/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Adjust'}));
        await userEvent.click(screen.getByRole('button', {name: 'Network and session'}));
        expect(screen.getByRole('textbox', {name: 'Network subnet'})).toBeInTheDocument();
        expect(screen.getByText(/required for Windows/)).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Session type'})).not.toBeInTheDocument();
        expect(screen.queryByRole('switch', {name: /Use any EC2 instance type/})).not.toBeInTheDocument();
    });
});

describe('What does your work need? step', () => {
    afterEach(() => vi.restoreAllMocks());

    it('shows three answers in ARM-first order with nothing preselected, live computed same-size comparison, and honest Not sure help', async () => {
        const sizes = [
            size('t3.large', 2, 8, {burstable: true}),
            size('m8g.large', 2, 8, {arch: 'arm64'}),
            size('m8g.xlarge', 4, 16, {arch: 'arm64'}),
            size('m8i.large', 2, 8),
            size('m8i.xlarge', 4, 16),
            size('g4dn.xlarge', 4, 16, {gpu: 'T4', gpuMem: 16384}),
        ];
        const rates = {'t3.large': 0.08, 'm8g.large': 0.09, 'm8g.xlarge': 0.16, 'm8i.large': 0.11, 'm8i.xlarge': 0.24, 'g4dn.xlarge': 0.53};
        await open(ONE, {}, sizes, rates, STACKS);
        const step = await screen.findByRole('region', {name: 'What does your work need?'});
        const buttons = within(step).getAllByRole('button');
        expect(buttons.map(b => b.textContent)).toEqual([
            expect.stringMatching(/^Runs on ARM/),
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
        expect(within(buttons[2]).getByText('$0.53/h')).toBeInTheDocument();
        expect(within(step).getByText('Not sure? Pick x64. Software built for Intel or AMD will not run on ARM.')).toBeInTheDocument();
    });

    it('hides unavailable answers (two-answer project) and omits ARM warning when ARM is absent', async () => {
        const sizes = [size('m8i.xlarge', 4, 16), size('g4dn.xlarge', 4, 16, {gpu: 'T4', gpuMem: 16384})];
        const rates = {'m8i.xlarge': 0.21, 'g4dn.xlarge': 0.53};
        await open(ONE, {}, sizes, rates, [STACKS[1], STACKS[3]]);
        const step = await screen.findByRole('region', {name: 'What does your work need?'});
        const buttons = within(step).getAllByRole('button');
        expect(buttons).toHaveLength(2);
        expect(within(step).queryByRole('button', {name: /Runs on ARM/})).not.toBeInTheDocument();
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
        await pickNeed('Runs on ARM');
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
        await rename('cfd-arm-box');
        await userEvent.click(screen.getByRole('button', {name: 'Adjust'}));
        const storage = screen.getByRole('textbox', {name: 'Storage (GiB)'});
        await userEvent.clear(storage);
        await userEvent.type(storage, '150');
        // Change work need to ARM -> keeps Ubuntu 24.04, typed minimums, custom name, and storage 150
        await userEvent.click(screen.getByRole('button', {name: 'Change work need'}));
        await pickNeed('Runs on ARM');
        await waitFor(() => expect(chosen()).toBe('m8g.2xlarge'));
        expect(screen.getByRole('region', {name: 'Machine'})).toBeInTheDocument();
        expect(screen.getByText('Ubuntu 24.04')).toBeInTheDocument();
        expect(screen.getByRole('textbox', {name: 'Min vCPU'})).toHaveValue('8');
        expect(screen.getByRole('textbox', {name: /^Min memory/})).toHaveValue('32');
        expect(screen.getByRole('textbox', {name: 'Desktop name'})).toHaveValue('cfd-arm-box');
        expect(screen.getByRole('textbox', {name: 'Storage (GiB)'})).toHaveValue('150');
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith('cfd-arm-box', '', 'p1', 'ubuntu2404', 'ss-u24-arm64', 'VIRTUAL', 'm8g.2xlarge', 150, false, '', false);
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
        await rename('kept-name');
        await userEvent.click(screen.getByRole('button', {name: 'Adjust'}));
        const storage = screen.getByRole('textbox', {name: 'Storage (GiB)'});
        await userEvent.clear(storage);
        await userEvent.type(storage, '180');
        // Windows doesn't exist on ARM -> opens Software, then picking Rocky Linux 9 keeps all edits
        await userEvent.click(screen.getByRole('button', {name: 'Change work need'}));
        await pickNeed('Runs on ARM');
        expect(await screen.findByRole('region', {name: 'Software'})).toBeInTheDocument();
        await pickStack(/^Rocky Linux 9$/);
        await waitFor(() => expect(chosen()).toBe('m8g.2xlarge'));
        expect(screen.getByRole('textbox', {name: 'Min vCPU'})).toHaveValue('8');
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
        // Click 1: Runs on ARM
        await pickNeed('Runs on ARM');
        // Click 2: Ubuntu 24.04
        await pickStack(/^Ubuntu 24\.04$/);
        // Click 3: Everyday size
        await pickSize(/Everyday/);
        // Click 4: Launch desktop
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith(expect.any(String), '', 'p1', 'ubuntu2404', 'ss-u24-arm64', 'VIRTUAL', 'm8g.2xlarge', 30, false, '', false);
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
        expect(onSubmit).toHaveBeenCalledWith(expect.any(String), '', 'p1', 'rocky9', 's-gpu', 'VIRTUAL', 'g6.2xlarge', 60, false, '', false);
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
        // before picking a size, auto-name shows without size
        await waitFor(() => expect(screen.getByRole('textbox', {name: 'Desktop name'})).toHaveValue('alex-rocky9'));
        await pickSize(/m7i\.xlarge/);
        expect(screen.getByRole('textbox', {name: 'Desktop name'})).toHaveValue('alex-rocky9-m7i.xlarge');
        await userEvent.click(screen.getByRole('button', {name: 'Adjust'}));
        await userEvent.click(screen.getByRole('button', {name: 'Network and session'}));
        await userEvent.click(screen.getByRole('switch', {name: /Use any EC2 instance type/}));
        expect(screen.getByRole('textbox', {name: 'EC2 instance type'})).toBeInTheDocument();
    });

    it('uses a separate draft for User, never commits on blur, discards draft on Keep, and submits the loaded person', async () => {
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
        await userEvent.click(screen.getByRole('button', {name: 'Change user'}));
        const reopenInput = screen.getByRole('combobox', {name: 'User'});
        await userEvent.clear(reopenInput);
        await userEvent.type(reopenInput, 'smi');
        await userEvent.click(screen.getByRole('button', {name: 'Keep alex'}));
        expect(getUserProjects).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled());
        await userEvent.click(screen.getByRole('button', {name: 'Launch desktop'}));
        expect(onSubmit).toHaveBeenCalledWith(expect.any(String), 'alex', 'p1', 'rocky9', 's-lin', 'VIRTUAL', 'm7i.xlarge', 40, false, '', false);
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
        expect(nameField()).toHaveValue('demo-rocky9');
        expect(screen.getByText('Choose a size')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
        await pickSize(/m7i\.xlarge/);
        expect(nameField()).toHaveValue('demo-rocky9-m7i.xlarge');
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeEnabled();
        await userEvent.type(screen.getByRole('textbox', {name: 'Min vCPU'}), '8');
        expect(nameField()).toHaveValue('demo-rocky9-m7i.2xlarge');
    });

    it('is never changed once the person has typed in it, even when they clear it', async () => {
        await open(ONE, {}, SIZES);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m7i\.2xlarge/);
        await rename('wing$');
        expect(screen.getAllByText('Use 1 to 64 letters, digits, spaces, dots, underscores or hyphens.')).toHaveLength(2);
        await rename('wing');
        await pickSize(/m7i\.xlarge/);
        expect(nameField()).toHaveValue('wing');
        await userEvent.clear(nameField());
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
        await userEvent.click(screen.getByRole('button', {name: 'Adjust'}));
        const hib = screen.getByRole('switch', {name: /^Hibernate/});
        await userEvent.click(hib);
        await waitFor(() => expect(listAllowed).toHaveBeenCalledWith(expect.objectContaining({hibernation_support: true})));
        expect(chosen()).toBe('m7i.2xlarge');
        // turn off, pick m7i.xlarge (not offered with hibernation), turn on -> clears & announces
        await userEvent.click(hib);
        await waitFor(() => expect(chosen()).toBe('m7i.2xlarge'));
        await pickSize(/m7i\.xlarge/);
        await userEvent.click(hib);
        await waitFor(() => expect(chosen()).toBeUndefined());
        expect(screen.getByText(/m7i\.xlarge is not available with hibernation; choose another size\./)).toBeInTheDocument();
    });

    it('follows storage minimum up and down until edited, then never drops below minimum', async () => {
        const sizes = [size('m7i.xlarge', 4, 16), size('m7i.4xlarge', 16, 64), size('m7i.8xlarge', 32, 128)];
        await open(ONE, {}, sizes);
        await pickNeed('Needs x64');
        await pickStack(/^Rocky 9\b.*General/);
        await pickSize(/m7i\.4xlarge/);
        await userEvent.click(screen.getByRole('button', {name: 'Adjust'}));
        const storage = screen.getByRole('textbox', {name: 'Storage (GiB)'});
        const hib = screen.getByRole('switch', {name: /^Hibernate/});
        expect(storage).toHaveValue('40');
        await userEvent.click(hib);
        await waitFor(() => expect(storage).toHaveValue('124'));
        await pickSize(/m7i\.xlarge/);
        expect(storage).toHaveValue('61');
        await userEvent.click(hib);
        await waitFor(() => expect(storage).toHaveValue('40'));
        await userEvent.clear(storage);
        await userEvent.type(storage, '150');
        await pickSize(/m7i\.4xlarge/);
        await userEvent.click(hib);
        await waitFor(() => expect(storage).toHaveValue('150'));
        await pickSize(/m7i\.8xlarge/);
        expect(storage).toHaveValue('207');
        await userEvent.click(hib);
        await waitFor(() => expect(storage).toHaveValue('207'));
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
        await userEvent.click(screen.getByRole('button', {name: 'Change project'}));
        await userEvent.click(screen.getByRole('button', {name: /Two/}));
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.xlarge']));
        // Resolve/reject stale Project 1 prefetches -> must NOT leak errors or corrupt Project 2 state
        await act(async () => {
            p1PrefetchArm.resolve({listing: [size('m8g.xlarge', 4, 16, {arch: 'arm64'})]});
            p1PrefetchX64.reject(new Error('stale failure'));
        });
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByText('Two')).toBeInTheDocument();
        // Also verify retired size load error on project change (Needs x64 was evicted when its prefetch rejected)
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockReturnValue(p1Sizes.promise as any);
        await userEvent.click(screen.getByRole('button', {name: 'Change project'}));
        await userEvent.click(screen.getByRole('button', {name: /One/}));
        await pickNeed('Needs x64');
        expect(screen.getByRole('status', {name: 'Loading desktop sizes'})).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: 'Change project'}));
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
        expect(onSubmit).toHaveBeenCalledWith('wing-viz', '', 'p1', 'rocky9', 's-lin', 'VIRTUAL', 'm7i.large', 40, false, '', false);
        const panel = screen.getByRole('complementary', {name: 'New desktop'});
        expect(within(panel).getByRole('alert')).toHaveTextContent('The project budget is used up.');
    });

    it('says what is happening during the slow submit and blocks a second one', async () => {
        let answer: (value: boolean) => void = () => {};
        const onSubmit = vi.fn(() => new Promise<boolean>(resolve => {answer = resolve;}));
        const {form} = await open(ONE, {onSubmit});
        vi.spyOn(form.current!, 'validate').mockReturnValue({});
        await act(async () => {form.current!.handleSubmit();});
        expect(screen.getByText('Requesting your desktop. This can take up to a minute.')).toBeInTheDocument();
        await act(async () => {form.current!.handleSubmit();});
        expect(onSubmit).toHaveBeenCalledTimes(1);
        await act(async () => answer(true));
        expect(screen.queryByText('Requesting your desktop. This can take up to a minute.')).not.toBeInTheDocument();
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
