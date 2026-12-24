import {render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {expect, it, vi} from 'vitest';
import {Wizard} from './wizard';

const steps = [
    {title: 'Choose a queue', content: <p>queue fields</p>},
    {title: 'Scripts', isOptional: true, content: <p>script fields</p>},
    {title: 'Review', content: <p>review fields</p>},
];

it('walks the steps, lets a finished step be reopened and submits from the last', async () => {
    const onNavigate = vi.fn(), onSubmit = vi.fn(), onCancel = vi.fn();
    const {rerender} = render(<Wizard steps={steps} activeStepIndex={0} onNavigate={onNavigate} onSubmit={onSubmit} onCancel={onCancel}/>);
    const stepList = within(screen.getByRole('navigation', {name: 'Steps'}));
    expect(screen.getByRole('heading', {name: /Choose a queue/})).toBeInTheDocument();
    expect(screen.getByText('queue fields')).toBeInTheDocument();
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument();
    // steps ahead cannot be jumped to
    expect(stepList.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', {name: 'Previous'})).toBeNull();

    await userEvent.click(screen.getByRole('button', {name: 'Next'}));
    expect(onNavigate.mock.lastCall![0].detail).toEqual({requestedStepIndex: 1, reason: 'next'});

    rerender(<Wizard steps={steps} activeStepIndex={2} onNavigate={onNavigate} onSubmit={onSubmit} onCancel={onCancel}/>);
    // the heading of the new step takes focus
    expect(screen.getByRole('heading', {name: /Review/})).toHaveFocus();
    expect(stepList.getAllByRole('listitem')[2]).toHaveAttribute('aria-current', 'step');
    await userEvent.click(stepList.getByRole('button', {name: /Choose a queue/}));
    expect(onNavigate.mock.lastCall![0].detail).toEqual({requestedStepIndex: 0, reason: 'step'});
    await userEvent.click(screen.getByRole('button', {name: 'Previous'}));
    expect(onNavigate.mock.lastCall![0].detail).toEqual({requestedStepIndex: 1, reason: 'previous'});
    await userEvent.click(screen.getByRole('button', {name: 'Submit'}));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', {name: 'Cancel'}));
    expect(onCancel).toHaveBeenCalledTimes(1);
});

it('shows the error of a step and holds every way forward while the next step loads', () => {
    render(<Wizard steps={[{...steps[0], errorText: 'Pick a queue first.'}, steps[1]]} activeStepIndex={0} isLoadingNextStep/>);
    expect(screen.getByText('Pick a queue first.')).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Next'})).toBeDisabled();
});
