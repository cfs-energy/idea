import React from 'react';
import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {ButtonDropdown} from '../actions';

const ITEMS = [
    {id: 'start', text: 'Start'},
    {id: 'stop', text: 'Stop', disabled: true},
    {text: 'Danger', items: [{id: 'terminate', text: 'Terminate'}]}
];

describe('ButtonDropdown', () => {
    it('opens a menu, reaches disabled items without choosing them, and reports the chosen id', async () => {
        const user = userEvent.setup();
        const onItemClick = vi.fn();
        render(<ButtonDropdown items={ITEMS} onItemClick={({detail}) => onItemClick(detail.id)}>Actions</ButtonDropdown>);
        const trigger = screen.getByRole('button', {name: 'Actions'});
        expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
        await user.click(trigger);
        expect(screen.getByRole('menuitem', {name: 'Start'})).toHaveFocus();
        await user.keyboard('{ArrowDown}');
        const stop = screen.getByRole('menuitem', {name: 'Stop'});
        expect(stop).toHaveFocus();
        expect(stop).toHaveAttribute('aria-disabled', 'true');
        await user.keyboard('{Enter}');
        expect(onItemClick).not.toHaveBeenCalled();
        await user.keyboard('{ArrowDown}');
        expect(screen.getByRole('menuitem', {name: 'Terminate'})).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(onItemClick).toHaveBeenCalledWith('terminate');
        expect(screen.queryByRole('menu')).toBeNull();
        expect(trigger).toHaveFocus();
    });

    it('opens on ArrowUp at the last item and closes on Escape', async () => {
        const user = userEvent.setup();
        const onItemClick = vi.fn();
        render(<ButtonDropdown items={ITEMS} onItemClick={onItemClick}>Actions</ButtonDropdown>);
        screen.getByRole('button', {name: 'Actions'}).focus();
        await user.keyboard('{ArrowUp}');
        expect(screen.getByRole('menuitem', {name: 'Terminate'})).toHaveFocus();
        await user.keyboard('{Escape}');
        expect(screen.queryByRole('menu')).toBeNull();
        expect(onItemClick).not.toHaveBeenCalled();
    });

    it('does nothing when a disabled item is clicked', async () => {
        const user = userEvent.setup();
        const onItemClick = vi.fn();
        render(<ButtonDropdown items={ITEMS} onItemClick={onItemClick}>Actions</ButtonDropdown>);
        await user.click(screen.getByRole('button', {name: 'Actions'}));
        await user.click(screen.getByRole('menuitem', {name: 'Stop'}));
        expect(onItemClick).not.toHaveBeenCalled();
    });

    it("reads a disabled item's reason when it has focus", async () => {
        const user = userEvent.setup();
        render(<ButtonDropdown items={[{id: 'rename', text: 'Rename', disabled: true, disabledReason: 'Stop the desktop to rename it.'}]}>Actions</ButtonDropdown>);
        await user.click(screen.getByRole('button', {name: 'Actions'}));
        const rename = screen.getByRole('menuitem', {name: 'Rename'});
        expect(rename).toHaveFocus();
        expect(rename).toHaveAccessibleDescription('Stop the desktop to rename it.');
    });

    it('expands groups in place with expandableGroups', async () => {
        const user = userEvent.setup();
        const onItemClick = vi.fn();
        render(<ButtonDropdown expandableGroups items={ITEMS} onItemClick={({detail}) => onItemClick(detail.id)}>Actions</ButtonDropdown>);
        await user.click(screen.getByRole('button', {name: 'Actions'}));
        const group = screen.getByRole('menuitem', {name: 'Danger'});
        expect(group).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByRole('menuitem', {name: 'Terminate'})).toBeNull();
        await user.keyboard('{End}{ArrowRight}');
        expect(group).toHaveAttribute('aria-expanded', 'true');
        await user.keyboard('{ArrowDown}');
        expect(screen.getByRole('menuitem', {name: 'Terminate'})).toHaveFocus();
        await user.keyboard('{ArrowLeft}');
        expect(screen.getByRole('menuitem', {name: 'Danger'})).toHaveFocus();
        expect(screen.queryByRole('menuitem', {name: 'Terminate'})).toBeNull();
        await user.click(screen.getByRole('menuitem', {name: 'Danger'}));
        await user.click(screen.getByRole('menuitem', {name: 'Terminate'}));
        expect(onItemClick).toHaveBeenCalledWith('terminate');
    });
});
