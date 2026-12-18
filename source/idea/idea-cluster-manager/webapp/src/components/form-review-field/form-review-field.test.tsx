import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import IdeaFormReviewField from './form-review-field';

it('shows and hides a password from the keyboard', async () => {
    const user = userEvent.setup();
    render(<IdeaFormReviewField param={{name: 'secret', param_type: 'password', title: 'Secret'}} value="hunter2"/>);
    expect(screen.queryByText('hunter2')).toBeNull();
    screen.getByRole('button', {name: 'Show password'}).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('hunter2')).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Hide password'})).toBeInTheDocument();
});

it('reviews sizes with a spaced unit, lists as one line, and a 0 that means no limit in words', () => {
    const {rerender} = render(<IdeaFormReviewField param={{name: 'root', data_type: 'memory', title: 'Root volume'}} value={{value: 10, unit: 'gb'}}/>);
    expect(screen.getByText('10 GB')).toHaveClass('mono');
    rerender(<IdeaFormReviewField param={{name: 'queues', multiple: true, title: 'Queues'}} value={['normal', 'high', 'low']}/>);
    expect(screen.getByText('normal, high, low')).toBeInTheDocument();
    expect(screen.queryByRole('listitem')).toBeNull();
    rerender(<IdeaFormReviewField param={{name: 'max', data_type: 'int', title: 'Max nodes', description: '0 means no limit.'}} value={0}/>);
    expect(screen.getByText('No limit')).toBeInTheDocument();
});
