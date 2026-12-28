import {act, render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import {vi} from 'vitest';
import {initTestAppContext} from '../../test-support';
import IdeaAuthChallenge from './auth-challenge';

afterEach(() => vi.restoreAllMocks());

it('hands the form back when Enter submits a password that fails the checklist', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
    const respond = vi.spyOn(context.auth(), 'respondToAuthChallenge');
    render(<MemoryRouter><IdeaAuthChallenge/></MemoryRouter>);
    await screen.findByLabelText('New password');
    const [password, verify] = document.querySelectorAll('input[type=password]') as NodeListOf<HTMLInputElement>;
    const user = userEvent.setup();
    // a matching pair, so the form validates and only the strength checklist can stop it
    await user.type(password, 'short');
    await user.type(verify, 'short{Enter}');
    await act(async () => {});
    expect(respond).not.toHaveBeenCalled();
    expect(screen.getByRole('button', {name: 'Change password'})).toBeInTheDocument();
});

it('checks the rules as the password is typed, and wants the two to match', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
    const respond = vi.spyOn(context.auth(), 'respondToAuthChallenge').mockResolvedValue(true as any);
    render(<MemoryRouter><IdeaAuthChallenge/></MemoryRouter>);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('New password'), 'Abcdefghijklm1');
    // every rule but the symbol is met, so the button stays off
    expect(screen.getByText('At least 14 characters').closest('li')).toHaveClass('idea-pw-rules__met');
    expect(screen.getByText('A symbol, such as ! or #').closest('li')).not.toHaveClass('idea-pw-rules__met');
    expect(screen.getByRole('button', {name: 'Change password'})).toBeDisabled();
    await user.type(screen.getByLabelText('New password'), '!');
    expect(screen.getByRole('button', {name: 'Change password'})).toBeEnabled();
    await user.type(screen.getByLabelText('Confirm new password'), 'Abcdefghijklm1?');
    await user.click(screen.getByRole('button', {name: 'Change password'}));
    expect(await screen.findByText('The two passwords do not match.')).toBeInTheDocument();
    expect(respond).not.toHaveBeenCalled();
    await user.clear(screen.getByLabelText('Confirm new password'));
    await user.type(screen.getByLabelText('Confirm new password'), 'Abcdefghijklm1!');
    await user.click(screen.getByRole('button', {name: 'Change password'}));
    expect(respond).toHaveBeenCalledWith('Abcdefghijklm1!');
});
