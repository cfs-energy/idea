import React from 'react';
import {act, render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {Flashbar, toast, Toasts} from '../toasts';

afterEach(() => act(() => toast.dismiss()));

describe('Toasts', () => {
    it('shows page messages and posted toasts; the dismiss button removes a toast', async () => {
        const user = userEvent.setup();
        const onDismiss = vi.fn();
        render(<Toasts items={[{type: 'error', header: 'Could not stop', content: 'desktop busy', dismissible: true, onDismiss}]}/>);
        act(() => {
            toast.warn('You do not have access to notes.txt', {toastId: 'open-denied'});
        });
        expect(screen.getByRole('alert')).toHaveTextContent('Could not stop');
        expect(screen.getByText('You do not have access to notes.txt')).toBeInTheDocument();
        const dismissButtons = screen.getAllByRole('button', {name: 'Dismiss'});
        await user.click(dismissButtons[1]);
        expect(screen.queryByText('You do not have access to notes.txt')).toBeNull();
        await user.click(dismissButtons[0]);
        expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('replaces a toast with the same toastId and auto-closes info toasts', () => {
        vi.useFakeTimers();
        try {
            render(<Toasts/>);
            act(() => {
                toast.info('Copied', {toastId: 'copy', autoClose: 2000});
                toast.info('Copied again', {toastId: 'copy', autoClose: 2000});
            });
            expect(screen.getAllByRole('status')).toHaveLength(1);
            expect(screen.getByText('Copied again')).toBeInTheDocument();
            act(() => {
                vi.advanceTimersByTime(2100);
            });
            expect(screen.queryByText('Copied again')).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('dismisses the focused toast with Escape', async () => {
        const user = userEvent.setup();
        render(<Toasts/>);
        act(() => {
            toast.error('Upload failed');
        });
        screen.getByRole('button', {name: 'Dismiss'}).focus();
        await user.keyboard('{Escape}');
        expect(screen.queryByText('Upload failed')).toBeNull();
    });

    it('Flashbar renders the same message shape inline', () => {
        render(<Flashbar items={[{type: 'info', loading: true, header: 'Preparing download', content: 'This may take several minutes.'}]}/>);
        expect(screen.getByRole('status')).toHaveTextContent('Preparing download');
        expect(screen.getByRole('img', {name: 'In progress'})).toBeInTheDocument();
    });
});
