import { render, screen } from '@testing-library/react';
import { ListSummary, SessionStateSummary, byState } from './list-summary';
import { stackRank } from '../virtual-desktop-software-stacks';
import { initTestAppContext } from '../../../test-support';

describe('list summaries', () => {
    afterEach(() => vi.restoreAllMocks());

    it('puts failed desktops first, then what is moving, then ready, then stopped', () => {
        const order = byState([{ state: 'STOPPED' }, { state: 'READY' }, { state: 'RESUMING' }, { state: 'ERROR' }]).map(entry => entry.state);
        expect(order).toEqual(['ERROR', 'RESUMING', 'READY', 'STOPPED']);
    });

    it('puts expired images first and disabled ones last', () => {
        const ranks = [{ enabled: false }, { enabled: true }, { enabled: true, expiry_state: 'expired' }].map(stack => stackRank(stack as any));
        expect(ranks).toEqual([3, 2, 0]);
    });

    it('leaves out counts of zero and links the rest', () => {
        render(<ListSummary label="Images" parts={[{ label: 'Expired', count: 0 }, { label: 'Disabled', count: 1, href: '#/x' }]}/>);
        // the total is the panel title's counter, not repeated here
        expect(screen.getByRole('list', { name: 'Images' })).toHaveTextContent(/^1 disabled$/);
        expect(screen.queryByText(/expired/)).toBeNull();
        expect(screen.getByRole('link', { name: '1 disabled' })).toHaveAttribute('href', '#/x');
    });

    it('counts every desktop on the cluster by state, failures first, as filter links', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.getClusterSettingsService(), 'getVirtualDesktopSettings').mockResolvedValue({ opensearch: { dcv_session: { alias: 'sessions' } } });
        vi.spyOn(context.client().analytics(), 'queryOpenSearch').mockResolvedValue({ data: { aggregations: { state: { buckets: [
            { key: 'READY', doc_count: 4 }, { key: 'ERROR', doc_count: 1 }, { key: 'STOPPED', doc_count: 2 },
        ] } } } } as any);
        render(<SessionStateSummary/>);
        const failed = await screen.findByRole('link', { name: '1 failed' });
        expect(failed).toHaveAttribute('href', '#/virtual-desktop/sessions?state=ERROR');
        expect(screen.getByRole('list', { name: 'Desktops' })).toHaveTextContent(/^1 failed4 ready2 stopped$/);
    });

    it('says nothing when every count is zero', () => {
        const { container } = render(<ListSummary label="Images" parts={[{ label: 'Expired', count: 0 }]}/>);
        expect(container).toBeEmptyDOMElement();
    });
});
