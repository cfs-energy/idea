import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {vi} from 'vitest';
import {initTestAppContext} from '../../test-support';
import IdeaAuthLogin from './auth-login';

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as unknown as ReturnType<typeof setInterval>);
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it.each(['FAIL', 'SUCCESS', undefined])('shows login when automatic SSO stops with status %s and allows an explicit retry', async status => {
    const context = initTestAppContext();
    window.idea.app.sso = true;
    window.idea.app.sso_auth_status = status;
    vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
    const initiate = vi.spyOn(context.auth(), 'initiateSso').mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
    await act(async () => {});
    const button = screen.getByRole('button', {name: 'Sign in with SSO'});
    expect(initiate).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(initiate).toHaveBeenCalledTimes(1);
});

describe('sign-in messages', () => {
    it('tells the person when SSO came back without a session', async () => {
        const context = initTestAppContext();
        window.idea.app.sso = true;
        window.idea.app.sso_auth_status = 'FAIL';
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
        await act(async () => {});
        expect(screen.getByText(/Sign-in with your company account did not complete/)).toBeInTheDocument();
    });

    it('says the same once the automatic retry gives up', async () => {
        const context = initTestAppContext();
        window.idea.app.sso = true;
        window.idea.app.sso_auth_status = undefined;
        sessionStorage.setItem('idea.sso-last-redirect', 'blocked');
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
        await act(async () => {});
        expect(screen.getByText(/did not complete/)).toBeInTheDocument();
        sessionStorage.clear();
    });

    it('shows no SSO failure on an ordinary visit', async () => {
        const context = initTestAppContext();
        window.idea.app.sso = true;
        window.idea.app.sso_auth_status = undefined;
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
        await act(async () => {});
        expect(screen.queryByText(/did not complete/)).not.toBeInTheDocument();
    });

    it('explains an ended session once', async () => {
        const context = initTestAppContext();
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        sessionStorage.setItem('idea.session-ended', 'true');
        const first = render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
        await act(async () => {});
        expect(screen.getByText('Your session ended. Sign in to continue.')).toBeInTheDocument();
        first.unmount();
        render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
        await act(async () => {});
        expect(screen.queryByText('Your session ended. Sign in to continue.')).not.toBeInTheDocument();
    });

    it.each([
        ['SERVER_ERROR', 'The portal had a problem. Try again in a minute.', 'secret'],
        ['NOT_AUTHORIZED', 'The username or password is not correct.', '']
    ])('after %s says %s', async (errorCode, message, password) => {
        vi.useRealTimers();
        const context = initTestAppContext();
        window.idea.app.sso = false;
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        vi.spyOn(context.auth(), 'login').mockRejectedValue({errorCode, message: 'The portal had a problem. Try again in a minute.'});
        render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
        const fill = async (label: RegExp, value: string) => fireEvent.change((await screen.findByLabelText(label)).querySelector('input') ?? screen.getByLabelText(label), {target: {value}});
        await fill(/username/i, 'someone');
        await fill(/password/i, 'secret');
        fireEvent.click(screen.getByRole('button', {name: 'Sign in'}));
        expect(await screen.findByText(message)).toBeInTheDocument();
        expect(screen.getByLabelText(/password/i)).toHaveValue(password);
    });
});

describe('administrator sign-in and forgot password visibility', () => {
    it('shows the password form at administrator sign-in even when single sign-on is on, with no hint about the window', async () => {
        vi.useRealTimers();
        const context = initTestAppContext();
        window.idea.app.sso = true;
        window.idea.app.forgot_password_enabled = false;
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        const login = vi.spyOn(context.auth(), 'login').mockRejectedValue({
            errorCode: 'UNAUTHORIZED_ACCESS',
            message: 'Invalid username or password'
        });

        const {container} = render(<MemoryRouter initialEntries={['/auth/administrator']}><IdeaAuthLogin administrator={true}/></MemoryRouter>);
        const username = await screen.findByLabelText(/username/i);
        const password = screen.getByLabelText(/password/i);
        expect(screen.getByRole('heading', {level: 1, name: 'Administrator sign-in'})).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Sign in with SSO'})).not.toBeInTheDocument();
        expect(screen.queryByText(/window|open_until|break glass/i)).not.toBeInTheDocument();
        expect(container.textContent?.toLowerCase()).not.toMatch(/window|open_until|break glass/);

        fireEvent.change(username, {target: {value: 'clusteradmin'}});
        fireEvent.change(password, {target: {value: 'wrong-pass'}});
        fireEvent.click(screen.getByRole('button', {name: 'Sign in'}));
        expect(await screen.findByText('The username or password is not correct.')).toBeInTheDocument();
        expect(login).toHaveBeenCalledWith('clusteradmin', 'wrong-pass');
        expect(password).toHaveValue('');
    });

    it('never links to administrator sign-in from the regular sign-in page', async () => {
        const context = initTestAppContext();
        window.idea.app.sso = true;
        window.idea.app.forgot_password_enabled = false;
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        const {container} = render(<MemoryRouter initialEntries={['/auth/login']}><IdeaAuthLogin/></MemoryRouter>);
        await act(async () => {});
        expect(container.querySelector('a[href*="administrator"]')).toBeNull();
        expect(screen.queryByText(/administrator sign-in/i)).not.toBeInTheDocument();
    });

    it('hides Forgot password in the idea state and shows the administrator instruction instead', async () => {
        const context = initTestAppContext();
        window.idea.app.sso = false;
        window.idea.app.forgot_password_enabled = false;
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
        await act(async () => {});
        expect(screen.queryByRole('link', {name: 'Forgot password?'})).not.toBeInTheDocument();
        expect(screen.getByText('Forgot your password? Ask an administrator to set a new one.')).toBeInTheDocument();
    });

    it('shows the Forgot password link when the user pool issues tokens', async () => {
        const context = initTestAppContext();
        window.idea.app.sso = false;
        window.idea.app.forgot_password_enabled = true;
        vi.spyOn(context.auth(), 'isLoggedIn').mockResolvedValue(false);
        render(<MemoryRouter><IdeaAuthLogin/></MemoryRouter>);
        await act(async () => {});
        expect(screen.getByRole('link', {name: 'Forgot password?'})).toHaveAttribute('href', '#/auth/forgot-password');
        expect(screen.queryByText(/Ask an administrator to set a new one/)).not.toBeInTheDocument();
    });
});
