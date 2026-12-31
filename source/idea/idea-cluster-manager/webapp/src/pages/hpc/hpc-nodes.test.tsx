import {render, waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import HpcNodes, {NODE_CARD_COLUMNS, nodeCostSoFar, nodeState, nodeUptimeSeconds} from './hpc-nodes';
import {initTestAppContext} from '../../test-support';

const props: any = {ideaPageId: 'nodes', onPageChange: () => {}, sideNavHeader: {text: 'IDEA', href: '#/'}, sideNavItems: [], onSideNavChange: () => {}, onFlashbarChange: () => {}, flashbarItems: []};

it('filters nodes on launch time, not on no field at all', async () => {
    const context = initTestAppContext();
    const listNodes = vi.spyOn(context.client().schedulerAdmin(), 'listNodes').mockResolvedValue({listing: []} as any);
    render(<MemoryRouter><HpcNodes {...props}/></MemoryRouter>);
    await waitFor(() => expect(listNodes).toHaveBeenCalled());
    expect(listNodes.mock.calls[0][0].date_range?.key).toBe('launch_time');
    expect(listNodes.mock.calls[0][0].date_range?.start).toBeTruthy();
});

describe('node columns', () => {
    const NOW = new Date('2026-12-10T12:00:00Z');
    it('tells busy from idle and down, and spot from on-demand', () => {
        expect(nodeState({states: ['job-busy']})).toEqual({label: 'Busy', type: 'success'});
        expect(nodeState({states: ['free']})).toEqual({label: 'Idle', type: 'warning'});
        expect(nodeState({states: ['down']}).label).toBe('Down');
        expect(nodeState({states: ['job-busy'], terminated: true}).label).toBe('Terminated');
    });

    it('prices a node from its uptime and its type\'s rate, and never at zero without a rate', () => {
        const node = {instance_type: 'c8i.4xlarge', launch_time: '2026-12-10T10:00:00Z', spot: false};
        const rates = new Map([['c8i.4xlarge|default', 0.75]]);
        expect(nodeUptimeSeconds(node, NOW)).toBe(7200);
        expect(nodeCostSoFar(node, rates, NOW)).toBeCloseTo(1.5);
        expect(nodeCostSoFar({...node, spot: true}, rates, NOW)).toBeNull();
        expect(nodeCostSoFar(node, undefined, NOW)).toBeNull();
    });

    it('labels the job id on a phone card', () => {
        // the second card id is the unlabelled line under the title: the job id is a labelled field instead
        expect(NODE_CARD_COLUMNS[1]).toBe('');
        expect(NODE_CARD_COLUMNS).toContain('id');
    });
});
