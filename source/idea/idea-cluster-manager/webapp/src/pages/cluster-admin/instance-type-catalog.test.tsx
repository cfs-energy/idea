import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import InstanceTypeCatalog from './instance-type-catalog';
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

it('names the offered GPU types that were Unavailable most of the week, not disabled or CPU ones', async () => {
    setup();
    expect(await screen.findByText(/1 offered type was Unavailable on most days this week: g6e\./)).toBeInTheDocument();
    expect(screen.getByText('Not checked: CPU types')).toBeInTheDocument();
});

it('asks before disabling, says what happens to desktops on it, and saves it to the deny list', async () => {
    const { update, onSaved } = setup();
    await screen.findByText('g6e');
    await userEvent.click(screen.getAllByRole('button', { name: 'Disable' })[0]);
    expect(screen.getByText(/The 9 desktops on it keep running and can still start\. Upgrades will not turn it back on\./)).toBeInTheDocument();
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
