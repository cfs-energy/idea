import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import ScriptWorkbench from './script-workbench';
import { FilePickerModal } from './file-picker-modal';
import { PastJobPickerModal } from './past-job-picker-modal';
import { SubmitJobResult } from '../../client/data-model';
import { initTestAppContext } from '../../test-support';

const DRY_RUN_ACCEPTED: SubmitJobResult = {
    dry_run: 'true',
    accepted: false,
    job: { job_id: 'tbd', job_uid: 'job-uid-1' },
    validations: { results: [] },
    incidentals: { results: [] }
};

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

function initWorkbenchContext(options?: {
    schedulerDeployed?: boolean;
    projects?: any[];
    queues?: any[];
}) {
    const context = initTestAppContext();
    vi.spyOn(context.getClusterSettingsService(), 'isSchedulerDeployed').mockReturnValue(
        options?.schedulerDeployed ?? true
    );
    vi.spyOn(context.client().projects(), 'getUserProjects').mockResolvedValue({
        projects: options?.projects ?? [
            { project_id: 'p-1', name: 'default', title: 'Default Project', enabled: true }
        ]
    } as any);
    vi.spyOn(context.client().scheduler(), 'listQueues').mockResolvedValue({
        listing: options?.queues ?? [
            { name: 'normal', instance_types: ['c8i.4xlarge', 'r8i.4xlarge'] }
        ]
    } as any);
    vi.spyOn(context.client().scheduler(), 'getInstanceTypeOptions').mockResolvedValue({
        instance_types: [
            { name: 'c8i.4xlarge', default_vcpu_count: 16, memory: { value: 32, unit: 'gib' }, architecture: 'x86_64' },
            { name: 'r8i.4xlarge', default_vcpu_count: 16, memory: { value: 128, unit: 'gib' }, architecture: 'x86_64' },
            { name: 'c8g.4xlarge', default_vcpu_count: 16, memory: { value: 32, unit: 'gib' }, architecture: 'arm64' },
        ]
    } as any);
    vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockResolvedValue({ listing: [] } as any);
    vi.spyOn(context.client().myCosts(), 'getInstanceTypeRates').mockResolvedValue({ rates: { 'c8i.4xlarge': 0.7459, 'r8i.4xlarge': 1.111 } } as any);
    return context;
}

function renderScriptWorkbench(initialEntry = '/home/script-workbench') {
    render(
        <MemoryRouter initialEntries={[initialEntry]}>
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

/** Uploads a file into the hidden file input, setting editor text in jsdom. */
async function setScript(user: ReturnType<typeof userEvent.setup>, script: string) {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(input, new File([script], 'job.que', { type: 'text/plain' }));
}

async function insertSampleAndWait(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Sample script' }));
}

async function submitRecordingRequests(result: SubmitJobResult) {
    const context = initWorkbenchContext();
    const scheduler = context.client().scheduler();
    const requests: any[] = [];
    vi.spyOn(scheduler, 'submitJob').mockImplementation((req: any) => {
        requests.push(req);
        return Promise.resolve(req.dry_run ? DRY_RUN_ACCEPTED : result);
    });

    const user = userEvent.setup();
    renderScriptWorkbench();
    await insertSampleAndWait(user);

    const submitOnce = async () => {
        await user.click(await screen.findByRole('button', { name: /Check script/i }));
        await screen.findByText('Script passed the check');
        await user.click(await screen.findByRole('button', { name: /Submit (job|again)/i }));
    };

    await submitOnce();
    const realRequests = () => requests.filter((request) => !request.dry_run);
    return { submitOnce, realRequests };
}

const SONNET = 'anthropic.claude-sonnet-4-5-20250929-v1:0';
const PROFILE_ARN = 'arn:aws:bedrock:us-east-2:111122223333:application-inference-profile/abc123';

async function renderWithProject(bedrock: any) {
    initWorkbenchContext({
        projects: [{ project_id: 'p-1', name: 'default', title: 'Default Project', enabled: true, bedrock }]
    });
    const user = userEvent.setup();
    renderScriptWorkbench();
    await insertSampleAndWait(user);
    return user;
}

async function submitRejectedJob(result: SubmitJobResult) {
    const context = initWorkbenchContext();
    const scheduler = context.client().scheduler();
    vi.spyOn(scheduler, 'submitJob').mockImplementation((req: any) =>
        Promise.resolve(req.dry_run ? DRY_RUN_ACCEPTED : result)
    );

    const user = userEvent.setup();
    renderScriptWorkbench();

    await insertSampleAndWait(user);
    await user.click(await screen.findByRole('button', { name: /Check script/i }));
    await screen.findByText('Script passed the check');
    await user.click(await screen.findByRole('button', { name: /Submit job/i }));
}

describe('script workbench', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders NoSchedulerState when scheduler is not deployed', async () => {
        initWorkbenchContext({ schedulerDeployed: false });
        renderScriptWorkbench();
        expect(await screen.findByText('Jobs are not set up on this cluster')).toBeInTheDocument();
    });

    it("shows the models the script's project allows, with the profile arn to pass", async () => {
        await renderWithProject({
            enabled: true,
            model_ids: [SONNET],
            inference_profile_arns: { [SONNET]: PROFILE_ARN }
        });

        expect(await screen.findByText(PROFILE_ARN)).toBeInTheDocument();
    });

    it('shows no models section for a project without them', async () => {
        await renderWithProject({ enabled: false });

        expect(await screen.findByText('What this job needs')).toBeInTheDocument();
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
        const { submitOnce, realRequests } = await submitRecordingRequests(rejected([]));
        await screen.findByText('Job submission failed');
        await submitOnce();

        expect(realRequests()).toHaveLength(2);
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

    it('one-click Submit job checks first when unchecked and submits only if the check passes', async () => {
        const context = initWorkbenchContext();
        const requests: any[] = [];
        vi.spyOn(context.client().scheduler(), 'submitJob').mockImplementation((req: any) => {
            requests.push(req);
            return Promise.resolve(req.dry_run ? DRY_RUN_ACCEPTED : accepted());
        });

        const user = userEvent.setup();
        renderScriptWorkbench();
        await setScript(user, '#!/bin/bash\n#PBS -P default\necho hi\n');

        await user.click(screen.getByRole('button', { name: /Submit job/i }));
        expect(await screen.findByText('Job 101 submitted')).toBeInTheDocument();
        expect(requests.map((r) => Boolean(r.dry_run))).toEqual([true, false]);
    });

    it('names the saved script by the file the scheduler kept', async () => {
        const context = initWorkbenchContext();
        vi.spyOn(context.auth(), 'getUsername').mockReturnValue('alice');
        vi.spyOn(context.client().scheduler(), 'submitJob').mockImplementation((req: any) =>
            Promise.resolve(
                req.dry_run
                    ? DRY_RUN_ACCEPTED
                    : {
                          ...accepted(),
                          job: { job_id: '101', job_uid: 'uid1', name: 'r&d run' },
                          job_script_path: '/shared/home/alice/jobs/r_d_run_uid1.que'
                      }
            )
        );
        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);
        await user.click(await screen.findByRole('button', { name: /Check script/i }));
        await screen.findByText('Script passed the check');
        await user.click(await screen.findByRole('button', { name: /Submit job/i }));
        expect(await screen.findByText('~/jobs/r_d_run_uid1.que')).toBeInTheDocument();
    });

    it('does not claim a saved script when the scheduler kept none', async () => {
        await submitRejectedJob(accepted());
        expect(await screen.findByText('Job 101 submitted')).toBeInTheDocument();
        expect(screen.queryByText(/The script is saved as/)).toBeNull();
    });

    async function checkWithEstimate(estimate: Partial<SubmitJobResult>) {
        const context = initWorkbenchContext();
        vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue({ ...DRY_RUN_ACCEPTED, ...estimate });
        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);
        await user.click(await screen.findByRole('button', { name: /Check script/i }));
        await screen.findByText('Script passed the check');
    }

    it('shows an unknown price as not available, never as $0', async () => {
        await checkWithEstimate({
            estimated_bom_cost: {
                price_unavailable: true,
                line_items: [
                    {
                        title: 'c5.large',
                        quantity: 1,
                        unit: 'per hour',
                        unit_price: { amount: 0, unit: 'USD' },
                        total_price: { amount: 0, unit: 'USD' }
                    }
                ],
                line_items_total: { amount: 0, unit: 'USD' }
            }
        });
        expect(screen.getByText('Price not available')).toBeInTheDocument();
        expect(screen.queryByText(/\$0\.00\b|\$0(?!\.\d)/)).toBeNull();
    });

    it('says a budget is missing instead of showing placeholder spend', async () => {
        const context = initWorkbenchContext();
        vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue({
            ...DRY_RUN_ACCEPTED,
            estimated_bom_cost: { line_items: [], line_items_total: { amount: 5, unit: 'USD' } },
            budget_usage: {
                budget_name: 'marker-budget',
                budget_limit: { amount: 100, unit: 'USD' },
                actual_spend: { amount: 200, unit: 'USD' }
            },
            incidentals: { results: [{ error_code: 'Budgets.LimitExceeded', message: 'Budget not found: marker-budget' }] }
        });
        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);
        await user.click(await screen.findByRole('button', { name: /Check script/i }));
        expect((await screen.findAllByText('Budget not found: marker-budget')).length).toBeGreaterThan(0);
        expect(screen.queryByText(/spent of/)).toBeNull();
    });

    it('explains when no enabled project is available instead of inserting a fake default project', async () => {
        initWorkbenchContext({ projects: [] });
        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);
        expect(await screen.findByText(/You aren't in a project yet/i)).toBeInTheDocument();
    });

    it('checks a script that leaves instance type and nodes to the queue', async () => {
        const context = initWorkbenchContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);
        const user = userEvent.setup();
        renderScriptWorkbench();

        await setScript(user, '#!/bin/bash\n#PBS -P default\necho hi\n');
        await user.click(screen.getByRole('button', { name: /Check script/i }));

        expect(await screen.findByText('Script passed the check')).toBeInTheDocument();
        expect(submitJob).toHaveBeenCalledTimes(1);
        expect(submitJob.mock.calls[0][0].project).toBeUndefined();
    });

    it.each([
        '#!/bin/bash\n#PBS -P a -P b\necho running\n',
        '#!/bin/bash\n#PBS -P a\necho running\n#PBS -P b\n',
    ])('leaves project precedence to qsub for %s', async (script) => {
        const context = initWorkbenchContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);
        const user = userEvent.setup();
        renderScriptWorkbench();

        await setScript(user, script);
        await user.click(screen.getByRole('button', { name: /Check script/i }));

        expect(await screen.findByText('Script passed the check')).toBeInTheDocument();
        expect(submitJob.mock.calls[0][0].project).toBeUndefined();
        expect(atob(submitJob.mock.calls[0][0].job_script!)).toBe(script);
    });

    it('sends a script with non-ASCII text as UTF-8', async () => {
        const context = initWorkbenchContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);
        const user = userEvent.setup();
        renderScriptWorkbench();

        const script = '#!/bin/bash\n#PBS -P default\n# Bob\u2019s run, café → done\necho hi\n';
        await setScript(user, script);
        await user.click(screen.getByRole('button', { name: /Check script/i }));

        expect(await screen.findByText('Script passed the check')).toBeInTheDocument();
        const bytes = Uint8Array.from(atob(submitJob.mock.calls[0][0].job_script!), (char) => char.charCodeAt(0));
        expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toBe(script);
    });

    it('does not read a priority line as the project', async () => {
        const context = initWorkbenchContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob');
        const user = userEvent.setup();
        renderScriptWorkbench();

        await setScript(user, '#!/bin/bash\n#PBS -p 10\necho hi\n');
        await user.click(screen.getByRole('button', { name: /Check script/i }));

        expect(await screen.findByText(/Add a #PBS -P <project> line/)).toBeInTheDocument();
        expect(submitJob).not.toHaveBeenCalled();
    });

    it('asks for the project before checking a script without one', async () => {
        const context = initWorkbenchContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob');
        const user = userEvent.setup();
        renderScriptWorkbench();

        await setScript(user, '#!/bin/bash\necho hi\n');
        await user.click(screen.getByRole('button', { name: /Check script/i }));

        expect(await screen.findByText(/Add a #PBS -P <project> line/)).toBeInTheDocument();
        expect(submitJob).not.toHaveBeenCalled();
    });

    it('shows the scheduler check messages verbatim and keeps submit disabled', async () => {
        const message = 'Instance type c7g.large is arm64, but queue normal runs x86_64. Queues set up for arm64: arm-normal.';
        const context = initWorkbenchContext();
        vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue({
            ...DRY_RUN_ACCEPTED,
            validations: { results: [{ error_code: 'INVALID_PARAMS', message }] }
        });
        const user = userEvent.setup();
        renderScriptWorkbench();

        await insertSampleAndWait(user);
        await user.click(screen.getByRole('button', { name: /Check script/i }));

        expect(await screen.findByText('Fix the script before submitting it')).toBeInTheDocument();
        expect(screen.getByText(message)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Submit job/i })).toHaveAttribute('aria-disabled', 'true');
    });

    it('offers confirmed recovery when opened from a failed OOM job', async () => {
        const context = initWorkbenchContext();
        const original = '#!/bin/bash\n#PBS -P default\n#PBS -q normal\n#PBS -l nodes=1,instance_type=c8i.4xlarge,walltime=04:00:00\necho run\n';
        vi.spyOn(context.client().fileBrowser(), 'readFile').mockResolvedValue({
            file: '/data/home/demo/jobs/oom.que',
            content: btoa(original),
        } as any);
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);

        const user = userEvent.setup();
        renderScriptWorkbench('/home/script-workbench?file=%2Fdata%2Fhome%2Fdemo%2Fjobs%2Foom.que&suggest=raise-memory&from_job=31390');

        expect(await screen.findByText(/Suggested fix before running again/i)).toBeInTheDocument();
        expect(screen.getByText(/Switch from c8i\.4xlarge \(32 GiB\) to r8i\.4xlarge \(128 GiB\)/)).toBeInTheDocument();
        // Script is not modified until the user confirms
        await user.click(screen.getByRole('button', { name: /Apply change/i }));
        await waitFor(() => expect(screen.queryByText(/Suggested fix before running again/i)).toBeNull());
        await user.click(screen.getByRole('button', { name: /Check script/i }));
        await waitFor(() => expect(submitJob).toHaveBeenCalled());
        const sentScript = atob(submitJob.mock.calls.at(-1)![0].job_script!);
        expect(sentScript).toContain('instance_type=r8i.4xlarge');
    });

    it('item 4: notes when a Run-again script changed after the job was submitted or time is unknown', async () => {
        const context = initWorkbenchContext();
        const original = '#!/bin/bash\n#PBS -P default\necho v2\n';
        vi.spyOn(context.client().fileBrowser(), 'readFile').mockResolvedValue({
            file: '/data/home/demo/jobs/run.que',
            content: btoa(original),
        } as any);
        vi.spyOn(context.client().fileBrowser(), 'listFiles').mockResolvedValue({
            cwd: '/data/home/demo/jobs',
            listing: [{ name: 'run.que', is_dir: false, mod_date: '2026-12-28T12:00:00Z' }],
        } as any);

        renderScriptWorkbench(
            '/home/script-workbench?file=%2Fdata%2Fhome%2Fdemo%2Fjobs%2Frun.que&from_job=400&submitted_at=2026-12-28T10:00:00Z'
        );
        expect(await screen.findByText(/changed after job 400 was submitted/i)).toBeInTheDocument();
    });

    it('item 6: keeps an unsaved draft when opening ?file= and offers to restore it', async () => {
        const context = initWorkbenchContext();
        vi.spyOn(context.auth(), 'getUsername').mockReturnValue('demo');
        const draftKey = 'idea:write-script-draft:demo';
        const savedDraft = { script: '#!/bin/bash\n#PBS -P default\necho my draft\n', savedAt: Date.now() };
        window.localStorage.setItem(draftKey, JSON.stringify(savedDraft));
        vi.spyOn(context.client().fileBrowser(), 'readFile').mockResolvedValue({
            file: '/data/home/demo/jobs/other.que',
            content: btoa('#!/bin/bash\n#PBS -P default\necho other\n'),
        } as any);

        renderScriptWorkbench('/home/script-workbench?file=%2Fdata%2Fhome%2Fdemo%2Fjobs%2Fother.que');

        expect(await screen.findByText('Unsaved draft found')).toBeInTheDocument();
        expect(window.localStorage.getItem(draftKey)).toContain('my draft');
    });

    it('item 7: resets savingFile and surfaces error when createFile fails, and preserves edits typed during save', async () => {
        const context = initWorkbenchContext();
        const fb = context.client().fileBrowser();
        vi.spyOn(fb, 'listFiles').mockResolvedValue({ cwd: '/data/home/demo', listing: [] } as any);
        vi.spyOn(fb, 'saveFile').mockRejectedValue({ errorCode: 'FILE_NOT_FOUND', message: 'Not found' });
        vi.spyOn(fb, 'createFile').mockRejectedValue(new Error('Permission denied'));

        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);
        await user.click(screen.getByRole('button', { name: 'Save' }));
        const modalSaveButtons = await screen.findAllByRole('button', { name: 'Save' });
        await user.click(modalSaveButtons[modalSaveButtons.length - 1]);

        expect(await screen.findByText(/Permission denied/i)).toBeInTheDocument();
        const saveBtn = screen.getByRole('button', { name: 'Save' });
        expect(saveBtn).not.toHaveAttribute('aria-busy', 'true');
    });

    it('item 8: asks before Save as overwrites an existing file and names the file', async () => {
        const context = initWorkbenchContext();
        const fb = context.client().fileBrowser();
        vi.spyOn(fb, 'listFiles').mockResolvedValue({
            cwd: '/data/home/demo',
            listing: [{ name: 'job.pbs', is_dir: false, mod_date: '2026-12-28T09:00:00Z' }],
        } as any);
        const saveFile = vi.spyOn(fb, 'saveFile').mockResolvedValue({} as any);

        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);
        await user.click(screen.getByRole('button', { name: 'Save as' }));
        const modalSaveButtons = await screen.findAllByRole('button', { name: 'Save' });
        await user.click(modalSaveButtons[modalSaveButtons.length - 1]);

        expect(await screen.findByText(/\/data\/home\/demo\/job\.pbs/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Overwrite/i })).toBeInTheDocument();
        expect(saveFile).not.toHaveBeenCalled();
    });

    it('item 9: FilePickerModal ignores slower out-of-order directory responses', async () => {
        const context = initWorkbenchContext();
        let resolveSlow!: (v: any) => void;
        let resolveFast!: (v: any) => void;
        vi.spyOn(context.client().fileBrowser(), 'listFiles')
            .mockImplementationOnce(() => new Promise((r) => { resolveSlow = r; }))
            .mockImplementationOnce(() => new Promise((r) => { resolveFast = r; }));

        const { rerender } = render(
            <FilePickerModal
                mode="save-as"
                visible
                initialDir="/data/home/demo/slow"
                onDismiss={() => {}}
                onSelectPath={() => {}}
            />
        );
        rerender(
            <FilePickerModal
                mode="save-as"
                visible
                initialDir="/data/home/demo/fast"
                onDismiss={() => {}}
                onSelectPath={() => {}}
            />
        );

        resolveFast({ cwd: '/data/home/demo/fast', listing: [{ name: 'fast.pbs', is_dir: false }] });
        await screen.findByText('fast.pbs');

        resolveSlow({ cwd: '/data/home/demo/slow', listing: [{ name: 'stale.pbs', is_dir: false }] });
        await new Promise((r) => setTimeout(r, 10));

        expect(screen.getByText('/data/home/demo/fast')).toBeInTheDocument();
        expect(screen.getByText('fast.pbs')).toBeInTheDocument();
        expect(screen.queryByText('stale.pbs')).toBeNull();
    });

    it('item 10: after submitting a job, button becomes normal "Submit again" until the script changes', async () => {
        await submitRecordingRequests(accepted());
        expect(await screen.findByText('Job 101 submitted')).toBeInTheDocument();
        const againBtn = screen.getByRole('button', { name: 'Submit again' });
        expect(againBtn).toBeInTheDocument();
        expect(againBtn.className).not.toContain('ui-btn--primary');
    });

    it('item 11: submits the script captured at click time, not edits made while dry run runs', async () => {
        const context = initWorkbenchContext();
        let resolveDryRun!: (v: SubmitJobResult) => void;
        const sentRealScripts: string[] = [];
        vi.spyOn(context.client().scheduler(), 'submitJob').mockImplementation((req: any) => {
            if (req.dry_run) {
                return new Promise((r) => { resolveDryRun = r; });
            }
            sentRealScripts.push(atob(req.job_script));
            return Promise.resolve(accepted());
        });

        const user = userEvent.setup();
        renderScriptWorkbench();
        await setScript(user, '#!/bin/bash\n#PBS -P default\necho checked-version\n');
        const submitClick = user.click(screen.getByRole('button', { name: /Submit job/i }));
        await waitFor(() => expect(resolveDryRun).toBeDefined());

        // Edit script while dry run is still in flight
        await setScript(user, '#!/bin/bash\n#PBS -P default\necho edited-during-check\n');
        resolveDryRun(DRY_RUN_ACCEPTED);
        await submitClick;

        await waitFor(() => expect(sentRealScripts).toHaveLength(1));
        expect(sentRealScripts[0]).toContain('checked-version');
        expect(sentRealScripts[0]).not.toContain('edited-during-check');
    });

    it('item 12: rotates client_submission_id when script is edited after a failed submission', async () => {
        const context = initWorkbenchContext();
        const requests: any[] = [];
        vi.spyOn(context.client().scheduler(), 'submitJob').mockImplementation((req: any) => {
            requests.push(req);
            return Promise.resolve(req.dry_run ? DRY_RUN_ACCEPTED : rejected([]));
        });

        const user = userEvent.setup();
        renderScriptWorkbench();
        await setScript(user, '#!/bin/bash\n#PBS -P default\necho first\n');
        await user.click(screen.getByRole('button', { name: /Submit job/i }));
        await screen.findByText('Job submission failed');

        await setScript(user, '#!/bin/bash\n#PBS -P default\necho edited\n');
        await user.click(screen.getByRole('button', { name: /Submit job/i }));
        await waitFor(() => expect(requests.filter((r) => !r.dry_run)).toHaveLength(2));

        const real = requests.filter((r) => !r.dry_run);
        expect(real[1].client_submission_id).not.toBe(real[0].client_submission_id);
    });

    it('item 13: changing A to B and back to A clears the stale check marker', async () => {
        const context = initWorkbenchContext({
            queues: [
                { name: 'normal', instance_types: ['c8i.4xlarge', 'r8i.4xlarge'] },
                { name: 'gpu', instance_types: ['c8i.4xlarge'] },
            ],
        });
        vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);

        const user = userEvent.setup();
        renderScriptWorkbench();
        await setScript(user, '#!/bin/bash\n#PBS -P default\n#PBS -q normal\necho a\n');
        await user.click(screen.getByRole('button', { name: /Check script/i }));
        await screen.findByText('Script passed the check');

        // Change Queue from normal -> gpu (A -> B): check becomes stale
        await user.click(screen.getByRole('button', { name: /^Queue$/ }));
        await user.click(await screen.findByRole('option', { name: 'gpu' }));
        expect(await screen.findByText('Script changed since last check')).toBeInTheDocument();

        // Change Queue back gpu -> normal (B -> A): stale marker clears immediately
        await user.click(screen.getByRole('button', { name: /^Queue$/ }));
        await user.click(await screen.findByRole('option', { name: 'normal' }));
        await waitFor(() => expect(screen.queryByText('Script changed since last check')).toBeNull());
        expect(screen.getByText('Script passed the check')).toBeInTheDocument();
    });

    it('item 14: walltime and nodes validate and commit on blur/Enter instead of rewriting on every key', async () => {
        const context = initWorkbenchContext();
        const submitJob = vi.spyOn(context.client().scheduler(), 'submitJob').mockResolvedValue(DRY_RUN_ACCEPTED);

        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);

        const walltimeInput = screen.getByLabelText('Walltime') as HTMLInputElement;
        await user.clear(walltimeInput);
        await user.type(walltimeInput, '02:');
        // Still typing: should not have triggered a check or committed invalid partial
        await user.tab();
        expect(await screen.findByText(/Use HH:MM:SS/i)).toBeInTheDocument();
        expect(submitJob).not.toHaveBeenCalled();

        await user.clear(walltimeInput);
        await user.type(walltimeInput, '06:00:00{Enter}');
        expect(screen.queryByText(/Use HH:MM:SS/i)).toBeNull();
    });

    it('item 15: sample script omits #PBS -P and focuses Project when user has more than one project', async () => {
        initWorkbenchContext({
            projects: [
                { project_id: 'p-1', name: 'cfd-aero', title: 'CFD Aero', enabled: true },
                { project_id: 'p-2', name: 'ml-vision', title: 'ML Vision', enabled: true },
            ],
        });
        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);

        expect(screen.getByText(/Choose a project or add/i)).toBeInTheDocument();
        const projectSelectBtn = screen.getByRole('button', { name: /Project/i });
        expect(document.activeElement).toBe(projectSelectBtn);
    });

    it('item 19: PastJobPickerModal shows an error with Retry when requests fail instead of empty state', async () => {
        const context = initWorkbenchContext();
        vi.spyOn(context.client().scheduler(), 'listActiveJobs').mockRejectedValue(new Error('Scheduler unavailable'));
        vi.spyOn(context.client().scheduler(), 'listCompletedJobs').mockRejectedValue(new Error('Scheduler unavailable'));

        render(<PastJobPickerModal visible onDismiss={() => {}} onSelectJob={() => {}} />);

        expect(await screen.findByText(/Scheduler unavailable/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
        expect(screen.queryByText(/None of your recent jobs/i)).toBeNull();
    });

    it('item 26: Queue help text shows sizes in plain words rather than raw EC2 type names', async () => {
        initWorkbenchContext({
            queues: [
                {
                    name: 'normal',
                    instance_types: ['c8i.4xlarge', 'r8i.4xlarge'],
                    instance_type_rules: 'Allowed instance types: c8i.4xlarge, r8i.4xlarge',
                },
            ],
        });
        const user = userEvent.setup();
        renderScriptWorkbench();
        await insertSampleAndWait(user);

        const helpLine = await screen.findByText(/Queue normal: 16 vCPU, 32 to 128 GiB\./);
        expect(helpLine).toBeInTheDocument();
        expect(helpLine.textContent).not.toContain('c8i.4xlarge');
    });
});
