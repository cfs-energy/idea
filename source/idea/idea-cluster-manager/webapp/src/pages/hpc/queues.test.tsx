import {render, screen} from '@testing-library/react';
import {HPC_QUEUE_TABLE_COLUMN_DEFINITIONS, limitReached, noLimitIfZero, QUEUE_CARD_COLUMNS, queueColumns, queueLimitLine} from './queues';
import {HpcQueueProfile} from '../../client/data-model';

const status = (queue: HpcQueueProfile) => HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.find(column => column.id === 'status')!.cell(queue);

it('shows a queue at its limit as a warning with what waits and how much of the limit is in use', () => {
    render(status({enabled: true, status: 'blocked', queue_size: 7, limit_info: {limit_type: 'max_provisioned_instances', queue_threshold: 20, queue_current: 12, group_threshold: 30, group_current: 28}}));
    expect(screen.getByText('At instance limit')).toBeInTheDocument();
    expect(screen.getByText('7 queued · 12 of 20 machines · group 28 of 30')).toBeInTheDocument();
    expect(screen.queryByText('Blocked')).toBeNull();
});

it('names the running-jobs limit, and calls it reached only when the numbers say so', () => {
    const queue: HpcQueueProfile = {enabled: true, status: 'blocked', queue_size: 3, limit_info: {limit_type: 'max_running_jobs', queue_threshold: 400, queue_current: 8}};
    render(status(queue));
    expect(screen.getByText('At running-jobs limit')).toBeInTheDocument();
    expect(limitReached(queue)).toBe(false);
    expect(limitReached({limit_info: {queue_threshold: 400, queue_current: 400}})).toBe(true);
});

it('shows a queue the scheduler has not reported as enabled, not at a limit', () => {
    render(status({enabled: true, status: 'enabled', queue_size: 0}));
    expect(screen.queryByText(/limit/)).toBeNull();
    expect(screen.getByText('Enabled')).toBeInTheDocument();
    expect(screen.getByTitle('The scheduler has not reported this queue yet')).toBeInTheDocument();
});

it('preserves zero usage and tolerates missing limits', () => {
    expect(queueLimitLine({queue_size: 0, limit_info: {queue_threshold: 20, queue_current: 0}})).toBe('0 queued · 0 of 20 in use');
    expect(queueLimitLine({})).toBe('– queued · – of – in use');
});

it('has one state column: a disabled queue says so there, and no second Enabled column', () => {
    const ids = HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.map(column => column.id);
    expect(ids).not.toContain('is-enabled');
    expect(HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.find(entry => entry.id === 'status')!.header).toBe('State');
    render(status({enabled: false, status: 'disabled', queue_size: 4}));
    expect(screen.getByText('Disabled')).toBeInTheDocument();
});

it('shows what waits and the instance types, end-aligned numbers in mono', () => {
    const waiting = HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.find(entry => entry.id === 'waiting')!;
    expect(waiting.align).toBe('end');
    const {container} = render(<>{waiting.cell({enabled: true, queue_size: 7})}{HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.find(entry => entry.id === 'instance-types')!.cell({default_job_params: {instance_types: ['c8i.4xlarge', 'm8i.4xlarge']}})}</>);
    expect(container.textContent).toBe('7c8i.4xlarge, m8i.4xlarge');
});

it('says All projects for a profile open to every project', () => {
    const projects = queueColumns(3).find(entry => entry.id === 'projects')!;
    render(projects.cell({projects: [{title: 'A'}, {title: 'B'}, {title: 'C'}]}));
    expect(screen.getByText('All projects')).toHaveAttribute('title', 'A, B, C');
});

it('names up to two projects and counts more, with every name on hover', () => {
    const projects = HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.find(entry => entry.id === 'projects')!;
    const {rerender} = render(projects.cell({projects: [{title: 'Crash', name: 'crash'}, {title: 'Aero', name: 'aero'}]}));
    expect(screen.getByText('Crash, Aero')).toBeInTheDocument();
    rerender(projects.cell({projects: [{title: 'A'}, {title: 'B'}, {title: 'C'}]}));
    expect(screen.getByText('3 projects')).toHaveAttribute('title', 'A, B, C');
});

it('makes a phone card of title, queues, the state across the card without a label, what waits and the types', () => {
    const ids = HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.map(column => column.id);
    expect(QUEUE_CARD_COLUMNS.every(id => ids.includes(id))).toBe(true);
    expect(HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.find(column => column.id === 'status')!.cardSpan).toBe('full');
    expect(HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.find(column => column.id === 'status')!.cardLabel).toBe(false);
});

it('says a limit of 0 is no limit, and leaves any other limit alone', () => {
    expect(noLimitIfZero(0)).toBe('No limit');
    expect(noLimitIfZero(8)).toBe(8);
    expect(noLimitIfZero(undefined)).toBeUndefined();
});

it('says whether jobs wait for machines, not "Idle", and counts what waits on a disabled profile', () => {
    const waiting = HPC_QUEUE_TABLE_COLUMN_DEFINITIONS.find(entry => entry.id === 'waiting')!;
    const {container, rerender} = render(<>{status({enabled: true, status: 'idle', queue_size: 0})}</>);
    expect(screen.getByText('Nothing waiting')).toBeInTheDocument();
    expect(screen.queryByText('Idle')).toBeNull();
    rerender(<>{status({enabled: true, status: 'active', queue_size: 2})}</>);
    expect(screen.getByText('Provisioning')).toBeInTheDocument();
    rerender(<>{waiting.cell({enabled: false, status: 'disabled', queue_size: 3})}</>);
    expect(container.textContent).toBe('3');
});
