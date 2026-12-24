import {render, screen} from '@testing-library/react';
import {arrayCounts, JOB_TABLE_COLUMN_DEFINITIONS, JobInfo, jobShape} from './jobs';
import {SocaJob} from '../../client/data-model';
import {initTestAppContext} from '../../test-support';

const ERROR_MESSAGE = 'SERVICE_QUOTA_NOT_AVAILABLE: service quota not available for instance types';

const statusCell = JOB_TABLE_COLUMN_DEFINITIONS.find((column) => column.id === 'status')!.cell;

const renderStatus = (job: SocaJob) => render(<>{statusCell(job)}</>);

describe('job status column', () => {
    beforeEach(() => {
        initTestAppContext();
    });

    it('separates a job that never ran from a clean run', () => {
        // A legacy terminal record with no disposition or start time uses the
        // deleted fallback rather than looking like a successful run.
        const job: SocaJob = {
            job_id: '2345',
            state: 'finished',
            params: {compute_stack: 'idea-compute-node-2345'}
        };
        renderStatus(job);
        expect(screen.getByText('Deleted')).toBeInTheDocument();
        expect(screen.queryByText('Finished')).toBeNull();
    });

    it('offers the reason on a job that never ran', () => {
        const job: SocaJob = {
            job_id: '2346',
            state: 'finished',
            error_message: ERROR_MESSAGE,
            params: {compute_stack: 'tbd'}
        };
        renderStatus(job);
        expect(screen.queryByText('Queued')).toBeNull();
        expect(screen.getByText('Deleted')).toBeInTheDocument();
        expect(screen.getByText(ERROR_MESSAGE)).toBeInTheDocument();
    });

    it('reports a clean run as finished', () => {
        const job: SocaJob = {
            job_id: '2347',
            state: 'finished',
            exit_status: 0,
            start_time: '2026-08-19T09:00:00Z',
            end_time: '2026-08-19T10:00:00Z',
            params: {compute_stack: 'idea-compute-node-2347'}
        };
        renderStatus(job);
        expect(screen.getByText('Finished')).toBeInTheDocument();
        expect(screen.queryByText('Deleted')).toBeNull();
    });

    it('leaves an active job waiting for capacity as queued', () => {
        const job: SocaJob = {
            job_id: '2348',
            state: 'queued',
            params: {compute_stack: 'tbd'}
        };
        renderStatus(job);
        expect(screen.getByText('Queued')).toBeInTheDocument();
        expect(screen.queryByText('Deleted')).toBeNull();
    });

    it('does not report a deliberate deletion as an error', () => {
        // qdel after the stack was built: terminal, never started, and nothing failed.
        // The red treatment is reserved for failed and held dispositions.
        const markupFor = (job: SocaJob): string => {
            const {container, unmount} = renderStatus(job);
            const markup = container.innerHTML;
            unmount();
            return markup;
        };

        const failed = markupFor({
            job_id: '2350',
            state: 'finished',
            disposition: 'failed',
            error_message: ERROR_MESSAGE,
            params: {compute_stack: 'idea-compute-node-2350'}
        });
        const deleted = markupFor({
            job_id: '2351',
            state: 'finished',
            disposition: 'deleted',
            params: {compute_stack: 'idea-compute-node-2351'}
        });

        expect(failed).toContain('ui-tone--danger');
        expect(deleted).not.toContain('ui-tone--danger');
    });

    it('reports a held job as held rather than as queued', () => {
        // a job held before any capacity existed still reports compute_stack 'tbd'
        const job: SocaJob = {
            job_id: '2351',
            state: 'held',
            comment: 'IDEA: provisioning failed 3 times - job held',
            status_reason: 'Held after attempt 3 of 3: provisioning failed 3 times.',
            provisioning_attempt: 3,
            max_provisioning_attempts: 3,
            queue_time: '2026-08-19T09:00:00Z',
            params: {compute_stack: 'tbd'}
        };
        renderStatus(job);
        expect(screen.queryByText('Queued')).toBeNull();
        expect(screen.getByText(/Held after attempt 3 of 3: provisioning failed 3 times/)).toBeInTheDocument();
        expect(screen.getByText(/held after 3 of 3 attempts/)).toBeInTheDocument();
    });

    it('names the exit code of a failed run', () => {
        renderStatus({
            job_id: '2352',
            state: 'finished',
            exit_status: 137,
            start_time: '2026-08-19T09:00:00Z',
            params: {compute_stack: 'idea-compute-node-2352'}
        });
        expect(screen.getByText('Failed (exit 137)')).toBeInTheDocument();
    });

    it('leaves a running job alone', () => {
        const job: SocaJob = {
            job_id: '2349',
            state: 'running',
            start_time: '2026-08-19T09:00:00Z',
            params: {compute_stack: 'idea-compute-node-2349'}
        };
        renderStatus(job);
        expect(screen.getByText('Running')).toBeInTheDocument();
    });
});

describe('job details once scratch data is gone', () => {
    it('says the scratch folder was removed', () => {
        initTestAppContext();
        render(<JobInfo job={{job_id: '123', state: 'finished', scratch_removed_at: '2026-11-06T10:00:00Z'} as SocaJob}/>);
        expect(screen.getByText('Scratch folder')).toBeInTheDocument();
        expect(screen.getByText(/Removed by scratch cleanup on/)).toBeInTheDocument();
    });

    it('says when the folder was only partly removed', () => {
        initTestAppContext();
        render(<JobInfo job={{job_id: '125', state: 'finished', scratch_partly_removed_at: '2026-11-06T10:00:00Z'} as SocaJob}/>);
        expect(screen.getByText(/Partly removed by scratch cleanup on/)).toBeInTheDocument();
    });

    it('says nothing when the folder was not removed', () => {
        initTestAppContext();
        render(<JobInfo job={{job_id: '124', state: 'finished'} as SocaJob}/>);
        expect(screen.queryByText('Scratch folder')).toBeNull();
    });
});

describe('array jobs and run time in the status column', () => {
    beforeEach(() => {
        initTestAppContext();
    });

    it('reads PBS live counts for a running array as one row', () => {
        const job = {job_id: '41012[]', state: 'subjob_begun', array_state_count: 'Queued:12 Running:46 Exiting:2 Expired:140',
            start_time: '2026-08-19T09:00:00Z', params: {compute_stack: 'c'}} as SocaJob;
        expect(arrayCounts(job)).toEqual({done: 140, failed: 0, running: 48, queued: 12});
        renderStatus(job);
        expect(screen.getByText('Running')).toBeInTheDocument();
        expect(screen.getByText('140 done · 48 running · 12 queued')).toBeInTheDocument();
    });

    it('counts a finished array from its subjob outcomes, failures apart', () => {
        expect(arrayCounts({job_id: '7[]', state: 'finished', subjobs: [
            {job_id: '7[0]', state: 'finished', exit_status: 0},
            {job_id: '7[1]', state: 'finished', exit_status: 3},
            {job_id: '7[2]', state: 'finished', terminated: true},
            {job_id: '7[3]', state: 'finished', exit_status: 0}
        ]})).toEqual({done: 2, failed: 2, running: 0, queued: 0});
    });

    it('has no counts for a plain job or an array the server sent none for', () => {
        expect(arrayCounts({job_id: '41023', state: 'running'})).toBeNull();
        expect(arrayCounts({job_id: '41024[]', state: 'queued'})).toBeNull();
    });

    it('shows a running job against its walltime', () => {
        renderStatus({job_id: '41023', state: 'running', start_time: '2026-08-19T09:00:00Z', end_time: '2026-08-19T11:48:00Z',
            params: {compute_stack: 'c', walltime: '08:00:00'}});
        expect(screen.getByText('2 hr 48 min of 8 hr requested')).toBeInTheDocument();
    });

    it('marks a held job amber with its reason, not red', () => {
        const {container} = renderStatus({job_id: '41040', state: 'held', status_reason: 'magnets-ts budget is 98% used', params: {compute_stack: 'tbd'}});
        expect(screen.getByText('Held')).toBeInTheDocument();
        expect(screen.getByText('magnets-ts budget is 98% used')).toBeInTheDocument();
        expect(container.innerHTML).toContain('ui-tone--warn');
        expect(container.innerHTML).not.toContain('ui-tone--danger');
    });

    it('names an array and its node shape under the job name', () => {
        expect(jobShape({job_id: '41012[]', params: {nodes: 48, instance_types: ['c7i.2xlarge']}})).toBe('array · 48 × c7i.2xlarge');
        expect(jobShape({job_id: '41031', params: {instance_types: ['hpc7a.96xlarge']}})).toBe('hpc7a.96xlarge');
        expect(jobShape({job_id: '41032'})).toBe('');
    });
});
