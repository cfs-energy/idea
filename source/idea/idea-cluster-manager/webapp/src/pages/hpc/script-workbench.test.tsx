import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import ScriptWorkbench from './script-workbench';
import { SubmitJobResult } from '../../client/data-model';
import { initTestAppContext } from '../../test-support';

const DRY_RUN_ACCEPTED: SubmitJobResult = {
    dry_run: 'true',
    accepted: false,
    job: { job_id: 'tbd', job_uid: 'job-uid-1' },
    validations: { results: [] },
    incidentals: { results: [] }
};

/** Scheduler.SubmitJob answers a rejection with a successful API envelope: accepted is false, the job
 * keeps its placeholder id and the reasons are in validations/incidentals. */
function rejected(results: { error_code: string; message: string }[]): SubmitJobResult {
    return {
        accepted: false,
        job: { job_id: 'tbd', job_uid: 'job-uid-1' },
        validations: { results: results },
        incidentals: { results: [] }
    };
}

function accepted(): SubmitJobResult {
    return {
        accepted: true,
        job: { job_id: '101', job_uid: 'job-uid-1' },
        validations: { results: [] },
        incidentals: { results: [] }
    };
}

/** Records every SubmitJob request so the submission id can be inspected. A real submit clears the
 * dry-run state, so each retry goes through Dry Run again, as it does in the ui. */
async function submitRecordingRequests(result: SubmitJobResult) {
    const context = initTestAppContext();
    const scheduler = context.client().scheduler();
    const requests: any[] = [];
    vi.spyOn(scheduler, 'submitJob').mockImplementation((req: any) => {
        requests.push(req);
        return Promise.resolve(req.dry_run ? DRY_RUN_ACCEPTED : result);
    });

    const user = userEvent.setup();
    renderScriptWorkbench();
    await user.click(await screen.findByRole('button', {name: 'Open'}));
    await user.click(await screen.findByRole('menuitem', {name: 'Insert sample script'}));

    const submitOnce = async () => {
        await user.click(await screen.findByRole('button', { name: /Check script/i }));
        await screen.findByText('Script passed the check');
        await user.click(await screen.findByRole('button', { name: /Submit job/i }));
    };

    await submitOnce();
    const realRequests = () => requests.filter((request) => !request.dry_run);
    return { submitOnce, realRequests };
}

const SONNET = 'anthropic.claude-sonnet-4-5-20250929-v1:0';
const PROFILE_ARN = 'arn:aws:bedrock:us-east-2:111122223333:application-inference-profile/abc123';

/** The sample script names project "default", so the stub answers with a project of that name. */
async function renderWithProject(bedrock: any) {
    const context = initTestAppContext();
    vi.spyOn(context.client().projects(), 'getUserProjects').mockResolvedValue({
        projects: [{project_id: 'p-1', name: 'default', title: 'Default Project', bedrock}]
    });
    const user = userEvent.setup();
    renderScriptWorkbench();
    await user.click(await screen.findByRole('button', {name: 'Open'}));
    await user.click(await screen.findByRole('menuitem', {name: 'Insert sample script'}));
    return user;
}

/** The code editor is ace, which jsdom cannot type into; uploading a file sets the script the same way. */
async function setScript(user: ReturnType<typeof userEvent.setup>, script: string) {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(input, new File([script], 'job.que', {type: 'text/plain'}));
}

function renderScriptWorkbench() {
    render(
        <MemoryRouter>
            <ScriptWorkbench
                ideaPageId="script-workbench"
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

async function submitRejectedJob(result: SubmitJobResult) {
    const context = initTestAppContext();
    const scheduler = context.client().scheduler();
    vi.spyOn(scheduler, 'submitJob').mockImplementation((req: any) =>
        Promise.resolve(req.dry_run ? DRY_RUN_ACCEPTED : result)
    );

    const user = userEvent.setup();
    renderScriptWorkbench();

    await user.click(await screen.findByRole('button', {name: 'Open'}));
    await user.click(await screen.findByRole('menuitem', {name: 'Insert sample script'}));
    await user.click(await screen.findByRole('button', { name: /Check script/i }));
    await screen.findByText('Script passed the check');
    await user.click(await screen.findByRole('button', { name: /Submit job/i }));
}

describe('script workbench', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("shows the models the script's project allows, with the profile arn to pass", async () => {
        await renderWithProject({
            enabled: true,
            model_ids: [SONNET],
            inference_profile_arns: {[SONNET]: PROFILE_ARN}
        });

        expect(await screen.findByText(PROFILE_ARN)).toBeInTheDocument();
    });

    it('shows no models section for a project without them', async () => {
        await renderWithProject({enabled: false});

        await screen.findByText('#PBS -P <project>');
        // the section itself must be absent, not merely empty: a rendered "--" would still pass an
        // assertion that only looks for the arn.
        expect(screen.queryByText('AI Models')).toBeNull();
        expect(screen.queryByText(PROFILE_ARN)).toBeNull();
    });
    it('reports a rejected job submission and its reasons', async () => {
        await submitRejectedJob(
            rejected([
                { error_code: 'BUDGET_LIMIT_EXCEEDED', message: 'Project budget has been exhausted.' }
            ])
        );

        expect(await screen.findByText('Job submission failed')).toBeInTheDocument();
        expect(await screen.findByText('Project budget has been exhausted.')).toBeInTheDocument();
    });

    it('reports a rejected job submission that carries no reason', async () => {
        await submitRejectedJob(rejected([]));

        expect(await screen.findByText('Job submission failed')).toBeInTheDocument();
        expect(
            await screen.findByText('The scheduler did not return a reason. Contact your cluster administrator.')
        ).toBeInTheDocument();
    });
    it('sends a client_submission_id so the server can deduplicate', async () => {
        const { realRequests } = await submitRecordingRequests(accepted());

        expect(realRequests()).toHaveLength(1);
        expect(realRequests()[0].client_submission_id).toBeTruthy();
    });

    it('reuses the submission id when a failed submission is retried', async () => {
        // the case the dedupe exists for: the first attempt did not queue a job, so the retry
        // has to carry the same id or it becomes a second job
        const { submitOnce, realRequests } = await submitRecordingRequests(rejected([]));
        await screen.findByText('Job submission failed');
        await submitOnce();

        expect(realRequests()).toHaveLength(2);
        // truthy first: two requests that both omit the id would compare equal and prove nothing
        expect(realRequests()[0].client_submission_id).toBeTruthy();
        expect(realRequests()[1].client_submission_id).toBe(
            realRequests()[0].client_submission_id
        );
    });

    it('takes a new submission id once a job has been queued', async () => {
        const { submitOnce, realRequests } = await submitRecordingRequests(accepted());
        await submitOnce();

        expect(realRequests()).toHaveLength(2);
        expect(realRequests()[1].client_submission_id).not.toBe(
            realRequests()[0].client_submission_id
        );
    });

    it('names the saved script by the file the scheduler kept', async () => {
        await submitRejectedJob({...accepted(), job: {job_id: '101', job_uid: 'uid1', name: 'r&d run'}, job_script_path: '/shared/home/alice/jobs/r_d_run_uid1.que'});
        expect(await screen.findByText('~/jobs/r_d_run_uid1.que')).toBeInTheDocument();
    });

    it('does not claim a saved script when the scheduler kept none', async () => {
        await submitRejectedJob(accepted());
        expect(await screen.findByText('Job 101 submitted')).toBeInTheDocument();
        expect(screen.queryByText(/The script is saved as/)).toBeNull();
    });

    async function checkWithEstimate(estimate: Partial<SubmitJobResult>) {
        const context = initTestAppContext();
        vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue({...DRY_RUN_ACCEPTED, ...estimate});
        const user = userEvent.setup();
        renderScriptWorkbench();
        await user.click(await screen.findByRole('button', {name: 'Open'}));
    await user.click(await screen.findByRole('menuitem', {name: 'Insert sample script'}));
        await user.click(await screen.findByRole('button', {name: /Check script/i}));
        await screen.findByText('Script passed the check');
    }

    it('shows an unknown price as not available, never as $0', async () => {
        await checkWithEstimate({estimated_bom_cost: {
            price_unavailable: true,
            line_items: [{title: 'c5.large', quantity: 1, unit: 'per hour', unit_price: {amount: 0, unit: 'USD'}, total_price: {amount: 0, unit: 'USD'}}],
            line_items_total: {amount: 0, unit: 'USD'}
        }});
        expect(screen.getByText('Price not available')).toBeInTheDocument();
        expect(screen.queryByText(/\$0/)).toBeNull();
    });

    it('says a budget is missing instead of showing placeholder spend', async () => {
        // the scheduler's answer for a project whose budget is gone: placeholder figures plus an incidental
        const context = initTestAppContext();
        vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue({...DRY_RUN_ACCEPTED,
            estimated_bom_cost: {line_items: [], line_items_total: {amount: 5, unit: 'USD'}},
            budget_usage: {budget_name: 'marker-budget', budget_limit: {amount: 100, unit: 'USD'}, actual_spend: {amount: 200, unit: 'USD'}},
            incidentals: {results: [{error_code: 'Budgets.LimitExceeded', message: 'Budget not found: marker-budget'}]}
        });
        const user = userEvent.setup();
        renderScriptWorkbench();
        await user.click(await screen.findByRole('button', {name: 'Open'}));
    await user.click(await screen.findByRole('menuitem', {name: 'Insert sample script'}));
        await user.click(await screen.findByRole('button', {name: /Check script/i}));
        expect(await screen.findByText('Budget not found: marker-budget')).toBeInTheDocument();
        expect(screen.queryByText(/spent of/)).toBeNull();
    });

    it('lists the directives without marking optional ones as errors', async () => {
        initTestAppContext();
        renderScriptWorkbench();

        expect(await screen.findByText('#PBS -P <project>')).toBeInTheDocument();
        expect(screen.getByText("Optional. The queue's default instance types are used if omitted.")).toBeInTheDocument();
        expect(screen.queryByText(/directive is required/)).toBeNull();
    });

    it('checks a script that leaves instance type and nodes to the queue', async () => {
        const context = initTestAppContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);
        const user = userEvent.setup();
        renderScriptWorkbench();

        await setScript(user, '#!/bin/bash\n#PBS -P default\necho hi\n');
        await user.click(screen.getByRole('button', {name: /Check script/i}));

        expect(await screen.findByText('Script passed the check')).toBeInTheDocument();
        expect(submitJob).toHaveBeenCalledTimes(1);
        expect(submitJob.mock.calls[0][0].project).toBeUndefined();
    });

    it.each([
        '#!/bin/bash\n#PBS -P a -P b\necho running\n',
        '#!/bin/bash\n#PBS -P a\necho running\n#PBS -P b\n',
    ])('leaves project precedence to qsub for %s', async (script) => {
        const context = initTestAppContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);
        const user = userEvent.setup();
        renderScriptWorkbench();

        await setScript(user, script);
        await user.click(screen.getByRole('button', {name: /Check script/i}));

        expect(await screen.findByText('Script passed the check')).toBeInTheDocument();
        expect(submitJob.mock.calls[0][0].project).toBeUndefined();
        expect(atob(submitJob.mock.calls[0][0].job_script!)).toBe(script);
    });

    // the scheduler decodes job_script as UTF-8: a curly apostrophe made btoa throw and é went as one byte
    it('sends a script with non-ASCII text as UTF-8', async () => {
        const context = initTestAppContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);
        const user = userEvent.setup();
        renderScriptWorkbench();

        const script = '#!/bin/bash\n#PBS -P default\n# Bob\u2019s run, café → done\necho hi\n';
        await setScript(user, script);
        await user.click(screen.getByRole('button', {name: /Check script/i}));

        expect(await screen.findByText('Script passed the check')).toBeInTheDocument();
        const bytes = Uint8Array.from(atob(submitJob.mock.calls[0][0].job_script!), (char) => char.charCodeAt(0));
        expect(new TextDecoder('utf-8', {fatal: true}).decode(bytes)).toBe(script);
    });

    it('does not read a priority line as the project', async () => {
        const context = initTestAppContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob');
        const user = userEvent.setup();
        renderScriptWorkbench();

        await setScript(user, '#!/bin/bash\n#PBS -p 10\necho hi\n');
        await user.click(screen.getByRole('button', {name: /Check script/i}));

        expect(await screen.findByText(/Add a #PBS -P <project> line/)).toBeInTheDocument();
        expect(submitJob).not.toHaveBeenCalled();
    });

    it('asks for the project before checking a script without one', async () => {
        const context = initTestAppContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob');
        const user = userEvent.setup();
        renderScriptWorkbench();

        await setScript(user, '#!/bin/bash\necho hi\n');
        await user.click(screen.getByRole('button', {name: /Check script/i}));

        expect(await screen.findByText(/Add a #PBS -P <project> line/)).toBeInTheDocument();
        expect(submitJob).not.toHaveBeenCalled();
    });

    it('shows the scheduler check messages verbatim and keeps submit disabled', async () => {
        const message = 'Instance type c7g.large is arm64, but queue normal runs x86_64. Queues set up for arm64: arm-normal.';
        const context = initTestAppContext();
        vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue({
            ...DRY_RUN_ACCEPTED,
            validations: {results: [{error_code: 'INVALID_PARAMS', message}]}
        });
        const user = userEvent.setup();
        renderScriptWorkbench();

        await user.click(await screen.findByRole('button', {name: 'Open'}));
    await user.click(await screen.findByRole('menuitem', {name: 'Insert sample script'}));
        await user.click(screen.getByRole('button', {name: /Check script/i}));

        expect(await screen.findByText('Fix the script before submitting it')).toBeInTheDocument();
        expect(screen.getByText(message)).toBeInTheDocument();
        expect(screen.getByRole('button', {name: /Submit job/i})).toHaveAttribute('aria-disabled', 'true');
    });
});

it('shows rules for the queue named in the script', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.client().scheduler(), 'listQueues').mockResolvedValue({listing: [
        {name: 'normal', instance_type_rules: 'Allowed instance types: c5 (large, xlarge).'},
        {name: 'arm', instance_type_rules: 'Allowed instance types: c8g (all sizes). Excluded: c8g (large).'},
    ]} as any);
    renderScriptWorkbench();
    const user = userEvent.setup();
    await setScript(user, '#!/bin/bash\n#PBS -q arm\n#PBS -l instance_type=c8g.large\n');
    expect(await screen.findByText('Queue arm. Allowed instance types: c8g (all sizes). Excluded: c8g (large).')).toBeVisible();
    await setScript(user, '#!/bin/bash\n#PBS -q normal\n');
    expect(await screen.findByText('Queue normal. Allowed instance types: c5 (large, xlarge).')).toBeVisible();
    expect(screen.queryByText(/^Queue arm\./)).toBeNull();
    vi.restoreAllMocks();
});
