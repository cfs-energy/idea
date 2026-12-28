import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import Users from './users';
import {TaskFailureStatus} from './group-cell';
import {initTestAppContext} from '../../test-support';

const pageProps: any = {
    ideaPageId: 'users', onPageChange: vi.fn(), sideNavItems: [],
    sideNavHeader: {text: '', href: '#/'}, onSideNavChange: vi.fn(), flashbarItems: []
};
const person = {username: 'person-a', enabled: true, sudo: false, additional_groups: ['group-a']};

let accounts: ReturnType<ReturnType<typeof initTestAppContext>['client']>['accounts'] extends () => infer R ? R : never;
let flash: ReturnType<typeof vi.fn>;

beforeEach(() => {
    const context = initTestAppContext();
    vi.spyOn(context.getClusterSettingsService(), 'fetchMaintenance').mockResolvedValue({enabled: false, message: '', ends_at: ''});
    accounts = context.client().accounts();
    vi.spyOn(accounts, 'listUsers').mockResolvedValue({listing: [person], paginator: {}} as any);
    flash = vi.fn();
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

const mount = async () => {
    render(<MemoryRouter><Users {...pageProps} onFlashbarChange={flash}/></MemoryRouter>);
    await screen.findByText('person-a');
};
const select = async () => {
    await userEvent.click(within(screen.getByText('person-a').closest('tr')!).getByRole('radio'));
};
const actions = () => screen.getByRole('button', {name: 'Actions'});
// the menu is hidden, not disabled, until a row is picked
const noActions = () => expect(screen.queryByRole('button', {name: 'Actions'})).toBeNull();
// every modal stays in the document, so reach the open one by its heading
const dialog = async (title: string) => within((await screen.findAllByRole('heading', {name: title}))[0].closest<HTMLElement>('[role="dialog"]')!);
const pick = async (name: string) => {
    await userEvent.click(actions());
    await userEvent.click(await screen.findByRole('menuitem', {name}));
};

describe('selection follows the list', () => {
    it('hides Actions once a refetch has cleared the row', async () => {
        vi.spyOn(accounts, 'disableUser').mockResolvedValue({} as any);
        await mount();
        noActions();
        await select();
        expect(actions()).toBeEnabled();
        await pick('Disable user');
        await userEvent.click((await dialog('Disable user')).getByRole('button', {name: 'Disable user'}));
        await waitFor(() => expect(accounts.listUsers).toHaveBeenCalledTimes(2));
        await waitFor(noActions);
    });
});

describe('reset password', () => {
    it('says what it does before and after', async () => {
        vi.spyOn(accounts, 'resetPassword').mockResolvedValue({} as any);
        await mount();
        await select();
        await pick('Reset password');
        expect(await screen.findByText(/a password reset and revokes their API tokens/)).toBeInTheDocument();
        await userEvent.click((await dialog('Reset password')).getByRole('button', {name: 'Reset password'}));
        await waitFor(() => expect(flash).toHaveBeenCalled());
        expect(flash.mock.calls[0][0].items[0].content).toBe('Reset email sent to person-a. Their API tokens were revoked.');
    });

    const madeUp = 'Aa1!'.repeat(4);

    it('lets an administrator set a password in the idea state while SSO is off, showing rules before typing', async () => {
        window.idea.app.forgot_password_enabled = false;
        window.idea.app.sso = false;
        const reset = vi.spyOn(accounts, 'resetPassword').mockResolvedValue({} as any);
        await mount();
        await select();
        await pick('Set password');
        const modal = await dialog('Set password');
        // Rules are visible before anything is typed.
        expect(modal.getByText('At least 14 characters')).toBeInTheDocument();
        expect(modal.getByText('An uppercase letter')).toBeInTheDocument();
        expect(modal.getByText('A lowercase letter')).toBeInTheDocument();
        expect(modal.getByText('A number')).toBeInTheDocument();
        expect(modal.getByText('A symbol, such as ! or #')).toBeInTheDocument();
        expect(modal.getByRole('button', {name: 'Set password'})).toBeDisabled();

        await userEvent.type(modal.getByLabelText('New password'), madeUp);
        await userEvent.type(modal.getByLabelText('Confirm new password'), madeUp);
        expect(modal.getByRole('button', {name: 'Set password'})).toBeEnabled();
        await userEvent.click(modal.getByRole('button', {name: 'Set password'}));
        await waitFor(() => expect(reset).toHaveBeenCalledWith({username: 'person-a', password: madeUp}));
        await waitFor(() => expect(flash).toHaveBeenCalled());
        expect(flash.mock.calls[0][0].items[0].content).toBe('Password set for person-a. Their sessions and API tokens were revoked.');
    });

    it('shows the server error inside Set password when setting fails', async () => {
        window.idea.app.forgot_password_enabled = false;
        window.idea.app.sso = false;
        vi.spyOn(accounts, 'resetPassword').mockRejectedValue({message: 'Passwords are managed by the directory.'});
        await mount();
        await select();
        await pick('Set password');
        const modal = await dialog('Set password');
        await userEvent.type(modal.getByLabelText('New password'), madeUp);
        await userEvent.type(modal.getByLabelText('Confirm new password'), madeUp);
        await userEvent.click(modal.getByRole('button', {name: 'Set password'}));
        expect(await modal.findByText('Passwords are managed by the directory.')).toBeInTheDocument();
    });

    it('hides Set password in the idea state when SSO is on', async () => {
        window.idea.app.forgot_password_enabled = false;
        window.idea.app.sso = true;
        await mount();
        await select();
        await userEvent.click(actions());
        expect(screen.queryByRole('menuitem', {name: 'Set password'})).toBeNull();
        expect(screen.queryByRole('menuitem', {name: 'Reset password'})).toBeNull();
    });
});

describe('searching', () => {
    it('says which field search looks at when nothing matches', async () => {
        vi.mocked(accounts.listUsers).mockResolvedValue({listing: [], paginator: {}} as any);
        render(<MemoryRouter><Users {...pageProps} onFlashbarChange={flash}/></MemoryRouter>);
        expect(await screen.findByText('No users found. Search looks at usernames only.')).toBeInTheDocument();
    });
});

describe('add to group lookup', () => {
    it('looks up in lowercase and says when choices could not load', async () => {
        const list = vi.spyOn(accounts, 'listGroups').mockRejectedValue({message: 'nope'});
        await mount();
        await select();
        await pick('Add user to group');
        // the header has its own jump box, so look inside the open form
        const input = (await screen.findAllByRole('combobox')).find(found => found.closest('[role="dialog"]'))!;
        fireEvent.focus(input);
        fireEvent.change(input, {target: {value: 'Group-A'}});
        await waitFor(() => expect(list.mock.calls.at(-1)![0]!.filters).toEqual([{key: 'group_name', like: 'group-a'}]));
        expect(await screen.findByText('Choices could not be loaded. Try again.')).toBeInTheDocument();
    });
});

describe('groups column', () => {
    it('keeps rows one line tall: one name, or a count that opens the list', async () => {
        vi.mocked(accounts.listUsers).mockResolvedValue({listing: [person, {username: 'person-b', enabled: true, additional_groups: ['g-1', 'g-2', 'g-3']}], paginator: {}} as any);
        await mount();
        expect(screen.getByText('group-a')).toBeInTheDocument();
        expect(screen.queryByText('g-2')).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', {name: '3 groups'}));
        expect(await screen.findByText('g-2')).toBeInTheDocument();
    });

    it('refetches once a user joins a group, so the column is current', async () => {
        vi.spyOn(accounts, 'listGroups').mockResolvedValue({listing: [{name: 'group-b', gid: 5001}]} as any);
        const add = vi.spyOn(accounts, 'addUserToGroup').mockResolvedValue({} as any);
        await mount();
        await select();
        await pick('Add user to group');
        const input = (await screen.findAllByRole('combobox')).find(found => found.closest('[role="dialog"]'))!;
        fireEvent.focus(input);
        fireEvent.change(input, {target: {value: 'group-b'}});
        await userEvent.click(within(input.closest<HTMLElement>('[role="dialog"]')!).getByRole('button', {name: 'Add to group'}));
        await waitFor(() => expect(add).toHaveBeenCalledWith({usernames: ['person-a'], group_name: 'group-b'}));
        await waitFor(() => expect(accounts.listUsers).toHaveBeenCalledTimes(2));
    });
});

describe('sorting', () => {
    // listUsers answers with every row and no paginator, so the list is one page and a header sort orders all of it
    it('sorts every user, past what one page would hold', async () => {
        const many = Array.from({length: 60}, (_, i) => ({username: `user-${String(i).padStart(2, '0')}`, enabled: true, created_on: new Date(2026, 0, i + 1).toISOString()}));
        vi.mocked(accounts.listUsers).mockResolvedValue({listing: many, paginator: {}} as any);
        render(<MemoryRouter><Users {...pageProps} onFlashbarChange={flash}/></MemoryRouter>);
        await screen.findByText('user-59');
        await userEvent.click(screen.getByRole('button', {name: /^Username/}));
        const first = () => within(screen.getAllByRole('row')[1]).getByText(/^user-/).textContent;
        expect(first()).toBe('user-00');
        await userEvent.click(screen.getByRole('button', {name: /^Username/}));
        expect(first()).toBe('user-59');
    });
});

describe('task failure status', () => {
    it('says Sync failed and keeps the detail and time behind it, tolerating a missing time', async () => {
        render(<TaskFailureStatus failure={{task: 'accounts.reconcile-user', message: 'Home directory owner did not match'}}/>);
        expect(screen.getByText('Sync failed')).toBeInTheDocument();
        expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
        expect(screen.queryByText(/accounts\.reconcile-user/)).not.toBeInTheDocument();
        await userEvent.click(screen.getByText('Sync failed'));
        expect(await screen.findByText('Home directory owner did not match')).toBeVisible();
    });
});
