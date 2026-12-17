import React, {useState} from 'react';
import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {Modal, Popover} from '../overlays';
import {Button} from '../actions';
import {StatusIndicator} from '../feedback';

function Harness({onDismiss}: {onDismiss: (reason: string) => void}) {
    const [open, setOpen] = useState(false);
    return <>
        <Button onClick={() => setOpen(true)}>Open</Button>
        <Modal visible={open} header="Stop desktop" onDismiss={({detail}) => { onDismiss(detail.reason); setOpen(false); }}
            footer={<><Button>Cancel</Button><Button variant="primary">Stop</Button></>}>
            <input aria-label="Reason"/>
        </Modal>
    </>;
}

describe('Modal', () => {
    it('moves focus in, traps Tab both ways, dismisses on Escape and restores focus', async () => {
        const user = userEvent.setup();
        const onDismiss = vi.fn();
        render(<Harness onDismiss={onDismiss}/>);
        const opener = screen.getByRole('button', {name: 'Open'});
        await user.click(opener);
        const dialog = screen.getByRole('dialog', {name: 'Stop desktop'});
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(screen.getByRole('textbox', {name: 'Reason'})).toHaveFocus();
        await user.tab();
        expect(screen.getByRole('button', {name: 'Cancel'})).toHaveFocus();
        await user.tab();
        expect(screen.getByRole('button', {name: 'Stop'})).toHaveFocus();
        await user.tab();
        expect(screen.getByRole('button', {name: 'Close'})).toHaveFocus();
        await user.tab({shift: true});
        expect(screen.getByRole('button', {name: 'Stop'})).toHaveFocus();
        await user.keyboard('{Escape}');
        expect(onDismiss).toHaveBeenCalledWith('keyboard');
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(opener).toHaveFocus();
    });

    it('reports the close button as the dismiss reason', async () => {
        const user = userEvent.setup();
        const onDismiss = vi.fn();
        render(<Harness onDismiss={onDismiss}/>);
        await user.click(screen.getByRole('button', {name: 'Open'}));
        await user.click(screen.getByRole('button', {name: 'Close'}));
        expect(onDismiss).toHaveBeenCalledWith('closeButton');
    });
});

describe('Popover', () => {
    it('wraps a non-interactive custom trigger in a button that opens from the keyboard', async () => {
        const user = userEvent.setup();
        render(<Popover triggerType="custom" header="Why" content="License server unreachable"><StatusIndicator type="error">Failed</StatusIndicator></Popover>);
        const trigger = screen.getByRole('button', {name: /Failed/});
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        trigger.focus();
        await user.keyboard('{Enter}');
        expect(trigger).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByRole('dialog', {name: 'Why'})).toHaveTextContent('License server unreachable');
    });

    it('keeps a button trigger as the only button and marks it expanded', async () => {
        const user = userEvent.setup();
        render(<Popover triggerType="custom" header="About" content="Details"><Button variant="inline-link" ariaLabel="About the file">Info</Button></Popover>);
        expect(screen.getAllByRole('button')).toHaveLength(1);
        await user.click(screen.getByRole('button', {name: 'About the file'}));
        expect(screen.getByRole('button', {name: 'About the file'})).toHaveAttribute('aria-expanded', 'true');
    });
});

describe('destructive confirms', () => {
    it('turns a primary with a destructive label in a modal footer into the danger button, and leaves others alone', () => {
        render(<Modal visible header="Revoke token" footer={<><Button>Cancel</Button><Button variant="primary">Revoke</Button></>}>x</Modal>);
        expect(screen.getByRole('button', {name: 'Revoke'})).toHaveClass('ui-btn--danger');
        expect(screen.getByRole('button', {name: 'Cancel'})).not.toHaveClass('ui-btn--danger');
    });
    it('keeps a primary outside a modal, or with a safe label, primary', () => {
        render(<><Button variant="primary">Delete</Button><Modal visible header="Save" footer={<Button variant="primary">Save</Button>}>x</Modal></>);
        expect(screen.getByRole('button', {name: 'Delete'})).toHaveClass('ui-btn--primary');
        expect(screen.getByRole('button', {name: 'Delete'})).not.toHaveClass('ui-btn--danger');
        expect(screen.getByRole('button', {name: 'Save'})).toHaveClass('ui-btn--primary');
    });
});
