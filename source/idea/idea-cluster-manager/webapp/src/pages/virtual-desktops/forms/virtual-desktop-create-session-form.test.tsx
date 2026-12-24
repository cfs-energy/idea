import React from 'react';
import {act, cleanup, render, screen, waitFor, within} from '@testing-library/react';
import {vi} from 'vitest';
import userEvent from '@testing-library/user-event';
import VirtualDesktopCreateSessionForm from './virtual-desktop-create-session-form';
import {initTestAppContext} from '../../../test-support';
import {AppContext} from '../../../common';

const size = (name: string, cpus: number, gib: number, opts: {arch?: string, gpu?: string, level?: string} = {}) => ({
    InstanceType: name,
    VCpuInfo: {DefaultVCpus: cpus},
    MemoryInfo: {SizeInMiB: gib * 1024},
    ProcessorInfo: {SupportedArchitectures: [opts.arch ?? 'x86_64']},
    GpuInfo: opts.gpu ? {Gpus: [{Manufacturer: 'NVIDIA', Name: opts.gpu, Count: 1, MemoryInfo: {SizeInMiB: 24576}}]} : undefined,
    IdeaAvailability: opts.level ? {level: opts.level} : undefined,
});

const STACKS = [
    {stack_id: 's-lin', base_os: 'rocky9', enabled: true, description: 'Rocky 9', name: 'rocky9', architecture: 'x86_64', gpu: 'NO_GPU'},
    {stack_id: 's-win', base_os: 'windows2022', enabled: true, description: 'Windows 2022', name: 'win2022', architecture: 'x86_64', gpu: 'NO_GPU'},
    {stack_id: 's-gpu', base_os: 'rocky9', enabled: true, description: 'Rocky 9 NVIDIA', name: 'rocky9-nvidia', architecture: 'x86_64', gpu: 'NVIDIA'},
];

function renderForm(projects: any[], props: any = {}, sizes: any[] = [], rates: {[type: string]: number} = {}) {
    const context = initTestAppContext();
    const clients = context.client();
    vi.spyOn(clients.auth(), 'listUsersInGroup').mockResolvedValue({listing: []} as any);
    vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: ['rocky9', 'windows2022']} as any);
    const listSoftwareStacks = vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockResolvedValue({listing: STACKS} as any);
    // as the server does: a stack offers sizes with its kind of GPU, or none with a GPU
    const listAllowed = vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockImplementation(({software_stack}: any) =>
        Promise.resolve({listing: sizes.filter(t => !!t.GpuInfo === (software_stack.gpu !== 'NO_GPU'))} as any));
    const getProject = vi.spyOn(clients.projects(), 'getProject').mockRejectedValue({errorCode: 'UNAUTHORIZED_ACCESS'});
    const getRates = vi.spyOn(clients.myCosts(), 'getInstanceTypeRates').mockResolvedValue({currency: 'USD', rates});
    const form = React.createRef<VirtualDesktopCreateSessionForm>();
    render(<VirtualDesktopCreateSessionForm ref={form} projects={projects} maxRootVolumeMemory={500}
                                            onSubmit={() => Promise.resolve(true)} onDismiss={() => {}} {...props}/>);
    return {form, listSoftwareStacks, listAllowed, getProject, getRates, clients};
}

const ONE = [{project_id: 'p1', title: 'One'}];
const TWO = [{project_id: 'p1', title: 'One'}, {project_id: 'p2', title: 'Two'}];

async function open(projects: any[], props: any = {}, sizes: any[] = [], rates: {[type: string]: number} = {}) {
    const rendered = renderForm(projects, props, sizes, rates);
    await act(async () => rendered.form.current!.showModal());
    return rendered;
}

/** Opens a select by its label and picks the option. */
async function choose(label: string, option: string) {
    await userEvent.click(screen.getByRole('button', {name: label}));
    await userEvent.click(await screen.findByRole('option', {name: new RegExp(option)}));
}

/** The empty label shows inside the open list of the field. */
async function emptyLabelOf(label: string): Promise<string> {
    await userEvent.click(screen.getByRole('button', {name: label}));
    const text = screen.getByRole('listbox').textContent ?? '';
    await userEvent.keyboard('{Escape}');
    return text;
}

async function toSizes(os: string, stack: string) {
    await waitFor(() => expect(screen.getByRole('button', {name: 'Operating system'})).toBeEnabled());
    await choose('Operating system', os);
    await choose('Software stack', stack);
}

const radios = (group: string) => within(screen.getByRole('radiogroup', {name: group})).getAllByRole('radio') as HTMLInputElement[];
const sizeNames = () => radios('Desktop size').map(r => r.value);
/** The person types a name of their own. */
async function rename(name: string) {
    const field = screen.getByRole('textbox', {name: 'Desktop name'});
    await userEvent.clear(field);
    await userEvent.type(field, name);
}
/** The full list behind "Show all instance types", opened. */
async function allTypes(): Promise<string[]> {
    const toggle = await screen.findByRole('button', {name: /Show all instance types/});
    if (toggle.getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle);
    return radios('Instance type').map(r => r.value);
}

describe('launch panel', () => {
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

    it('picks the only project and loads what it offers', async () => {
        const {listSoftwareStacks} = await open(ONE);
        await waitFor(() => expect(listSoftwareStacks).toHaveBeenCalledWith(expect.objectContaining({project_id: 'p1'})));
        expect(screen.getByRole('button', {name: 'Project'})).toHaveTextContent('One');
    });

    it('tells someone with no project what to do', async () => {
        await open([]);
        expect(await emptyLabelOf('Project')).toContain("You aren't in a project yet. Ask your administrator to add you.");
    });

    it('asks for the project before the operating system', async () => {
        await open(TWO);
        expect(await emptyLabelOf('Operating system')).toContain('Choose a project first.');
    });

    it('says when the projects themselves could not be loaded', async () => {
        await open([], {projectsLoadFailed: true});
        expect(screen.getByRole('alert')).toHaveTextContent('Your projects could not be loaded. Close this form and try again.');
    });

    it('does not call a failed request an empty list', async () => {
        const {clients, form} = renderForm(ONE);
        vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockRejectedValue({errorCode: 'GENERAL_ERROR'});
        await act(async () => form.current!.showModal());
        expect(await screen.findByText('The operating systems could not be loaded. Close this form and try again.')).toBeInTheDocument();
    });

    it('keeps Launch off until the form can succeed, and says what is missing first', async () => {
        await open(TWO);
        await rename('my$desk');
        // in form order, and Launch cannot be pressed into a failure
        expect(screen.getByRole('button', {name: 'Launch my$desk'})).toBeDisabled();
        expect(screen.getByText('Choose a project')).toBeInTheDocument();
    });

    it('offers no subnet until advanced options are shown', async () => {
        await open(TWO);
        expect(screen.queryByRole('textbox', {name: 'Network subnet'})).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('switch', {name: 'Show advanced options'}));
        expect(screen.getByRole('textbox', {name: 'Network subnet'})).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Session type'})).toBeInTheDocument();
        expect(screen.queryByRole('switch', {name: /Custom Instance Types/})).not.toBeInTheDocument();
    });
});

describe('desktop name', () => {
    afterEach(() => vi.restoreAllMocks());
    const nameField = () => screen.getByRole('textbox', {name: 'Desktop name'});
    const SIZES = [size('m7i.xlarge', 4, 16), size('m7i.2xlarge', 8, 32)];
    const me = () => vi.spyOn(AppContext.get().auth(), 'getUsername').mockReturnValue('demo');

    it('fills itself in from the username, system and size, and follows each pick', async () => {
        const {form} = renderForm(ONE, {}, SIZES);
        me();
        await act(async () => form.current!.showModal());
        expect(nameField()).toHaveValue('');
        expect(screen.getByText('Filled in from your username, system and size. Type to use your own.')).toBeInTheDocument();
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(nameField()).toHaveValue('demo-rocky9-m7i.2xlarge'));
        await userEvent.click(screen.getByRole('radio', {name: /m7i\.xlarge/}));
        expect(nameField()).toHaveValue('demo-rocky9-m7i.xlarge');
        expect(screen.getByRole('button', {name: 'Launch demo-rocky9-m7i.xlarge'})).toBeEnabled();
        await userEvent.type(screen.getByRole('textbox', {name: 'Min vCPU'}), '8');
        expect(nameField()).toHaveValue('demo-rocky9-m7i.2xlarge');
    });

    it('is never changed once the person has typed in it, even when they clear it', async () => {
        await open(ONE, {}, SIZES);
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(sizeNames()).toHaveLength(2));
        await rename('wing$');
        // the field's hint and the footer both say the rule
        expect(screen.getAllByText('Use 1 to 64 letters, digits, spaces, dots, underscores or hyphens.')).toHaveLength(2);
        await rename('wing');
        await userEvent.click(screen.getByRole('radio', {name: /m7i\.xlarge/}));
        expect(nameField()).toHaveValue('wing');
        await userEvent.clear(nameField());
        await userEvent.click(screen.getByRole('radio', {name: /m7i\.2xlarge/}));
        expect(nameField()).toHaveValue('');
        expect(screen.getByText('Name the desktop')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Launch desktop'})).toBeDisabled();
    });

    it('adds a number rather than repeat a name the person already uses', async () => {
        const {form} = renderForm(ONE, {takenNames: ['demo-rocky9-m7i.2xlarge', 'demo-rocky9-m7i.2xlarge-2']}, SIZES);
        me();
        await act(async () => form.current!.showModal());
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(nameField()).toHaveValue('demo-rocky9-m7i.2xlarge-3'));
    });

    it('uses the chosen person for an administrator, and never outgrows the limit', () => {
        initTestAppContext();
        const form = new VirtualDesktopCreateSessionForm({isAdminView: true, maxRootVolumeMemory: 500, onSubmit: () => Promise.resolve(true), onDismiss: () => {}});
        const values = {...form.initialValues(), user_name: 'alex', base_os: 'rocky9', instance_type: 'm7i.xlarge'};
        expect(form.automaticName(values)).toBe('alex-rocky9-m7i.xlarge');
        expect(form.automaticName({...values, instance_type: 'x'.repeat(80)})).toHaveLength(64);
    });
});

describe('launch panel sizes', () => {
    afterEach(() => vi.restoreAllMocks());

    it('folds the allowed list into plain sizes and keeps every type one disclosure away', async () => {
        const sizes = [size('m7i.xlarge', 4, 16, {level: 'available'}), size('c7i.xlarge', 4, 8), size('r7i.xlarge', 4, 32), size('m7i.2xlarge', 8, 32),
            size('g6.xlarge', 4, 16, {gpu: 'L4'})];
        const {listAllowed, getRates} = await open(ONE, {}, sizes);
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(listAllowed).toHaveBeenCalledWith({hibernation_support: false, software_stack: expect.objectContaining({stack_id: 's-lin'})}));
        expect(getRates).toHaveBeenCalledWith({instance_types: sizes.slice(0, 4).map(t => t.InstanceType), base_os: 'rocky9'});
        // one size per vCPU count, no GPU for a stack without one, 4 GiB per vCPU preferred
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.xlarge', 'm7i.2xlarge']));
        expect(radios('Desktop size').map(r => r.closest('label')!.textContent)).toEqual([expect.stringMatching(/^Small/), expect.stringMatching(/^Medium/)]);
        expect((await allTypes()).sort()).toEqual(['c7i.xlarge', 'm7i.2xlarge', 'm7i.xlarge']);
        await userEvent.click(screen.getByRole('button', {name: 'Memory'}));
        expect(radios('Instance type').map(r => r.value)).toEqual(['r7i.xlarge']);
        expect(within(screen.getByRole('group', {name: 'Size family'})).queryByRole('button', {name: 'GPU'})).not.toBeInTheDocument();
        expect(screen.getByText((_, node) => node?.textContent === '4 types allowed for this stack' && node.classList.contains('vd-launch__note'))).toBeInTheDocument();
    });

    it('reads sizes and prices before a stack is picked, each once', async () => {
        const sizes = [size('m7i.xlarge', 4, 16), size('c7i.xlarge', 4, 8)];
        const {listAllowed, getRates} = await open(ONE, {}, sizes, {'m7i.xlarge': 0.2});
        // the panel opening reads one stack per OS family, and each family's prices
        await waitFor(() => expect(getRates).toHaveBeenCalledTimes(2));
        expect(getRates.mock.calls.map(([request]) => request.base_os).sort()).toEqual(['rocky9', 'windows2022']);
        await choose('Operating system', 'Rocky');
        await waitFor(() => expect(listAllowed).toHaveBeenCalledTimes(3));
        await choose('Software stack', '^Rocky 9rocky9$');
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.xlarge']));
        expect(screen.getAllByText('$0.20/h').length).toBeGreaterThan(0);
        // picking the stack asked for nothing new, not even the size that has no price
        expect(listAllowed).toHaveBeenCalledTimes(3);
        expect(getRates).toHaveBeenCalledTimes(2);
    });

    it('asks again for sizes that failed to load early, and says nothing until the stack is picked', async () => {
        const {listAllowed, form, clients} = renderForm(ONE, {}, [size('m7i.xlarge', 4, 16)]);
        listAllowed.mockRejectedValue(new Error('Service Unavailable'));
        await act(async () => form.current!.showModal());
        await waitFor(() => expect(screen.getByRole('button', {name: 'Operating system'})).toBeEnabled());
        await choose('Operating system', 'Rocky');
        expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockResolvedValue({listing: [size('m7i.xlarge', 4, 16)]} as any);
        await choose('Software stack', '^Rocky 9rocky9$');
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.xlarge']));
    });

    it('preselects the cheapest GPU size that can start', async () => {
        const sizes = [size('g6.xlarge', 4, 16, {gpu: 'L4', level: 'unavailable'}), size('g6.2xlarge', 8, 32, {gpu: 'L4', level: 'available'}),
            size('g6.4xlarge', 16, 64, {gpu: 'L4', level: 'limited'}), size('m7i.large', 2, 8)];
        await open(ONE, {}, sizes, {'g6.xlarge': 0.8, 'g6.2xlarge': 0.98, 'g6.4xlarge': 1.32});
        await toSizes('Rocky', 'Rocky 9 NVIDIA');
        await waitFor(() => expect(sizeNames()).toEqual(['g6.xlarge', 'g6.2xlarge', 'g6.4xlarge']));
        const medium = radios('Desktop size')[1];
        expect(medium).toBeChecked();
        expect(screen.queryByText('Recommended')).not.toBeInTheDocument();
        expect(screen.getByText('$7.84')).toBeInTheDocument();
    });

    it('leaves one-vCPU sizes to the full list, and names the type on every size', async () => {
        const sizes = [size('m8g.medium', 1, 4, {arch: 'arm64'}), size('m8g.large', 2, 8, {arch: 'arm64'}), size('m8g.xlarge', 4, 16, {arch: 'arm64', level: 'available'})];
        await open(ONE, {}, sizes, {'m8g.medium': 0.045, 'm8g.large': 0.09, 'm8g.xlarge': 0.18});
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(sizeNames()).toEqual(['m8g.large', 'm8g.xlarge']));
        for (const radio of radios('Desktop size')) expect(radio.closest('label')).toHaveTextContent(radio.value);
        expect(screen.queryByText(/Runs on/)).not.toBeInTheDocument();
        // availability shows only as a warning, so one card never reads as the odd one out
        expect(screen.queryByText('available')).not.toBeInTheDocument();
        expect(await allTypes()).toContain('m8g.medium');
    });

    const LADDER = [size('m7i.medium', 1, 4), size('m7i.large', 2, 8), size('m7i.xlarge', 4, 16), size('m7i.2xlarge', 8, 32), size('z1d.3xlarge', 12, 96),
        size('m7i.4xlarge', 16, 64), size('m7i.8xlarge', 32, 128), size('m7i.12xlarge', 48, 192), size('m7i.16xlarge', 64, 256)];

    it('preselects 16 vCPU, with two steps below it and one above', async () => {
        await open(ONE, {}, LADDER, Object.fromEntries(LADDER.map((t, i) => [t.InstanceType, i + 1])));
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(sizeNames()).toEqual(['m7i.xlarge', 'm7i.2xlarge', 'm7i.4xlarge', 'm7i.8xlarge']));
        expect(radios('Desktop size')[2]).toBeChecked();
    });

    const WITH_GPU = [...LADDER, size('g4dn.xlarge', 4, 16, {gpu: 'T4'}), size('g6.xlarge', 4, 16, {gpu: 'L4', level: 'unavailable'}), size('g6.2xlarge', 8, 32, {gpu: 'L4'}), size('g6.8xlarge', 32, 128, {gpu: 'L4'})];
    const RATES = {...Object.fromEntries(LADDER.map((t, i) => [t.InstanceType, i + 1])), 'z1d.3xlarge': 5.5, 'g4dn.xlarge': 0.5, 'g6.xlarge': 0.8, 'g6.2xlarge': 0.98, 'g6.8xlarge': 2};
    const chosen = () => radios('Desktop size').find(radio => radio.checked)?.value;

    it('finds and selects the cheapest size with the vCPU and memory asked for', async () => {
        const onSubmit = vi.fn().mockResolvedValue(true);
        await open(ONE, {onSubmit}, WITH_GPU, RATES);
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(chosen()).toBe('m7i.4xlarge'));
        await rename('desk');
        const cpu = screen.getByRole('textbox', {name: 'Min vCPU'}), memory = screen.getByRole('textbox', {name: /^Min memory/});
        await userEvent.type(memory, '64');
        // from every family
        expect(sizeNames()).toEqual(['z1d.3xlarge', 'm7i.4xlarge', 'm7i.8xlarge', 'm7i.12xlarge']);
        expect(chosen()).toBe('z1d.3xlarge');
        await userEvent.click(screen.getByRole('button', {name: 'Show 1 more'}));
        expect(sizeNames()).toContain('m7i.16xlarge');
        await userEvent.type(cpu, '32{Enter}');
        expect(chosen()).toBe('m7i.8xlarge');
        // the form is ready to launch, and Enter in the search does not launch it
        expect(screen.getByRole('button', {name: 'Launch desk'})).toBeEnabled();
        expect(onSubmit).not.toHaveBeenCalled();
        await userEvent.type(cpu, '0');
        expect(screen.getByText(/No size for this stack has all of that/)).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Launch desk'})).toBeDisabled();
        await userEvent.clear(cpu);
        await userEvent.clear(memory);
        expect(chosen()).toBe('m7i.4xlarge');
    });

    it('finds a size by its GPU on a GPU stack', async () => {
        await open(ONE, {}, WITH_GPU, RATES);
        await toSizes('Rocky', 'Rocky 9 NVIDIA');
        await waitFor(() => expect(chosen()).toBe('g4dn.xlarge'));
        await choose('GPU', '^NVIDIA L4$');
        // the unavailable one is listed last and never picked for them
        expect(sizeNames()).toEqual(['g6.2xlarge', 'g6.8xlarge', 'g6.xlarge']);
        expect(chosen()).toBe('g6.2xlarge');
        await userEvent.type(screen.getByRole('textbox', {name: 'Min vCPU'}), '16');
        expect(sizeNames()).toEqual(['g6.8xlarge']);
        await choose('GPU', '^Any GPU$');
        await userEvent.clear(screen.getByRole('textbox', {name: 'Min vCPU'}));
        expect(chosen()).toBe('g4dn.xlarge');
    });

    it('asks nothing about GPUs on a stack without one, and lists every type cheapest first', async () => {
        await open(ONE, {}, WITH_GPU, RATES);
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(chosen()).toBe('m7i.4xlarge'));
        expect(screen.queryByRole('button', {name: 'GPU'})).not.toBeInTheDocument();
        const all = await allTypes();
        expect(all.slice(0, 3)).toEqual(['m7i.medium', 'm7i.large', 'm7i.xlarge']);
        expect(all.filter(type => type.startsWith('g'))).toEqual([]);
    });

    it('preselects the next size down while 16 vCPU is scarce', async () => {
        await open(ONE, {}, LADDER.map(t => t.InstanceType === 'm7i.4xlarge' ? size('m7i.4xlarge', 16, 64, {level: 'limited'}) : t));
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(radios('Desktop size').find(radio => radio.checked)?.value).toBe('m7i.2xlarge'));
    });

    it('shows Hibernate only for a system that can hibernate', async () => {
        await open(ONE, {}, LADDER);
        expect(screen.queryByRole('switch', {name: /^Hibernate/})).not.toBeInTheDocument();
        await toSizes('Rocky', '^Rocky 9rocky9$');
        expect(await screen.findByRole('switch', {name: /^Hibernate/})).toBeEnabled();
        cleanup();
        const {clients, form} = renderForm(ONE, {}, LADDER);
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: ['rocky10']} as any);
        vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockResolvedValue({listing: [{...STACKS[0], stack_id: 's-r10', base_os: 'rocky10', description: 'Rocky 10', name: 'rocky10'}]} as any);
        await act(async () => form.current!.showModal());
        await toSizes('Rocky', 'Rocky 10');
        await waitFor(() => expect(sizeNames()).toHaveLength(4));
        expect(screen.queryByRole('switch', {name: /^Hibernate/})).not.toBeInTheDocument();
    });

    it('hides Graviton sizes when the stack is Windows', async () => {
        const sizes = [size('m7i.large', 2, 8), size('m7a.large', 2, 8), size('m7g.large', 2, 8, {arch: 'arm64'})];
        await open(ONE, {}, sizes);
        await toSizes('Windows', 'Windows 2022');
        await waitFor(() => expect(sizeNames()).toHaveLength(1));
        expect((await allTypes()).sort()).toEqual(['m7a.large', 'm7i.large']);
        expect(screen.getByText((_, node) => node?.textContent === '2 types allowed for this stack · Graviton types are hidden on Windows' && node.classList.contains('vd-launch__note'))).toBeInTheDocument();
    });

    it('keeps Graviton sizes for a Linux stack', async () => {
        await open(ONE, {}, [size('m7i.large', 2, 8), size('m7g.large', 2, 8, {arch: 'arm64'})]);
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(sizeNames()).toHaveLength(1));
        expect((await allTypes()).sort()).toEqual(['m7g.large', 'm7i.large']);
    });

    it('lets a family deny beat the allowed list', async () => {
        const sizes = [size('g4dn.xlarge', 4, 16, {gpu: 'T4'}), size('g6.xlarge', 4, 16, {gpu: 'L4'}), size('m7i.large', 2, 8)];
        await open(ONE, {deniedInstanceTypes: ['g4dn', 'm7i.large']}, sizes);
        await toSizes('Rocky', 'Rocky 9 NVIDIA');
        await waitFor(() => expect(sizeNames()).toEqual(['g6.xlarge']));
        expect(await allTypes()).toEqual(['g6.xlarge']);
        expect(screen.queryByText('g4dn.xlarge')).not.toBeInTheDocument();
        expect(screen.getByText((_, node) => !!node?.classList.contains('vd-launch__note') && /^1 type allowed for this stack/.test(node.textContent ?? ''))).toBeInTheDocument();
    });

    it('prices from list rates and falls back to recorded ones', async () => {
        const costs = {currency: 'USD', bySession: new Map(), rates: new Map([['m7i.2xlarge', 0.5]])};
        await open(ONE, {costs}, [size('m7i.large', 2, 8), size('m7i.2xlarge', 8, 32)], {'m7i.large': 2.24});
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await waitFor(() => expect(screen.getAllByText('$2.24/h')[0]).toBeVisible());
        expect(screen.getAllByText('$0.50/h')[0]).toBeVisible();
        // the most vCPUs up to 16
        expect(radios('Desktop size')[1]).toBeChecked();
        expect(screen.getByText('$4.00')).toBeInTheDocument();
        expect(screen.queryByText(/prices aren't available/)).not.toBeInTheDocument();
    });

    it('says once that prices are unknown, with no estimate and no per-size line', async () => {
        await open(ONE, {}, [size('m7i.large', 2, 8), size('m7i.2xlarge', 8, 32)]);
        await toSizes('Rocky', '^Rocky 9rocky9$');
        expect(await screen.findByText("Hourly prices aren't available on this cluster yet.")).toBeInTheDocument();
        expect(screen.queryByText(/No price/)).not.toBeInTheDocument();
        expect(screen.queryByText(/About a workday/)).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: /^Launch/})).toBeEnabled();
    });

    it('offers a like-for-like size when the chosen one is unavailable', async () => {
        await open(ONE, {}, [size('m7i.large', 2, 8, {level: 'unavailable'}), size('m7a.large', 2, 8, {level: 'available'})]);
        await toSizes('Rocky', '^Rocky 9rocky9$');
        await allTypes();
        await userEvent.click(await screen.findByRole('radio', {name: /m7i\.large/}));
        await userEvent.click(screen.getByRole('button', {name: 'Switch to m7a.large'}));
        expect(within(screen.getByRole('radiogroup', {name: 'Instance type'})).getByRole('radio', {name: /m7a\.large/})).toBeChecked();
    });

    it('shows the project budget left', async () => {
        const {getProject, form} = renderForm(ONE);
        getProject.mockResolvedValue({project: {project_id: 'p1', enable_budgets: true, budget: {budget_limit: {amount: 5000}, actual_spend: {amount: 1820}}}} as any);
        await act(async () => form.current!.showModal());
        expect(await screen.findByTestId('launch-budget')).toHaveTextContent('$3,180 of $5,000 left');
    });
});

describe('launch panel submit', () => {
    afterEach(() => vi.restoreAllMocks());

    it('shows a submit error in the panel and keeps it open', async () => {
        const form = React.createRef<VirtualDesktopCreateSessionForm>();
        const onSubmit = vi.fn(() => {
            form.current!.setError('INVALID_PARAMS', 'The project budget is used up.');
            return Promise.resolve(false);
        });
        const context = initTestAppContext();
        const clients = context.client();
        vi.spyOn(clients.virtualDesktopUtils(), 'listSupportedOS').mockResolvedValue({listing: ['rocky9']} as any);
        vi.spyOn(clients.virtualDesktop(), 'listSoftwareStacks').mockResolvedValue({listing: STACKS} as any);
        vi.spyOn(clients.virtualDesktopUtils(), 'listAllowedInstanceTypes').mockResolvedValue({listing: [size('m7i.large', 2, 8)]} as any);
        vi.spyOn(clients.projects(), 'getProject').mockRejectedValue({});
        vi.spyOn(clients.myCosts(), 'getInstanceTypeRates').mockRejectedValue({});
        render(<VirtualDesktopCreateSessionForm ref={form} projects={ONE} maxRootVolumeMemory={500} onSubmit={onSubmit} onDismiss={() => {}}/>);
        await act(async () => form.current!.showModal());
        await toSizes('Rocky', '^Rocky 9rocky9$');
        // the one size is preselected, so the panel can launch straight away
        await waitFor(() => expect(screen.getByRole('radio', {name: /Small/})).toBeChecked());
        await rename('wing-viz');
        await userEvent.click(screen.getByRole('button', {name: 'Launch wing-viz'}));
        expect(onSubmit).toHaveBeenCalledWith('wing-viz', '', 'p1', 'rocky9', 's-lin', 'VIRTUAL', 'm7i.large', 10, false, '', false);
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
            .toEqual([{title: 'Rocky 9 with GPU', description: 'rocky9-gpu', value: 's1'}]);
    });

    it('says which stacks have a GPU', () => {
        const form = new VirtualDesktopCreateSessionForm({projects: [], maxRootVolumeMemory: 500, onSubmit: () => Promise.resolve(true), onDismiss: () => {}});
        expect(form.generateSoftwareStackListing([{enabled: true, description: 'Rocky 9', name: 'rocky9', gpu: 'NVIDIA', stack_id: 's1'}])[0].description).toBe('rocky9 · NVIDIA GPU');
    });

    it('warns in the choice and names what to use instead', () => {
        const form = new VirtualDesktopCreateSessionForm({projects: [], maxRootVolumeMemory: 500, onSubmit: () => Promise.resolve(true), onDismiss: () => {}});
        const [choice] = form.generateSoftwareStackListing([{
            enabled: true, description: 'Rocky 9 pinned', name: 'rocky9-pinned', stack_id: 's1',
            expiry_warning: 'Past its expiry date, 2026-01-01. Use Rocky 9 instead.'
        }]);
        expect(choice.description).toBe('rocky9-pinned – Past its expiry date, 2026-01-01. Use Rocky 9 instead.');
    });
});
