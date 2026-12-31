import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import SubmitJob, {appInitials, costBasisText, NoApplications, queueRulesText} from './submit-job';
import { HpcApplication } from '../../client/data-model';
import IdeaException from '../../common/exceptions';
import { initTestAppContext } from '../../test-support';

function initSubmitContext(schedulerDeployed = true) {
    const context = initTestAppContext();
    vi.spyOn(context.getClusterSettingsService(), 'isSchedulerDeployed').mockReturnValue(schedulerDeployed);
    return context;
}

const APPLICATION: HpcApplication = {
    application_id: 'app-1',
    title: 'Ansys Fluent',
    job_script_interpreter: 'pbs',
    job_script_template: '#!/bin/bash\n#PBS -N %job_name%\n#PBS -l instance_type=%instance_type%\n',
    projects: [{ project_id: 'p-1', name: 'proj-1', title: 'Project 1' }],
    form_template: {
        sections: [
            {
                name: 'job-params',
                params: [
                    { name: 'job_name', title: 'Job Name', param_type: 'text', data_type: 'str', default: 'test-job' },
                    { name: 'instance_type', title: 'Instance Type', param_type: 'text', data_type: 'str', default: 'c5.large' },
                    { name: 'cpus', title: 'CPUs', param_type: 'text', data_type: 'int', default: 2 }
                ]
            }
        ]
    }
};

// 2 cpus per instance, so the 2 requested cpus size a single node job and the
// large job confirmation modal stays out of the way.
const INSTANCE_TYPE_OPTIONS = {
    instance_types: [{ name: 'c5.large', default_core_count: 1, threads_per_core: 2 }]
};

function renderSubmitJob(props: any = {}, state = btoa(JSON.stringify({ applicationId: APPLICATION.application_id, project: 'proj-1' }))) {
    // the page loads its application from ?state=, as the application catalog links do
    render(
        <MemoryRouter initialEntries={[`/?state=${encodeURIComponent(state)}`]}>
            <SubmitJob
                ideaPageId="submit-job"
                onPageChange={() => {}}
                sideNavHeader={{ text: 'IDEA', href: '#/' }}
                sideNavItems={[]}
                onSideNavChange={() => {}}
                onFlashbarChange={() => {}}
                flashbarItems={[]}
                {...props}
            />
        </MemoryRouter>
    );
}

describe('submit job page', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('keeps a password field out of the address it saves', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        const withPassword = {...APPLICATION, form_template: {sections: [{name: 'job-params', params: [
            ...APPLICATION.form_template!.sections![0].params!,
            {name: 'license_key', title: 'License Key', param_type: 'password', data_type: 'str', default: 'marker-secret'},
        ]}]}};
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [withPassword]} as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        const submit = vi.spyOn(scheduler, 'submitJob').mockResolvedValue({accepted: true, job: {}} as any);
        let search = '';
        const Probe = () => {search = useLocation().search; return null;};
        render(
            <MemoryRouter initialEntries={[`/?state=${encodeURIComponent(btoa(JSON.stringify({applicationId: APPLICATION.application_id, project: 'proj-1'})))}`]}>
                <SubmitJob ideaPageId="submit-job" onPageChange={() => {}}
                           sideNavHeader={{text: 'IDEA', href: '#/'}} sideNavItems={[]} onSideNavChange={() => {}} onFlashbarChange={() => {}} flashbarItems={[]}/>
                <Probe/>
            </MemoryRouter>
        );
        await screen.findByText('License Key');
        const user = userEvent.setup();
        const button = (await screen.findAllByRole('button', {name: /^Submit job$/}))[0];
        await waitFor(() => expect(button).not.toBeDisabled());
        await user.click(button);
        await waitFor(() => expect(submit).toHaveBeenCalled());
        const saved = () => JSON.parse(atob(new URLSearchParams(search).get('state')!));
        await waitFor(() => expect(saved().params?.job_name).toBe('test-job'));
        expect(saved().params).not.toHaveProperty('license_key');
        expect(search).not.toContain(btoa('marker-secret').slice(0, 8));
    });

    it('takes the saved state out of the address on Reset Form', async () => {
        const context = initSubmitContext();
        vi.spyOn(context.client().scheduler(), 'getUserApplications').mockResolvedValue({applications: [APPLICATION]} as any);
        let search = '';
        const Probe = () => {search = useLocation().search; return null;};
        render(
            <MemoryRouter initialEntries={[`/?state=${encodeURIComponent(btoa(JSON.stringify({applicationId: APPLICATION.application_id, project: 'proj-1'})))}`]}>
                <SubmitJob ideaPageId="submit-job" onPageChange={() => {}}
                           sideNavHeader={{text: 'IDEA', href: '#/'}} sideNavItems={[]} onSideNavChange={() => {}} onFlashbarChange={() => {}} flashbarItems={[]}/>
                <Probe/>
            </MemoryRouter>
        );
        await userEvent.click(await screen.findByRole('button', {name: 'More job actions'}));
        const reset = await screen.findByRole('menuitem', {name: 'Reset form'});
        await waitFor(() => expect(reset).not.toHaveAttribute('aria-disabled', 'true'));
        expect(search).toContain('state=');
        await userEvent.click(reset);
        await waitFor(() => expect(search).not.toContain('state='));
        // back to the list of forms: nothing chosen, nothing to change
        expect(screen.queryByRole('button', {name: 'Change'})).toBeNull();
        expect(await screen.findByRole('button', {name: /Ansys Fluent/})).toBeInTheDocument();
    });

    it('saves a template with the inputs typed, before any preview', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        const withPassword = {...APPLICATION, form_template: {sections: [{name: 'job-params', params: [
            ...APPLICATION.form_template!.sections![0].params!,
            {name: 'license_key', title: 'License Key', param_type: 'password', data_type: 'str', default: 'marker-secret'},
        ]}]}};
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [withPassword]} as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        const create = vi.spyOn(context.jobTemplates(), 'createJobTemplate').mockResolvedValue({} as any);
        renderSubmitJob();
        await screen.findByText('License Key');
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', {name: 'More job actions'}));
        await user.click(await screen.findByText('Save job template'));
        const dialog = within(await screen.findByRole('dialog', {name: /Save job template/}));
        const [title, description] = dialog.getAllByRole('textbox');
        await user.type(title, 'marker template');
        await user.type(description, 'marker');
        const buttons = dialog.getAllByRole('button').filter(button => /^(Save|Submit|Save job template)$/.test(button.textContent ?? ''));
        await user.click(buttons[buttons.length - 1]);
        await waitFor(() => expect(create).toHaveBeenCalled());
        const saved = JSON.parse(atob(create.mock.calls[0][0].template_data));
        expect(saved.params.job_name).toBe('test-job');
        expect(saved.params).not.toHaveProperty('license_key');
    });

    describe('a restored submission', () => {
        const TWO_PROJECTS = {...APPLICATION, projects: [{project_id: 'p-1', name: 'proj-1', title: 'Project 1'}, {project_id: 'p-2', name: 'proj-2', title: 'Project 2'}]};
        const restore = async (project?: string) => {
            const context = initSubmitContext();
            const scheduler = context.client().scheduler();
            vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [TWO_PROJECTS]} as any);
            vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
            const submit = vi.spyOn(scheduler, 'submitJob').mockResolvedValue({accepted: true, job: {}} as any);
            renderSubmitJob({}, btoa(JSON.stringify({applicationId: APPLICATION.application_id, project})));
            await screen.findByText('Job Name');
            return submit;
        };

        it('selects the project it was saved under', async () => {
            const submit = await restore('proj-2');
            expect(await screen.findByText('Project 2')).toBeInTheDocument();
            expect(screen.queryByText('Project 1')).not.toBeInTheDocument();
            const user = userEvent.setup();
            const button = (await screen.findAllByRole('button', {name: /^Submit job$/}))[0];
            await waitFor(() => expect(button).not.toBeDisabled());
            await user.click(button);
            await waitFor(() => expect(submit).toHaveBeenCalled());
            expect(submit.mock.calls[0][0].project).toBe('proj-2');
        });

        it('selects no project when the saved one is no longer offered', async () => {
            const submit = await restore('proj-gone');
            await waitFor(() => expect(screen.queryByText('Project 1')).not.toBeInTheDocument());
            expect(submit).not.toHaveBeenCalled();
        });
    });

    it('renders the submit job form', async () => {
        const context = initSubmitContext();
        vi.spyOn(context.client().scheduler(), 'getUserApplications').mockResolvedValue({applications: [APPLICATION]} as any);
        render(
            <MemoryRouter>
                <SubmitJob
                    ideaPageId="submit-job"
                    onPageChange={() => {}}
                    sideNavHeader={{ text: 'IDEA', href: '#/' }}
                    sideNavItems={[]}
                    onSideNavChange={() => {}}
                    onFlashbarChange={() => {}}
                    flashbarItems={[]}
                />
            </MemoryRouter>
        );
        const headers = await screen.findAllByText('Submit job');
        expect(headers.length).toBeGreaterThan(0);
        // the page opens on the submission forms themselves, one click from a form
        await userEvent.click(await screen.findByRole('button', {name: /Ansys Fluent/}));
        expect(await screen.findByRole('button', {name: 'Change'})).toBeInTheDocument();
    });

    // a failed Scheduler.SubmitJob rejects the client promise: the reason has to reach the form,
    // otherwise the click looks like it did nothing at all.
    it('reports a rejected SubmitJob call on the form', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({ applications: [APPLICATION] } as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        vi.spyOn(scheduler, 'submitJob').mockRejectedValue(
            new IdeaException({
                errorCode: 'JOB_SUBMISSION_FAILED',
                message: 'Failed to submit job: qsub: Queue is not enabled'
            })
        );

        const user = userEvent.setup();
        renderSubmitJob();

        await screen.findByText('Job Name');
        const submitButton = (await screen.findAllByRole('button', { name: /^Submit job$/ }))[0];
        await waitFor(() => expect(submitButton).not.toBeDisabled());
        await user.click(submitButton);

        expect(await screen.findByText('Job not submitted')).toBeInTheDocument();
        expect(await screen.findByText(/qsub: Queue is not enabled/)).toBeInTheDocument();
    });

    // the scheduler decodes job_script as UTF-8, and btoa threw on the curly apostrophe before submitting
    it('submits a parameter with non-ASCII text as UTF-8', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({
            applications: [{ ...APPLICATION, job_script_template: APPLICATION.job_script_template + '# %job_name%\n' }]
        } as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        const submitJob = vi.spyOn(scheduler, 'submitJob').mockResolvedValue({ accepted: true } as any);

        const user = userEvent.setup();
        // JSON escapes keep the state ASCII, so the test can build it with btoa
        renderSubmitJob({}, btoa('{"applicationId": "app-1", "project": "proj-1", "params": {"job_name": "Bob\\u2019s caf\\u00e9 run"}}'));

        await screen.findByText('Job Name');
        const submitButton = (await screen.findAllByRole('button', { name: /^Submit job$/ }))[0];
        await waitFor(() => expect(submitButton).not.toBeDisabled());
        await user.click(submitButton);

        await waitFor(() => expect(submitJob).toHaveBeenCalledTimes(1));
        const bytes = Uint8Array.from(atob(submitJob.mock.calls[0][0].job_script!), (char) => char.charCodeAt(0));
        expect(new TextDecoder('utf-8', {fatal: true}).decode(bytes)).toContain('# Bob\u2019s café run\n');
    });

    // templates saved by earlier releases hold é as one Latin-1 byte
    it('reads a saved state with Latin-1 text', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({ applications: [APPLICATION] } as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        renderSubmitJob({}, btoa(JSON.stringify({ applicationId: APPLICATION.application_id, params: { job_name: 'café' } })));

        expect(await screen.findByDisplayValue('café')).toBeInTheDocument();
    });

    it('confirms a large job before submitting it', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({
            applications: [{
                ...APPLICATION,
                form_template: {
                    sections: [{
                        name: 'job-params',
                        params: [
                            { name: 'job_name', title: 'Job Name', param_type: 'text', data_type: 'str', default: 'test-job' },
                            { name: 'instance_type', title: 'Instance Type', param_type: 'text', data_type: 'str', default: 'c5.large' },
                            { name: 'cpus', title: 'CPUs', param_type: 'text', data_type: 'int', default: 20 }
                        ]
                    }]
                }
            }]
        } as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        const submitJob = vi.spyOn(scheduler, 'submitJob').mockResolvedValue({ accepted: true } as any);

        const user = userEvent.setup();
        renderSubmitJob();

        await screen.findByText('Job Name');
        const submitButton = (await screen.findAllByRole('button', { name: /^Submit job$/ }))[0];
        await waitFor(() => expect(submitButton).not.toBeDisabled());
        await user.click(submitButton);

        let dialog = await screen.findByRole('dialog', { name: 'Confirm job size' });
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        expect(submitJob).not.toHaveBeenCalled();

        await user.click(submitButton);
        dialog = await screen.findByRole('dialog', { name: 'Confirm job size' });
        await user.click(within(dialog).getByRole('button', { name: 'Submit job' }));
        await waitFor(() => expect(submitJob).toHaveBeenCalledTimes(1));
    });

    it('says to lower ncpus or turn hyper-threading on when ncpus exceeds cores', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({
            applications: [{
                ...APPLICATION,
                form_template: {
                    sections: [{
                        name: 'job-params',
                        params: [
                            { name: 'job_name', title: 'Job Name', param_type: 'text', data_type: 'str', default: 'test-job' },
                            { name: 'instance_type', title: 'Instance Type', param_type: 'text', data_type: 'str', default: 'c7i.4xlarge' },
                            { name: 'ht_support', title: 'HT', param_type: 'text', data_type: 'str', default: 'false' },
                            { name: 'cpus', title: 'CPUs', param_type: 'text', data_type: 'int', default: 16 }
                        ]
                    }]
                }
            }]
        } as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue({
            instance_types: [{ name: 'c7i.4xlarge', default_core_count: 8, threads_per_core: 2 }]
        } as any);
        const submitJob = vi.spyOn(scheduler, 'submitJob').mockResolvedValue({ accepted: true } as any);

        const user = userEvent.setup();
        renderSubmitJob();

        await screen.findByText('Job Name');
        const dryRun = await screen.findByRole('button', { name: /Dry run/i });
        await waitFor(() => expect(dryRun).not.toBeDisabled());
        await user.click(dryRun);

        expect(await screen.findByText(
            'c7i.4xlarge has 8 cores with hyper-threading off; set CPUs per instance to 8 or enable hyper-threading'
        )).toBeInTheDocument();
        expect(submitJob).not.toHaveBeenCalled();
    });

    it('shows an architecture validation rejection before a job is queued', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({ applications: [APPLICATION] } as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        vi.spyOn(scheduler, 'submitJob').mockResolvedValue({
            accepted: false,
            validations: {results: [{error_code: 'INVALID_PARAMS', message: 'Requested instances run arm64, but the image is x86_64.'}]}
        });
        const user = userEvent.setup();
        renderSubmitJob();
        await screen.findByText('Job Name');
        const submit = (await screen.findAllByRole('button', {name: /^Submit job$/}))[0];
        await waitFor(() => expect(submit).not.toBeDisabled());
        await user.click(submit);
        expect(await screen.findByText('Requested instances run arm64, but the image is x86_64.')).toBeInTheDocument();
        expect(screen.queryByText('Job submitted')).toBeNull();
    });

    async function submitWithResult(result: any) {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({ applications: [APPLICATION] } as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        vi.spyOn(scheduler, 'submitJob').mockResolvedValue(result);
        const user = userEvent.setup();
        renderSubmitJob();
        await screen.findByText('Job Name');
        const dryRun = await screen.findByRole('button', { name: /Dry run/i });
        await waitFor(() => expect(dryRun).not.toBeDisabled());
        await user.click(dryRun);
        return user;
    }

    const PRICED = {line_items: [{title: 'c5.large', quantity: 1, unit: 'per hour', unit_price: {amount: 0.1, unit: 'USD'}, total_price: {amount: 0.1, unit: 'USD'}}], line_items_total: {amount: 0.1, unit: 'USD'}};
    const UNPRICED = {price_unavailable: true, line_items: [{title: 'c5.large', quantity: 1, unit: 'per hour', unit_price: {amount: 0, unit: 'USD'}, total_price: {amount: 0, unit: 'USD'}}], line_items_total: {amount: 0, unit: 'USD'}};
    const BUDGET = {budget_name: 'fusion', budget_limit: {amount: 1000, unit: 'USD'}, actual_spend: {amount: 200, unit: 'USD'}, forecasted_spend: {amount: 300, unit: 'USD'}, job_usage_dollars: {amount: 0, unit: 'USD'}, job_usage_percent: 0, job_usage_percent_with_savings: 0};

    it('lists what a queue allows as a sentence', () => {
        expect(queueRulesText({name: 'normal', instance_types: ['c8i.4xlarge', 'c8i.8xlarge', 'm8i.4xlarge']})).toBe('Queue normal allows c8i.4xlarge, c8i.8xlarge and m8i.4xlarge.');
        expect(queueRulesText({name: 'gpu', instance_types: ['g6.xlarge']})).toBe('Queue gpu allows g6.xlarge.');
        expect(queueRulesText({name: 'x', instance_type_rules: 'Allowed instance types: c8i (all sizes).'})).toBe('Queue x. Allowed instance types: c8i (all sizes).');
    });

    it('states the walltime the estimate covers, or that none was set', () => {
        expect(costBasisText('12:00:00')).toBe('for 12 hr requested');
        expect(costBasisText('00:30:00')).toBe('for 30 min requested');
        expect(costBasisText('01:30:00')).toBe('for 1 hr 30 min requested');
        expect(costBasisText(undefined)).toBe('for 1 hour (no run time limit set)');
    });

    it('labels the estimate as the whole job, not an hourly rate', async () => {
        const user = await submitWithResult({accepted: true, job: {job_id: '101'}, estimated_bom_cost: PRICED});
        await user.click(await screen.findByRole('button', {name: 'Details'}));
        expect(await screen.findByRole('heading', {name: 'Estimated total'})).toBeInTheDocument();
        expect(screen.getByText('For 1 hour (no run time limit set)')).toBeInTheDocument();
        expect(screen.queryByText(/Per Hour/)).toBeNull();
    });

    it('shows an unknown price as not available, never as $0', async () => {
        const user = await submitWithResult({accepted: true, job: {job_id: '101'}, estimated_bom_cost: UNPRICED, budget_usage: BUDGET});
        await user.click(await screen.findByRole('button', {name: 'Details'}));
        expect(await screen.findByText('Price not available')).toBeInTheDocument();
        expect(screen.queryByText(/\$0/)).toBeNull();
        expect(await screen.findByText("Budget impact can't be calculated without a price.")).toBeInTheDocument();
    });

    it('sums a dry run up as its cost, quotas and budget, with the same cost as the cost view', async () => {
        const user = await submitWithResult({dry_run: true, accepted: true, job: {job_id: '101'}, estimated_bom_cost: PRICED, budget_usage: BUDGET,
            service_quotas: [{quota_name: 'Running On-Demand Standard instances', available: 2048, consumed: 612, desired: 2}]});
        const rows = await screen.findByText('Estimated cost');
        const summary = rows.closest('dl')!;
        expect(within(summary).getByText('$0.10')).toBeInTheDocument();
        expect(within(summary).getByText('Enough for this job')).toBeInTheDocument();
        // 1000 limit less the larger of 200 spent and 300 forecast
        expect(within(summary).getByText(/^\$700(\.00)?$/)).toBeInTheDocument();
        expect(screen.queryByRole('link', {name: 'Service quotas'})).toBeNull();
        await user.click(screen.getByRole('button', {name: 'Details'}));
        expect(await screen.findAllByText('$0.10')).not.toHaveLength(0);
    });

    it('lists a refusal in words, without error codes', async () => {
        const user = await submitWithResult({
            accepted: false,
            validations: {results: [{error_code: 'instance_ami', message: 'Remove instance_ami to use the queue default.'}]},
            incidentals: {results: [{error_code: 'Licenses.NotFound', message: 'License comsol is not set up on this cluster.'}]}
        });
        void user;
        expect(await screen.findByText("This job can't be queued:")).toBeInTheDocument();
        expect(screen.getByText('Remove instance_ami to use the queue default.')).toBeInTheDocument();
        expect(screen.getByText('License comsol is not set up on this cluster.')).toBeInTheDocument();
        expect(screen.queryByText('Licenses.NotFound')).toBeNull();
        expect(screen.queryByText('Error Code')).toBeNull();
    });

    // the scheduler sanitizes the job name and picks the mount and extension, so the page opens
    // the path it was given and never one rebuilt from the job.
    it('opens the script the scheduler kept in the script workbench', async () => {
        const path = '/shared/home/alice/jobs/r_d_run_uid1.que';
        const user = await submitWithResult({dry_run: 'true', accepted: false, job: {name: 'r&d run', job_uid: 'uid1', owner: 'alice'}, job_script_path: path});
        await user.click(await screen.findByRole('button', {name: 'Script'}));
        expect(await screen.findByRole('link', {name: 'Open in Write script'}))
            .toHaveAttribute('href', `#/home/script-workbench?file=${encodeURIComponent(path)}`);
    });

    it('offers no script to open when the scheduler kept none', async () => {
        const user = await submitWithResult({dry_run: 'true', accepted: false, job: {name: 'test-job', job_uid: 'uid1', owner: 'alice'}});
        await user.click(await screen.findByRole('button', {name: 'Script'}));
        expect(await screen.findByText('PBS job script')).toBeInTheDocument();
        expect(screen.queryByText('Open in Write script')).toBeNull();
        expect(screen.queryByText(/opening it in the Script Workbench/)).toBeNull();
    });

    it('offers a way forward when no application is available', async () => {
        const navigate = vi.fn();
        render(<NoApplications navigate={navigate}/>);
        expect(screen.getByText('No applications are available for your projects. Ask an administrator to add you to a project, or write your own job script.')).toBeInTheDocument();
        await userEvent.setup().click(screen.getByRole('button', {name: 'Write script'}));
        expect(navigate).toHaveBeenCalledWith('/home/script-workbench');
    });

    // a hung scheduler api answers with a timeout rather than an application listing. reported
    // once, the user knows why the form is empty instead of only finding an unusable page.
    it('reports a scheduler api failure while loading the application', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        vi.spyOn(scheduler, 'getUserApplications').mockRejectedValue(
            new IdeaException({
                errorCode: 'SOCKET_TIMEOUT',
                message: "HTTPSConnectionPool(host='internal-alb', port=443): Read timed out."
            })
        );

        const onFlashbarChange = vi.fn();
        renderSubmitJob({ onFlashbarChange: onFlashbarChange });

        await waitFor(() => expect(onFlashbarChange).toHaveBeenCalled());
        await waitFor(() => expect(onFlashbarChange.mock.calls.map(call => call[0].items[0].header)).toContain('Failed to load the application'));
        const item = onFlashbarChange.mock.calls.map(call => call[0].items[0]).find(entry => entry.header === 'Failed to load the application');
        expect(item.type).toBe('error');
        expect(item.header).toBe('Failed to load the application');
        expect(item.content).toContain('Read timed out');
    });
});

it('shows the selected queue rules beside the instance type and updates when the queue changes', async () => {
    const context = initSubmitContext();
    const scheduler = context.client().scheduler();
    vi.spyOn(scheduler, 'listQueues').mockResolvedValue({listing: [
        {name: 'normal', instance_type_rules: 'Allowed instance types: c5 (large, xlarge).'},
        {name: 'arm', instance_type_rules: 'Allowed instance types: c8g (all sizes). Excluded: c8g (large).'},
    ]} as any);
    vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [{
        ...APPLICATION,
        form_template: {sections: [{params: [
            {name: 'queue', title: 'Queue', param_type: 'text', data_type: 'str', default: 'normal'},
            ...APPLICATION.form_template!.sections![0].params!,
        ]}]},
    }]} as any);
    vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
    renderSubmitJob();
    const hint = await screen.findByText('Queue normal. Allowed instance types: c5 (large, xlarge).');
    expect(screen.getByRole('textbox', {name: 'Instance Type'})).toHaveAccessibleDescription(hint.textContent!);
    const user = userEvent.setup();
    const queue = screen.getByRole('textbox', {name: 'Queue'});
    await user.clear(queue);
    await user.type(queue, 'arm');
    expect(await screen.findByText('Queue arm. Allowed instance types: c8g (all sizes). Excluded: c8g (large).')).toBeInTheDocument();
    expect(screen.queryByText('Queue normal. Allowed instance types: c5 (large, xlarge).')).toBeNull();
    vi.restoreAllMocks();
});

describe('job size', () => {
    afterEach(() => vi.restoreAllMocks());

    // 64 CPUs on a type with 16 cores and one thread per core need 4 nodes: a form's own Nodes field
    // (2 here) follows, so the form, the alert and the script's select line all say 4
    it('sets the form\'s Nodes to the count its CPUs need and says why', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        const withNodes = {...APPLICATION, job_script_type: 'jinja2', job_script_template: '#!/bin/bash\n#PBS -N {{ job_name }}\n#PBS -l nodes={{ nodes }}\n', form_template: {sections: [{name: 'job-params', params: [
            {name: 'job_name', title: 'Job Name', param_type: 'text', data_type: 'str', default: 'wing'},
            {name: 'nodes', title: 'Nodes', param_type: 'text', data_type: 'int', default: 2},
            {name: 'cpus', title: 'CPUs', param_type: 'text', data_type: 'int', default: 64},
            {name: 'instance_type', title: 'Instance Type', param_type: 'text', data_type: 'str', default: 'c8i.8xlarge'},
        ]}]}};
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [withNodes]} as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue({instance_types: [{name: 'c8i.8xlarge', default_core_count: 16, threads_per_core: 1}]} as any);
        const submit = vi.spyOn(scheduler, 'submitJob').mockResolvedValue({dry_run: true, accepted: true, job: {job_id: '1'}} as any);
        const user = userEvent.setup();
        renderSubmitJob({}, btoa(JSON.stringify({applicationId: withNodes.application_id, project: 'proj-1'})));
        await screen.findByText('Job Name');
        const dryRun = await screen.findByRole('button', {name: /Dry run/i});
        await waitFor(() => expect(dryRun).not.toBeDisabled());
        await user.click(dryRun);
        await waitFor(() => expect(submit).toHaveBeenCalled());
        const alert = await screen.findByText(/CPUs need/);
        expect(alert.closest('[role=alert],[role=status],.ui-alert')?.textContent).toMatch(/64 CPUs need 4 \u00d7 c8i\.8xlarge nodes \(16 cores each, one thread per core\).*Nodes changed from 2 to 4/);
        expect((document.querySelector('input[name=nodes]') as HTMLInputElement).value).toBe('4');
        const script = new TextDecoder().decode(Uint8Array.from(atob((submit.mock.calls[0][0] as any).job_script), c => c.charCodeAt(0)));
        expect(script).toContain('#PBS -l nodes=4');
        // PBS Pro rejects nodes= beside select=: the nodes line carries the count
        expect(script).not.toMatch(/select=/);
    });

    it('runs a nodes-only form (like OpenFOAM) and computes cpus for mpirun without failing', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        const openFoam: HpcApplication = {
            application_id: 'app-openfoam',
            title: 'OpenFOAM',
            job_script_interpreter: 'pbs',
            job_script_type: 'jinja2',
            job_script_template: '#!/bin/bash\n#PBS -N {{ job_name }}\n#PBS -P {{ project_name }}\n#PBS -l nodes={{ nodes }},instance_type={{ instance_type }}\nmpirun -np {{ cpus }} simpleFoam\n',
            projects: [{project_id: 'p-1', name: 'cfd-aero', title: 'CFD Aero'}],
            form_template: {
                sections: [{
                    name: 'job',
                    params: [
                        {name: 'job_name', title: 'Job name', param_type: 'text', data_type: 'str', default: 'wing_sweep'},
                        {name: 'nodes', title: 'Nodes', param_type: 'text', data_type: 'int', default: 2},
                        {name: 'instance_type', title: 'Instance type', param_type: 'select', data_type: 'str', default: 'c8i.8xlarge',
                            choices: [{title: 'c8i.8xlarge (32 vCPU)', value: 'c8i.8xlarge'}]},
                    ]
                }]
            }
        };
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [openFoam]} as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue({
            instance_types: [{name: 'c8i.8xlarge', default_core_count: 16, default_vcpu_count: 32, threads_per_core: 2, memory: {value: 64, unit: 'gib'}}]
        } as any);
        const submit = vi.spyOn(scheduler, 'submitJob').mockResolvedValue({dry_run: true, accepted: true, job: {job_id: '1'}} as any);
        const user = userEvent.setup();
        renderSubmitJob({}, btoa(JSON.stringify({applicationId: openFoam.application_id, project: 'cfd-aero'})));
        await screen.findByText('Job name');
        const dryRun = await screen.findByRole('button', {name: /Dry run/i});
        await waitFor(() => expect(dryRun).not.toBeDisabled());
        await user.click(dryRun);
        await waitFor(() => expect(submit).toHaveBeenCalled());
        const script = new TextDecoder().decode(Uint8Array.from(atob((submit.mock.calls[0][0] as any).job_script), c => c.charCodeAt(0)));
        expect(script).toContain('#PBS -P cfd-aero');
        expect(script).toContain('#PBS -l nodes=2,instance_type=c8i.8xlarge');
        expect(script).toContain('mpirun -np 64 simpleFoam');
    });

    it('runs a form with neither nodes nor cpus (like PyTorch) cleanly', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        const pytorch: HpcApplication = {
            application_id: 'app-pytorch',
            title: 'PyTorch training',
            job_script_interpreter: 'pbs',
            job_script_type: 'jinja2',
            job_script_template: '#!/bin/bash\n#PBS -N {{ job_name }}\n#PBS -q gpu\npython train.py --epochs {{ epochs }}\n',
            projects: [{project_id: 'p-1', name: 'ml-vision', title: 'ML Vision'}],
            form_template: {
                sections: [{
                    name: 'job',
                    params: [
                        {name: 'job_name', title: 'Job name', param_type: 'text', data_type: 'str', default: 'resnet_ft'},
                        {name: 'epochs', title: 'Epochs', param_type: 'text', data_type: 'int', default: 30},
                    ]
                }]
            }
        };
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [pytorch]} as any);
        const submit = vi.spyOn(scheduler, 'submitJob').mockResolvedValue({dry_run: true, accepted: true, job: {job_id: '1'}} as any);
        const user = userEvent.setup();
        renderSubmitJob({}, btoa(JSON.stringify({applicationId: pytorch.application_id, project: 'ml-vision'})));
        await screen.findByText('Job name');
        const dryRun = await screen.findByRole('button', {name: /Dry run/i});
        await waitFor(() => expect(dryRun).not.toBeDisabled());
        await user.click(dryRun);
        await waitFor(() => expect(submit).toHaveBeenCalled());
    });

    it('does not preselect an arbitrary project when opening a form fresh, and keeps Reset form enabled', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        const twoProjects = {...APPLICATION, projects: [{project_id: 'p-1', name: 'proj-1', title: 'Project 1'}, {project_id: 'p-2', name: 'proj-2', title: 'Project 2'}]};
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [twoProjects]} as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        render(
            <MemoryRouter>
                <SubmitJob
                    ideaPageId="submit-job"
                    onPageChange={() => {}}
                    sideNavHeader={{text: 'IDEA', href: '#/'}}
                    sideNavItems={[]}
                    onSideNavChange={() => {}}
                    onFlashbarChange={() => {}}
                    flashbarItems={[]}
                />
            </MemoryRouter>
        );
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', {name: /Ansys Fluent/}));
        expect(await screen.findByText('Choose a project')).toBeInTheDocument();
        await user.click(screen.getByRole('button', {name: 'More job actions'}));
        const reset = await screen.findByRole('menuitem', {name: 'Reset form'});
        expect(reset).not.toHaveAttribute('aria-disabled', 'true');
    });

    it('renders NoSchedulerState when scheduler is not deployed', async () => {
        initSubmitContext(false);
        renderSubmitJob();
        expect(await screen.findByText('Jobs are not set up on this cluster')).toBeInTheDocument();
    });

    it('item 15: auto-selects the sole project when an application has exactly one', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        const oneProject = {
            ...APPLICATION,
            projects: [{project_id: 'p-1', name: 'cfd-aero', title: 'CFD Aero'}],
        };
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [oneProject]} as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        render(
            <MemoryRouter>
                <SubmitJob
                    ideaPageId="submit-job"
                    onPageChange={() => {}}
                    sideNavHeader={{text: 'IDEA', href: '#/'}}
                    sideNavItems={[]}
                    onSideNavChange={() => {}}
                    onFlashbarChange={() => {}}
                    flashbarItems={[]}
                />
            </MemoryRouter>
        );
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', {name: /Ansys Fluent/}));
        expect(await screen.findByText('CFD Aero')).toBeInTheDocument();
        expect(screen.queryByText('Choose a project')).toBeNull();
    });

    it('item 16: does not show "Project is required" error before the user interacts with the form', async () => {
        const context = initSubmitContext();
        const scheduler = context.client().scheduler();
        const twoProjects = {
            ...APPLICATION,
            projects: [
                {project_id: 'p-1', name: 'proj-1', title: 'Project 1'},
                {project_id: 'p-2', name: 'proj-2', title: 'Project 2'},
            ],
        };
        vi.spyOn(scheduler, 'getUserApplications').mockResolvedValue({applications: [twoProjects]} as any);
        vi.spyOn(scheduler, 'getInstanceTypeOptions').mockResolvedValue(INSTANCE_TYPE_OPTIONS as any);
        render(
            <MemoryRouter>
                <SubmitJob
                    ideaPageId="submit-job"
                    onPageChange={() => {}}
                    sideNavHeader={{text: 'IDEA', href: '#/'}}
                    sideNavItems={[]}
                    onSideNavChange={() => {}}
                    onFlashbarChange={() => {}}
                    flashbarItems={[]}
                />
            </MemoryRouter>
        );
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', {name: /Ansys Fluent/}));
        expect(await screen.findByText('Choose a project')).toBeInTheDocument();
        expect(screen.queryByText(/Project is required/i)).toBeNull();
    });

    it('item 26: describes queue sizes in words when instance specs are known', () => {
        const specs = new Map<string, any>([
            ['c8i.4xlarge', {name: 'c8i.4xlarge', default_vcpu_count: 16, memory: {value: 32, unit: 'gib'}}],
            ['r8i.4xlarge', {name: 'r8i.4xlarge', default_vcpu_count: 16, memory: {value: 128, unit: 'gib'}}],
        ]);
        const text = queueRulesText(
            {name: 'normal', instance_types: ['c8i.4xlarge', 'r8i.4xlarge']},
            specs
        );
        expect(text).toBe('Queue normal: 16 vCPU, 32 to 128 GiB.');
        expect(text).not.toContain('c8i.4xlarge');
    });
});

describe('application initials', () => {
    it('reads two letters, never one that looks like a digit', () => {
        expect(appInitials('OpenFOAM')).toBe('OF');
        expect(appInitials('Star CCM')).toBe('SC');
        expect(appInitials('abaqus')).toBe('AB');
    });
});
