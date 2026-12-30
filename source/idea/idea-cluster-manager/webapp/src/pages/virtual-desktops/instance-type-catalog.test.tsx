import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import InstanceTypeCatalog, { groupByFamily, weekLabel } from './instance-type-catalog';
import { AppContext } from '../../common';
import { initTestAppContext } from '../../test-support';

const week = (levels: string) => levels.split('').map((l, i) => ({ day: `2026-11-2${i + 6}`, level: ({ A: 'available', L: 'limited', U: 'unavailable' } as any)[l] }));
const ROWS = [
    { entry: 'g6e', scope: 'family', disabled: false, offered: true, previous_generation: false, in_use: 9, gpu: true, level: 'unavailable', days: week('UUUULUU') },
    { entry: 'g7e', scope: 'family', disabled: false, offered: true, previous_generation: false, in_use: 0, gpu: true, level: 'available', days: week('LALAAAA') },
    { entry: 'c7i', scope: 'family', disabled: false, offered: true, previous_generation: false, in_use: 19, gpu: false, level: null, days: [] },
    { entry: 'g5', scope: 'family', disabled: true, offered: true, previous_generation: true, in_use: 0, gpu: true, level: 'unavailable', days: week('UUUUUUU') },
];

function setup() {
    initTestAppContext();
    const client = AppContext.get().client();
    vi.spyOn(client.virtualDesktopAdmin(), 'listInstanceTypeCatalog').mockResolvedValue({ listing: ROWS } as any);
    const update = vi.spyOn(client.clusterSettings(), 'updateModuleSettings').mockResolvedValue({ success: true } as any);
    const onSaved = vi.fn();
    render(<InstanceTypeCatalog moduleId="vdc" onSaved={onSaved}
        values={{ dcv_session: { instance_types: { allow: ['g6e', 'g7e', 'c7i'], deny: ['g5'] } } }}/>);
    return { update, onSaved };
}

it('names the offered types that were Unavailable most of the week, not disabled ones', async () => {
    setup();
    expect(await screen.findByText(/1 offered type was Unavailable on most days this week: g6e\./)).toBeInTheDocument();
    expect(screen.getByText(/No readings yet/)).toBeInTheDocument();
});

it('asks before disabling, says what happens to desktops on it, and saves it to the deny list', async () => {
    const { update, onSaved } = setup();
    await screen.findByText('g6e.*');
    await userEvent.click(screen.getAllByRole('button', { name: 'Disable' })[0]);
    expect(screen.getByText(/The 9 desktops on it keep running and can still start\. Upgrades will not turn it back on, and nothing is removed automatically\./)).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Disable g6e' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ module_id: 'vdc', settings: { dcv_session: { instance_types: { allow: ['g6e', 'g7e', 'c7i'], deny: ['g5', 'g6e'] } } } }));
    expect(onSaved).toHaveBeenCalledWith({ 'dcv_session.instance_types.allow': ['g6e', 'g7e', 'c7i'], 'dcv_session.instance_types.deny': ['g5', 'g6e'] });
});

it('enabling takes the type off the deny list and puts it on the allow list', async () => {
    const { update } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ module_id: 'vdc', settings: { dcv_session: { instance_types: { allow: ['g6e', 'g7e', 'c7i', 'g5'], deny: [] } } } }));
});

it('flags an allow entry that a deny entry cancels', async () => {
    initTestAppContext();
    const client = AppContext.get().client();
    vi.spyOn(client.virtualDesktopAdmin(), 'listInstanceTypeCatalog').mockResolvedValue({ listing: [
        { entry: 'g6e', scope: 'family', disabled: true, offered: true, previous_generation: false, in_use: 0, gpu: true, level: null, days: [] },
        { entry: 'g5.xlarge', scope: 'size', disabled: true, disabled_by_family: true, offered: true, previous_generation: true, in_use: 0, gpu: true, level: null, days: [] },
        { entry: 'g5', scope: 'family', disabled: true, offered: true, previous_generation: true, in_use: 0, gpu: true, level: null, days: [] },
    ] } as any);
    render(<InstanceTypeCatalog moduleId="vdc" onSaved={vi.fn()}
        values={{ dcv_session: { instance_types: { allow: ['g6e', 'g5.xlarge'], deny: ['g6e', 'g5'] } } }}/>);
    expect(await screen.findByText('In the allow list, but deny g6e cancels it')).toBeInTheDocument();
    expect(screen.getByText('In the allow list, but deny g5 cancels it')).toBeInTheDocument();
    // a deny entry that is not also allowed is just disabled
    expect(screen.getAllByText(/In the allow list/)).toHaveLength(2);
});

it('groups sizes under their family, finds a type by name and filters by state', async () => {
    initTestAppContext();
    const client = AppContext.get().client();
    const row = (entry: string, extra = {}) => ({ entry, scope: entry.includes('.') ? 'size' : 'family', disabled: false, offered: true, previous_generation: false, in_use: 1, gpu: false, level: null, days: week('AAAAAAA'), ...extra });
    vi.spyOn(client.virtualDesktopAdmin(), 'listInstanceTypeCatalog').mockResolvedValue({ listing: [
        row('m8i', { in_use: 3 }), row('m8i.large'), row('m8i.xlarge'), row('c8i.4xlarge', { disabled: true }),
    ] } as any);
    render(<InstanceTypeCatalog moduleId="vdc" onSaved={vi.fn()} values={{ dcv_session: { instance_types: { allow: ['m8i'], deny: ['c8i.4xlarge'] } } }}/>);
    // families start folded, with how many sizes and desktops they hold
    const m8i = await screen.findByRole('button', { name: /m8i\.\* whole family · 2 sizes/ });
    expect(m8i).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('m8i.large')).toBeNull();
    // a clean week adds no line: Offered already says it
    expect(screen.queryByText(/Unavailable \d of/)).toBeNull();
    // chips count families, the unit the list has a row for
    expect(screen.getByRole('button', { name: 'All 2' })).toBeInTheDocument();
    await userEvent.click(m8i);
    expect(screen.getByText('m8i.large')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Find an instance type' }), 'xlarge');
    expect(screen.getByText('m8i.xlarge')).toBeInTheDocument();
    expect(screen.queryByText('m8i.large')).toBeNull();
    await userEvent.clear(screen.getByRole('searchbox', { name: 'Find an instance type' }));
    await userEvent.click(screen.getByRole('button', { name: 'Disabled 1' }));
    expect(screen.getByText('c8i.4xlarge')).toBeInTheDocument();
    expect(screen.queryByText('m8i.*')).toBeNull();
});

it('shows the first ten families, worst first, and says a clean week once', async () => {
    initTestAppContext();
    const client = AppContext.get().client();
    const clean = Array.from({ length: 12 }, (_, i) => ({ entry: `m${i + 10}`, scope: 'family', disabled: false, offered: true, previous_generation: false, in_use: 0, gpu: false, level: null, days: week('AAAAAAA') }));
    vi.spyOn(client.virtualDesktopAdmin(), 'listInstanceTypeCatalog').mockResolvedValue({ listing: [...clean, ROWS[0]] } as any);
    render(<InstanceTypeCatalog moduleId="vdc" onSaved={vi.fn()} values={{ dcv_session: { instance_types: { allow: [], deny: [] } } }}/>);
    expect(await screen.findByText('g6e.*')).toBeInTheDocument();
    expect(screen.getByText(/12 of 13 families were available all week/)).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Instance types by family' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(10);
    // the worst family heads the list
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('g6e.*');
    expect(screen.queryByRole('img', { name: /Unavailable on 0/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show all 13' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(13);
});

describe('week label', () => {
    it('counts the amber days the bar shows, not only the red ones', () => {
        expect(weekLabel({ days: week('LLLLLUU') } as any)).toBe('Limited 5 · unavailable 2 of 7 days');
        expect(weekLabel({ days: week('AAAAAUU') } as any)).toBe('Unavailable 2 of 7 days');
    });
});

it('orders clean families newest generation first (10 > 9 > 8)', () => {
    const groups = groupByFamily([
        { entry: 'r8g', scope: 'family', disabled: false, offered: true, previous_generation: false, in_use: 0, gpu: false, level: null, days: [] },
        { entry: 'r9g', scope: 'family', disabled: false, offered: true, previous_generation: false, in_use: 0, gpu: false, level: null, days: [] },
        { entry: 'r10g', scope: 'family', disabled: false, offered: true, previous_generation: false, in_use: 0, gpu: false, level: null, days: [] },
    ] as any);
    expect(groups.map(g => g.family)).toEqual(['r10g', 'r9g', 'r8g']);
});

it('labels unconfirmed available days as Likely available in the 7-day bar tooltip', async () => {
    initTestAppContext();
    const client = AppContext.get().client();
    vi.spyOn(client.virtualDesktopAdmin(), 'listInstanceTypeCatalog').mockResolvedValue({ listing: [
        { entry: 'g7e', scope: 'family', disabled: false, offered: true, previous_generation: false, in_use: 0, gpu: true, level: 'available', days: week('AAAUAAA') },
    ] } as any);
    render(<InstanceTypeCatalog moduleId="vdc" onSaved={vi.fn()} values={{ dcv_session: { instance_types: { allow: ['g7e'], deny: [] } } }}/>);
    await screen.findByText('g7e.*');
    const bar = screen.getByRole('img', { name: 'Unavailable on 1 of the last 7 days' });
    const titles = Array.from(bar.querySelectorAll('span')).map(el => el.getAttribute('title'));
    expect(titles).toContain('2026-11-26: Likely available');
    expect(titles.some(t => t?.endsWith(': Available'))).toBe(false);
});
