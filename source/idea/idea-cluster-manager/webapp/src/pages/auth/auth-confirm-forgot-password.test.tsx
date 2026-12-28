import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import {vi} from 'vitest';
import {initTestAppContext} from '../../test-support';
import IdeaAuthConfirmForgotPassword from './auth-confirm-forgot-password';

afterEach(() => vi.restoreAllMocks());

it('shows the same password rules as the challenge, ticked as the password is typed', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
    vi.spyOn(context.auth(), 'getForgotPasswordUserName').mockReturnValue('sam');
    const confirm = vi.spyOn(context.auth(), 'confirmForgotPassword').mockResolvedValue(true as any);
    render(<MemoryRouter><IdeaAuthConfirmForgotPassword/></MemoryRouter>);
    const user = userEvent.setup();
    const password = await screen.findByLabelText('New password');
    expect(screen.getByRole('button', {name: 'Reset password'})).toBeDisabled();
    await user.type(password, 'Abcdefghijklm1');
    expect(screen.getByText('A number').closest('li')).toHaveClass('idea-pw-rules__met');
    expect(screen.getByText('A symbol, such as ! or #').closest('li')).not.toHaveClass('idea-pw-rules__met');
    expect(screen.getByRole('button', {name: 'Reset password'})).toBeDisabled();
    await user.type(password, '!');
    expect(screen.getByRole('button', {name: 'Reset password'})).toBeEnabled();
    await user.type(screen.getByLabelText('Verification code'), '123456');
    await user.type(screen.getByLabelText('Confirm new password'), 'Abcdefghijklm1!');
    await user.click(screen.getByRole('button', {name: 'Reset password'}));
    expect(confirm).toHaveBeenCalledWith('123456', 'Abcdefghijklm1!', 'sam');
});

it('lets the username be typed when this step is opened without the one the first step stores', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
    vi.spyOn(context.auth(), 'getForgotPasswordUserName').mockReturnValue(null);
    const confirm = vi.spyOn(context.auth(), 'confirmForgotPassword').mockResolvedValue(true as any);
    render(<MemoryRouter><IdeaAuthConfirmForgotPassword/></MemoryRouter>);
    const user = userEvent.setup();
    const username = await screen.findByLabelText('Username');
    expect(username).not.toHaveAttribute('readonly');
    await user.type(username, 'sam');
    await user.type(screen.getByLabelText('Verification code'), '123456');
    await user.type(screen.getByLabelText('New password'), 'Abcdefghijklm1!');
    await user.type(screen.getByLabelText('Confirm new password'), 'Abcdefghijklm1!');
    await user.click(screen.getByRole('button', {name: 'Reset password'}));
    expect(confirm).toHaveBeenCalledWith('123456', 'Abcdefghijklm1!', 'sam');
});

it('keeps the stored username read-only', async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
    vi.spyOn(context.auth(), 'getForgotPasswordUserName').mockReturnValue('sam');
    render(<MemoryRouter><IdeaAuthConfirmForgotPassword/></MemoryRouter>);
    expect(await screen.findByLabelText('Username')).toHaveAttribute('readonly');
});
