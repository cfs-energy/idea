import React from 'react';
import {act, render, screen} from '@testing-library/react';
import IdeaConfirm from './confirm';

const open = (element: React.ReactElement<any>) => {
    const ref = React.createRef<IdeaConfirm>();
    render(React.cloneElement(element, {ref}));
    act(() => ref.current!.show());
};

describe('IdeaConfirm', () => {
    it('names the button after the action and makes a destructive one a danger button', () => {
        open(<IdeaConfirm title="Terminate Sessions">Gone for good.</IdeaConfirm>);
        expect(screen.getByRole('heading', {name: 'Terminate sessions'})).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Terminate sessions'})).toHaveClass('ui-btn--danger');
        expect(screen.queryByRole('button', {name: 'Yes'})).toBeNull();
    });

    it('says Continue for a title that is not an action, and keeps a safe action plain', () => {
        open(<IdeaConfirm title="This desktop is in use">Continue?</IdeaConfirm>);
        expect(screen.getByRole('button', {name: 'Continue'})).not.toHaveClass('ui-btn--danger');
    });

    it('lets the caller set the label and turn danger off', () => {
        open(<IdeaConfirm title="Delete job" confirmLabel="Delete 2 jobs" dangerConfirm={false}>x</IdeaConfirm>);
        expect(screen.getByRole('button', {name: 'Delete 2 jobs'})).not.toHaveClass('ui-btn--danger');
    });
});
