import {render, screen, waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import {HpcUpdateQueueProfile} from './update-queue-profile';
import {initTestAppContext} from '../../test-support';
import ClusterSettingsService from '../../service/cluster-settings-service';

// round 5 B1: the wizard edits its values in place, and the page compared "stored" against
// the object the form had edited, so turning scratch off never sent the clears. these drive
// the real page: load, toggle the real control, submit, read the update request.

const FSX = 'fs-0123456789abcdef0.fsx.us-east-1.amazonaws.com';

const storedProfile = (enableScratch: boolean | undefined): any => ({
    queue_profile_id: 'qp-1',
    name: 'lustre',
    title: 'Lustre',
    enabled: true,
    projects: [{project_id: 'p1'}],
    queues: ['lustre'],
    queue_mode: 'fifo',
    keep_forever: false,
    scaling_mode: 'single-job',
    terminate_when_idle: 0,
    queue_management_params: {allow_new_fsx_lustre: false},
    default_job_params: {
        instance_types: ['c5.large'],
        base_os: 'amazonlinux2023',
        instance_ami: 'ami-0123456789abcdef0',
        security_groups: ['sg-1'],
        enable_scratch: enableScratch,
        scratch_provider: 'fsx-lustre-existing',
        fsx_lustre: {enabled: true, existing_fsx: FSX},
    },
});

const NOTICE = /Saving with scratch storage off clears this queue's stored scratch/;
const SPOT_NOTICE = /Saving with Spot off clears this queue's stored Spot price/;

async function setup(profile: any) {
    const context = initTestAppContext();
    const admin = context.client().schedulerAdmin();
    let current = profile;
    vi.spyOn(admin, 'getQueueProfile').mockImplementation(async () => ({queue_profile: current}));
    const update = vi.spyOn(admin, 'updateQueueProfile').mockImplementation(async (request: any) => {
        // the service removes a default sent as null
        const stripNulls = (value: any): any => value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, stripNulls(v)]))
            : value;
        current = stripNulls({...current, ...request.queue_profile});
        return {queue_profile: current};
    });
    vi.spyOn(context.client().projects(), 'listProjects').mockResolvedValue({
        listing: [{project_id: 'p1', name: 'p1', title: 'P1'}],
    } as any);
    const navigate = vi.fn();
    const view = render(<MemoryRouter>
        <HpcUpdateQueueProfile
            {...({ideaPageId: 'queues', flashbarItems: [], sideNavItems: [], sideNavHeader: {text: 'x', href: '#'}, onPageChange: () => {}, onSideNavChange: () => {}, onFlashbarChange: () => {}} as any)}
            location={{pathname: '/soca/queues/update', search: '?id=qp-1'}}
            navigate={navigate}
            searchParams={new URLSearchParams('id=qp-1')}
        />
    </MemoryRouter>);
    await screen.findByText('Queue profile', {selector: 'h1,h2,h3,span'}).catch(() => undefined);
    return {update, navigate, view, current: () => current};
}

const scratchBox = () => screen.getByRole('switch', {name: /^Scratch storage/});

async function toDefaultsStep() {
    await waitFor(() => expect(screen.getAllByRole('button', {name: 'Next'}).length).toBeGreaterThan(0));
    await userEvent.click(screen.getAllByRole('button', {name: 'Next'})[0]);
    await waitFor(() => expect(scratchBox()).toBeInTheDocument());
}

async function submit() {
    // the review step follows the last section
    for (let step = 0; step < 5; step++) {
        const submitButton = screen.queryByRole('button', {name: 'Save queue profile'});
        if (submitButton) {
            await userEvent.click(submitButton);
            return;
        }
        await userEvent.click(screen.getAllByRole('button', {name: 'Next'})[0]);
    }
    throw new Error('no submit button');
}

const sentParams = (update: any, call = 0) => update.mock.calls[call][0].queue_profile.default_job_params;

describe('queue profile page: turning scratch off', () => {
    afterEach(() => vi.restoreAllMocks());

    it('sends the clears and shows the notice when this edit turns scratch off', async () => {
        const {update} = await setup(storedProfile(true));
        await toDefaultsStep();
        expect(scratchBox()).toBeChecked();
        expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
        await userEvent.click(scratchBox());
        expect(await screen.findByText(NOTICE)).toBeInTheDocument();
        await submit();
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        const params = sentParams(update);
        expect(params.scratch_provider).toBeNull();
        expect(params.fsx_lustre.enabled).toBe(false);
        expect(params.fsx_lustre.existing_fsx).toBeNull();
        expect('scratch_off_notice' in (update.mock.calls[0][0] as any).queue_profile).toBe(false);
    });

    it('sends an untouched scratch-off profile as stored', async () => {
        const {update} = await setup(storedProfile(undefined));
        await toDefaultsStep();
        expect(scratchBox()).not.toBeChecked();
        expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
        await submit();
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        const params = sentParams(update);
        expect(params.fsx_lustre).toEqual({enabled: true, existing_fsx: FSX});
        expect(params.scratch_provider).toBe('fsx-lustre-existing');
    });

    it('clears nothing when scratch is turned off and on again before saving', async () => {
        const {update} = await setup(storedProfile(true));
        await toDefaultsStep();
        await userEvent.click(scratchBox());
        await userEvent.click(scratchBox());
        expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
        await submit();
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        const params = sentParams(update);
        expect(params.enable_scratch).toBe(true);
        expect(params.fsx_lustre.existing_fsx).toBe(FSX);
    });

    it('a second save after turning scratch off clears nothing more and restores nothing', async () => {
        const first = await setup(storedProfile(true));
        await toDefaultsStep();
        await userEvent.click(scratchBox());
        await submit();
        await waitFor(() => expect(first.update).toHaveBeenCalledTimes(1));
        const saved = first.current();
        first.view.unmount();
        vi.restoreAllMocks();

        // the page is opened again on what was saved and saved unchanged
        const second = await setup(saved);
        await toDefaultsStep();
        expect(scratchBox()).not.toBeChecked();
        expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
        await submit();
        await waitFor(() => expect(second.update).toHaveBeenCalledTimes(1));
        const params = sentParams(second.update);
        expect(params.fsx_lustre).toEqual({enabled: false});
        expect('scratch_provider' in params).toBe(false);
    });
});

describe('queue profile page: turning Spot off', () => {
    afterEach(() => vi.restoreAllMocks());

    const withSpot = (spot: boolean): any => {
        const profile = storedProfile(true);
        profile.default_job_params.spot = spot;
        profile.default_job_params.spot_price = {amount: 0.25, unit: 'USD'};
        profile.default_job_params.spot_allocation_count = 2;
        return profile;
    };
    const spotBox = () => screen.getByRole('switch', {name: /^Use Spot/});

    it('clears the stored Spot defaults and says so when this edit turns Spot off', async () => {
        const {update} = await setup(withSpot(true));
        await toDefaultsStep();
        expect(spotBox()).toBeChecked();
        expect(screen.queryByText(SPOT_NOTICE)).not.toBeInTheDocument();
        await userEvent.click(spotBox());
        expect(await screen.findByText(SPOT_NOTICE)).toBeInTheDocument();
        await submit();
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        const params = sentParams(update);
        expect(params.spot_price).toBeNull();
        expect(params.spot_allocation_count).toBeNull();
        expect('spot_off_notice' in (update.mock.calls[0][0] as any).queue_profile).toBe(false);
    });

    it('keeps the stored Spot defaults of a profile stored with Spot off', async () => {
        const {update} = await setup(withSpot(false));
        await toDefaultsStep();
        expect(spotBox()).not.toBeChecked();
        expect(screen.queryByText(SPOT_NOTICE)).not.toBeInTheDocument();
        await submit();
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        const params = sentParams(update);
        expect(params.spot_price).toEqual({amount: 0.25, unit: 'USD'});
        expect(params.spot_allocation_count).toBe(2);
    });
});

describe('queue profile page: every mode the scheduler accepts', () => {
    afterEach(() => vi.restoreAllMocks());

    it.each([
        ['fairshare', 'batch', 'Fair share', 'Batch'],
        ['license-optimized', 'single-job', 'License optimized', 'Single job'],
    ])('reviews and saves a %s / %s profile', async (queueMode, scalingMode, modeLabel, scalingLabel) => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const {update} = await setup({...storedProfile(undefined), queue_mode: queueMode, scaling_mode: scalingMode, terminate_when_idle: 5});
        for (let step = 0; step < 5 && !screen.queryByRole('button', {name: 'Save queue profile'}); step++) {
            await userEvent.click(screen.getAllByRole('button', {name: 'Next'})[0]);
        }
        expect(screen.getAllByText(modeLabel).length).toBeGreaterThan(0);
        expect(screen.getAllByText(scalingLabel).length).toBeGreaterThan(0);
        await userEvent.click(screen.getByRole('button', {name: 'Save queue profile'}));
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        const sent = (update.mock.calls[0][0] as any).queue_profile;
        expect(sent.queue_mode).toBe(queueMode);
        expect(sent.scaling_mode).toBe(scalingMode);
        expect(errors.mock.calls.filter(call => String(call[0]).includes('label'))).toEqual([]);
    });

    it('shows a stored value the form does not list as itself instead of failing', async () => {
        const {update} = await setup({...storedProfile(undefined), default_job_params: {...storedProfile(undefined).default_job_params, base_os: 'amazonlinux2'}});
        for (let step = 0; step < 5 && !screen.queryByRole('button', {name: 'Save queue profile'}); step++) {
            await userEvent.click(screen.getAllByRole('button', {name: 'Next'})[0]);
        }
        expect(screen.getAllByText('amazonlinux2').length).toBeGreaterThan(0);
        await userEvent.click(screen.getByRole('button', {name: 'Save queue profile'}));
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        expect((update.mock.calls[0][0] as any).queue_profile.default_job_params.base_os).toBe('amazonlinux2');
    });
});

describe('queue profile page: projects', () => {
    afterEach(() => vi.restoreAllMocks());

    it('shows the stored projects on edit and sends them back on an untouched save', async () => {
        const {update} = await setup(storedProfile(true));
        // the multiselect names up to two choices in its label, then counts them
        expect(await screen.findByRole('list', {name: 'Selected'})).toHaveTextContent('P1');
        await submit();
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        expect((update.mock.calls[0][0] as any).queue_profile.projects).toEqual([{project_id: 'p1'}]);
    });
});

describe('queue profile page: nodes per job limit', () => {
    afterEach(() => vi.restoreAllMocks());

    // the scheduler treats a profile's 0 as "use the cluster-wide limit" (job_param_builder.max_nodes_per_job),
    // so the review must not say "No limit" while a 251-node job is still refused
    it('reviews a 0 as the cluster-wide limit it falls back to', async () => {
        vi.spyOn(ClusterSettingsService.prototype, 'getSchedulerSettings').mockResolvedValue({job_provisioning: {max_nodes_per_job: 250}});
        const profile = storedProfile(false);
        profile.queue_management_params = {...profile.queue_management_params, max_nodes_per_job: 0, max_running_jobs: 0};
        await setup(profile);
        await waitFor(() => expect(screen.getAllByRole('button', {name: 'Next'}).length).toBeGreaterThan(0));
        for (let step = 0; step < 5 && !screen.queryByRole('button', {name: 'Save queue profile'}); step++) {
            await userEvent.click(screen.getAllByRole('button', {name: 'Next'})[0]);
        }
        expect(await screen.findByText('Cluster limit (250)')).toBeInTheDocument();
        // a running-jobs or instances limit of 0 really is no limit
        expect(screen.getAllByText('No limit')).toHaveLength(2);
    });
});
