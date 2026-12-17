/** Behavioural characterization of the File Browser page: every assertion is something a user can
 * observe or something the API receives, so a list-component rebuild that passes this file unchanged
 * preserved the behaviour users depend on. The DRIVER section is the only component-coupled code. */

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { vi } from 'vitest';
import { Toasts, toast } from '../../ui';
import FileBrowser, { describeDownloadFailure, describeUploadFailure, describeUploadOutcome, isJobScript } from './file-browser';
import { addUploadItems, uploadBody, uploadName } from './upload-dialog';
import { decodeFileContent, encodeFileContent } from '../../common/utils';
import { FILE_BROWSER_PAGE_SIZE } from './file-browser-table';
import { initTestAppContext, mockViewport } from '../../test-support';

// ---------------------------------------------------------------------------
// jsdom environment
// ---------------------------------------------------------------------------

// jsdom has no layout for Range; the editor (CodeMirror) measures text with it after mount.
const emptyRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= emptyRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

// jsdom gives every element a 0x0 box, so a virtualizing list concludes the viewport is empty and
// renders zero rows. Give the document a real viewport. A non-virtualizing replacement is unaffected.
const REAL_GET_BOUNDING_CLIENT_RECT = Element.prototype.getBoundingClientRect;
const VIEWPORT = { width: 1280, height: 800, top: 0, left: 0, bottom: 800, right: 1280, x: 0, y: 0 };

beforeAll(() => {
    Element.prototype.getBoundingClientRect = function () {
        return { ...VIEWPORT, toJSON: () => VIEWPORT } as DOMRect;
    };
});

afterAll(() => {
    Element.prototype.getBoundingClientRect = REAL_GET_BOUNDING_CLIENT_RECT;
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const HOME = '/home/testuser';

interface EntryOverrides {
    size?: number;
    is_dir?: boolean;
    is_hidden?: boolean;
    mod_date?: string;
}

/** One entry of a FileBrowser.ListFiles listing, as the backend emits it. */
function entry(name: string, overrides: EntryOverrides = {}) {
    return {
        file_id: name,
        name: name,
        size: 0,
        is_dir: false,
        is_hidden: false,
        mod_date: '2026-01-02T03:04:05.000Z',
        ...overrides
    };
}

function dir(name: string) {
    return entry(name, { is_dir: true });
}

const PAGE_PROPS = {
    ideaPageId: 'file-browser',
    onPageChange: () => {},
    sideNavHeader: { text: 'IDEA', href: '#/' },
    sideNavItems: [],
    onSideNavChange: () => {}
} as any;

/** Renders the current URL query so tests can assert on the address bar. */
function UrlProbe() {
    const location = useLocation();
    return <span data-testid="url-query">{decodeURIComponent(location.search)}</span>;
}

interface HarnessOptions {
    listing?: any[];
    cwd?: string;
    url?: string;
    schedulerDeployed?: boolean;
    /** Bastion host settings; absent by default, which disables the File Transfer tab. */
    bastion?: any;
    /** The first listing fails this way, before the page has shown anything. */
    listFailure?: any;
    /** The signed-in user's home directory. Unknown by default, which leaves the trail starting at root. */
    home?: string;
    /** The listing was cut short by the server. */
    truncated?: boolean;
}

/** Renders the page with every backend call stubbed. Returns the API spies, the flashbar spy and a
 * userEvent session. */
function renderFileBrowser(options: HarnessOptions = {}) {
    const listing = options.listing ?? [dir('reports'), entry('notes.txt', { size: 12 })];
    const cwd = options.cwd ?? HOME;

    const context = initTestAppContext();
    const clusterSettings = context.getClusterSettingsService() as any;
    // The Bastion Host module gates the File Transfer tab; absent by default.
    if (options.bastion != null) {
        vi.spyOn(clusterSettings, 'getModuleSettings').mockResolvedValue(options.bastion);
    } else {
        vi.spyOn(clusterSettings, 'getModuleSettings').mockRejectedValue({ errorCode: 'MODULE_NOT_FOUND' });
    }
    vi.spyOn(clusterSettings, 'isSchedulerDeployed').mockReturnValue(options.schedulerDeployed === true);

    const client = context.client().fileBrowser();
    const api = {
        getStorageUsage: vi.spyOn(client, 'getStorageUsage').mockResolvedValue({state: 'computing', home: HOME}),
        listFiles: vi.spyOn(client, 'listFiles').mockResolvedValue({ cwd: cwd, listing: listing, truncated: options.truncated } as any),
        readFile: vi.spyOn(client, 'readFile').mockResolvedValue({ content: btoa('hello') } as any),
        saveFile: vi.spyOn(client, 'saveFile').mockResolvedValue({} as any),
        createFile: vi.spyOn(client, 'createFile').mockResolvedValue({} as any),
        deleteFolder: vi.spyOn(client, 'deleteFolder').mockResolvedValue({} as any),
        deleteFiles: vi.spyOn(client, 'deleteFiles').mockResolvedValue({} as any),
        renameFile: vi.spyOn(client, 'renameFile').mockResolvedValue({} as any),
        downloadFiles: vi.spyOn(client, 'downloadFiles').mockResolvedValue({
            download_url: 'https://cluster.example/archive.zip'
        } as any),
        checkFilesPermissions: vi.spyOn(client, 'checkFilesPermissions').mockResolvedValue({ results: [] } as any)
    };

    if (options.listFailure != null) {
        api.listFiles.mockRejectedValueOnce(options.listFailure);
    }

    vi.spyOn(context.auth(), 'getAccessToken').mockResolvedValue('test-access-token');
    if (options.home != null) {
        vi.spyOn(context.auth(), 'getUser').mockResolvedValue({ username: 'testuser', home_dir: options.home } as any);
    } else {
        vi.spyOn(context.auth(), 'getUser').mockRejectedValue(new Error('unavailable'));
    }

    // The signed-download-URL exchange is a plain fetch, not an IDEA RPC.
    const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ download_url: 'https://cluster.example/signed/notes.txt' })
    });
    vi.stubGlobal('fetch', fetchMock);

    // Both a download and "open in a new tab" end in a synthetic anchor click.
    const anchorClicks: { href: string; download: string | null; target: string | null }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        anchorClicks.push({
            href: this.getAttribute('href') || '',
            download: this.getAttribute('download'),
            target: this.getAttribute('target')
        });
    });

    // Long-running downloads report progress through the app flashbar. The page
    // replaces the whole item list on each step, so keep every item ever shown:
    // the intermediate "preparing" state is part of the behaviour.
    const flashbarItems: any[] = [];
    const flashbarSeen: { header: string; content: string }[] = [];
    const onFlashbarChange = vi.fn((event: any) => {
        flashbarItems.length = 0;
        flashbarItems.push(...(event.items || []));
        flashbarItems.forEach((item) => flashbarSeen.push({ header: item.header, content: String(item.content) }));
    });

    const rendered = render(
        <MemoryRouter initialEntries={[options.url ?? '/']}>
            <UrlProbe />
            <Toasts />
            <FileBrowser {...PAGE_PROPS} flashbarItems={flashbarItems} onFlashbarChange={onFlashbarChange} />
        </MemoryRouter>
    );

    const user = userEvent.setup();
    // userEvent installs the clipboard stub; spy on it afterwards so the page's
    // own success path still runs.
    const clipboardWrites: string[] = [];
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation((text: string) => {
        clipboardWrites.push(text);
        return Promise.resolve();
    });

    return {
        ...rendered,
        api,
        context,
        fetchMock,
        anchorClicks,
        clipboardWrites,
        onFlashbarChange,
        flashbarItems,
        flashbarSeen,
        user
    };
}

function urlQuery(): string {
    return screen.getByTestId('url-query').textContent || '';
}

// ===========================================================================
// DRIVER - the only component-coupled code here. Replacing the list component
// means re-pointing the functions below and nothing else.

/** The rendered file browser. The page mounts one per tab and only the active tab's panel has content. */
function browserRoot(): HTMLElement {
    const roots = Array.from(document.querySelectorAll('.soca-file-browser')) as HTMLElement[];
    const rendered = roots.filter((root) => (root.textContent || '').trim().length > 0);
    return rendered[rendered.length - 1] ?? roots[0];
}

/** Everything the file browser is currently showing, as one string. */
function browserText(): string {
    const root = browserRoot();
    return root ? root.textContent || '' : '';
}

/** The row for a named entry. Excludes the toolbar and the breadcrumb trail so a folder called
 * "reports" is not confused with a breadcrumb segment called "reports". */
function row(name: string): HTMLElement | null {
    const root = browserRoot();
    if (!root) {
        return null;
    }
    const candidates = Array.from(root.querySelectorAll('*')).filter((element) => {
        if ((element.textContent || '').trim() !== name) {
            return false;
        }
        if (Array.from(element.children).some((child) => (child.textContent || '').trim() === name)) {
            return false;
        }
        return element.closest('button') == null && element.closest('nav') == null;
    });
    return (candidates[candidates.length - 1] as HTMLElement) ?? null;
}

function requireRow(name: string): HTMLElement {
    const found = row(name);
    if (found == null) {
        throw new Error(`no row named "${name}". showing: ${browserText()}`);
    }
    return found;
}

async function waitForRow(name: string) {
    await waitFor(() => expect(row(name)).not.toBeNull(), { timeout: 10000 });
    return requireRow(name);
}

async function waitForNoRow(name: string) {
    await waitFor(() => expect(row(name)).toBeNull(), { timeout: 10000 });
}

/** A toolbar button, addressed the way a user reads it. */
function toolbarButton(label: string): HTMLElement | null {
    const root = browserRoot();
    if (!root) {
        return null;
    }
    const buttons = Array.from(root.querySelectorAll('button')) as HTMLElement[];
    return (
        buttons.find((button) => (button.getAttribute('title') || '').trim() === label) ??
        buttons.find((button) => (button.getAttribute('aria-label') || '').trim() === label) ??
        buttons.find((button) => (button.textContent || '').trim() === label) ??
        null
    );
}

function requireToolbarButton(label: string): HTMLElement {
    const button = toolbarButton(label);
    if (button == null) {
        throw new Error(`no toolbar button "${label}". showing: ${browserText()}`);
    }
    return button;
}

/** A segment of the breadcrumb trail. */
function breadcrumb(name: string): HTMLElement | null {
    const root = browserRoot();
    const nav = root ? root.querySelector('nav') : null;
    if (nav == null) {
        return null;
    }
    return (
        (Array.from(nav.querySelectorAll('button')) as HTMLElement[]).find(
            (button) => (button.textContent || '').trim() === name
        ) ?? null
    );
}

/** The full breadcrumb trail, root first. */
function breadcrumbTrail(): string[] {
    const root = browserRoot();
    const nav = root ? root.querySelector('nav') : null;
    if (nav == null) {
        return [];
    }
    return (Array.from(nav.querySelectorAll('button')) as HTMLElement[]).map((button) =>
        (button.textContent || '').trim()
    );
}

/** The in-directory filter box. */
function searchBox(): HTMLElement {
    const input = browserRoot().querySelector('input[type="text"]') as HTMLElement;
    if (input == null) {
        throw new Error('no search box in the file browser');
    }
    return input;
}

/** The "select all" checkbox in the table header. */
function headerSelectAllCheckbox(): HTMLElement {
    return within(browserRoot()).getByRole('checkbox', { name: /select all/i });
}

/** The selection checkbox on a named entry's own row. Clicking it, unlike clicking the row body,
 * gives that row DOM focus, which is what "the table has focus" means for the keyboard tests. */
function rowCheckbox(name: string): HTMLElement {
    const tr = requireRow(name).closest('tr');
    if (tr == null) {
        throw new Error(`no row element for "${name}"`);
    }
    return within(tr as HTMLElement).getByRole('checkbox');
}

/** True when the element, or an ancestor, is visually hidden. Menus for closed dropdowns stay
 * mounted, so this separates the menu the user is looking at from the ones they are not. */
function isVisuallyHidden(element: Element): boolean {
    let node: Element | null = element;
    while (node) {
        const style = (node as HTMLElement).style;
        if (style && (style.visibility === 'hidden' || style.display === 'none')) {
            return true;
        }
        node = node.parentElement;
    }
    return false;
}

/** An entry in whichever menu is currently open. */
function openMenuItem(label: string): HTMLElement | null {
    const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')) as HTMLElement[];
    return (
        items.filter((item) => (item.textContent || '').trim() === label).find((item) => !isVisuallyHidden(item)) ?? null
    );
}

/** A dialog, addressed by something written in it, which is how a user refers to one. Every modal
 * here is mounted at all times, so "the visible dialog" is not answerable in jsdom. */
function dialogContaining(text: string | RegExp): HTMLElement | null {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')) as HTMLElement[];
    return (
        dialogs.find((dialog) => {
            const content = dialog.textContent || '';
            return typeof text === 'string' ? content.includes(text) : text.test(content);
        }) ?? null
    );
}

async function findDialogContaining(text: string | RegExp): Promise<HTMLElement> {
    await waitFor(() => expect(dialogContaining(text)).not.toBeNull(), { timeout: 10000 });
    return dialogContaining(text)!;
}

type User = ReturnType<typeof userEvent.setup>;

/** Open an entry: a folder navigates into it, a file opens it. */
async function openEntry(user: User, name: string) {
    await user.dblClick(requireRow(name));
}

/** Select one entry, replacing any existing selection. */
async function selectEntry(user: User, name: string) {
    await user.click(requireRow(name));
}

/** Add an entry to the current selection. */
async function addToSelection(user: User, name: string) {
    await user.keyboard('{Control>}');
    await user.click(requireRow(name));
    await user.keyboard('{/Control}');
}

/** Shift-click an entry: extends the selection from the last plain click. */
async function selectRangeTo(user: User, name: string) {
    await user.keyboard('{Shift>}');
    await user.click(requireRow(name));
    await user.keyboard('{/Shift}');
}

/** Right-click an entry, without choosing anything. */
async function openContextMenu(user: User, name: string) {
    await user.pointer({ target: requireRow(name), keys: '[MouseRight]' });
    await waitFor(() => expect(openMenuItem('Delete files')).not.toBeNull(), { timeout: 10000 });
}

/** Right-click an entry and choose a named action from its context menu. */
async function chooseFromContextMenu(user: User, name: string, action: string) {
    await user.pointer({ target: requireRow(name), keys: '[MouseRight]' });
    await waitFor(() => expect(openMenuItem(action)).not.toBeNull(), { timeout: 10000 });
    await user.click(openMenuItem(action)!);
}

/** Open the toolbar's Actions menu. */
async function openActionsMenu(user: User) {
    await user.click(requireToolbarButton('Actions'));
}

/** Choose a named entry from the toolbar's Actions menu, which holds every per-file action and the
 * view options. */
async function chooseFromToolbarMenu(user: User, label: string) {
    await openActionsMenu(user);
    await waitFor(() => expect(openMenuItem(label)).not.toBeNull(), { timeout: 10000 });
    await user.click(openMenuItem(label)!);
}

/** Replace the whole contents of a text field. Not clear() + type(): the rename fields fall back to
 * the original name when empty, so clearing one is not something a user can actually do. */
async function replaceText(user: User, field: HTMLElement, value: string) {
    await user.tripleClick(field);
    await user.paste(value);
}

/** The number of entries the browser says the directory holds, with thousands separators removed. */
function reportedItemCount(): number | null {
    const match = browserText().replace(/[,\u00A0\u200B]/g, '').match(/\((?:\d+\/)?(\d+)\)/);
    return match ? Number(match[1]) : null;
}

/** The empty-directory message. */
function showsEmptyState(): boolean {
    return browserText().includes('This folder is empty.');
}

/** The upload request the page sent, captured instead of going to the network. */
class FakeUpload {
    static sent: FakeUpload[] = [];
    static answer = { status: 200, responseText: JSON.stringify({ success: true, payload: {} }) };
    method = '';
    url = '';
    headers: Record<string, string> = {};
    body: FormData | null = null;
    status = 0;
    responseText = '';
    upload: { onprogress?: (event: { loaded: number; total: number }) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    open(method: string, url: string) { this.method = method; this.url = url; }
    setRequestHeader(name: string, value: string) { this.headers[name] = value; }
    send(body: FormData) {
        this.body = body;
        FakeUpload.sent.push(this);
        Object.assign(this, FakeUpload.answer);
        queueMicrotask(() => this.onload?.());
    }
    abort() { this.onabort?.(); }
}

/** Opens the upload dialog, picks files and sends them. Returns the captured request. */
async function uploadThroughDialog(user: ReturnType<typeof userEvent.setup>, files: File[]) {
    await user.click(requireToolbarButton('Upload files'));
    const dialog = await screen.findByRole('dialog', { name: 'Upload files' });
    await user.upload(within(dialog).getByLabelText('Choose files'), files);
    await user.click(within(dialog).getByRole('button', { name: files.length > 1 ? `Upload ${files.length} files` : 'Upload' }));
    await waitFor(() => expect(FakeUpload.sent).toHaveLength(1));
    return { dialog, request: FakeUpload.sent[0] };
}

// ===========================================================================
// END DRIVER. Everything below is behavior.
// ===========================================================================

describe('file browser', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        toast.dismiss();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    describe('listing a directory', () => {
        it('lists the entries the API returned', async () => {
            renderFileBrowser({
                listing: [dir('reports'), entry('notes.txt', { size: 12 }), entry('data.csv', { size: 2048 })]
            });

            await waitForRow('notes.txt');
            expect(row('reports')).not.toBeNull();
            expect(row('data.csv')).not.toBeNull();
            expect(reportedItemCount()).toBe(3);
        });

        it('asks for the user default directory when the URL names none', async () => {
            const { api } = renderFileBrowser();

            await waitForRow('notes.txt');
            expect(api.listFiles).toHaveBeenCalledWith({ cwd: undefined });
        });

        it('opens the directory named in the URL', async () => {
            const { api } = renderFileBrowser({
                url: '/?cwd=/data/projects',
                cwd: '/data/projects',
                listing: [entry('run.log', { size: 64 })]
            });

            await waitForRow('run.log');
            expect(api.listFiles).toHaveBeenCalledWith({ cwd: '/data/projects' });
        });

        it('reports an empty directory as empty and lists nothing', async () => {
            renderFileBrowser({ listing: [] });

            await waitFor(() => expect(showsEmptyState()).toBe(true), { timeout: 10000 });
            expect(reportedItemCount()).toBe(0);
            expect(row('notes.txt')).toBeNull();
        });

        it('hides hidden entries until the user asks for them', async () => {
            const { user } = renderFileBrowser({
                listing: [entry('notes.txt', { size: 12 }), entry('.bashrc', { size: 7, is_hidden: true })]
            });

            await waitForRow('notes.txt');
            expect(row('.bashrc')).toBeNull();
            expect(reportedItemCount()).toBe(1);

            await chooseFromToolbarMenu(user, 'Show hidden files');

            await waitForRow('.bashrc');
            expect(reportedItemCount()).toBe(2);
        });
    });

    describe('navigating', () => {
        it('requests the folder a user opens', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('reports');
            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({ cwd: `${HOME}/reports`, listing: [entry('q1.txt')] } as any);

            await openEntry(user, 'reports');

            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: `${HOME}/reports` }));
            await waitForRow('q1.txt');
        });

        it('shows the current path as a breadcrumb trail', async () => {
            renderFileBrowser({ cwd: '/data/projects/alpha', listing: [entry('run.log')] });

            await waitForRow('run.log');
            expect(breadcrumbTrail()).toEqual(['root', 'data', 'projects', 'alpha']);
        });

        it('requests the parent when a user clicks an ancestor breadcrumb', async () => {
            const { api, user } = renderFileBrowser({ cwd: '/data/projects/alpha', listing: [entry('run.log')] });

            await waitForRow('run.log');
            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({ cwd: '/data/projects', listing: [dir('alpha'), dir('beta')] } as any);

            await user.click(breadcrumb('projects')!);

            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: '/data/projects' }));
            await waitForRow('beta');
            expect(breadcrumbTrail()).toEqual(['root', 'data', 'projects']);
        });

        it('keeps the current directory in the URL so it can be shared and reloaded', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('reports');
            await waitFor(() => expect(urlQuery()).toBe(`?cwd=${HOME}`));

            api.listFiles.mockResolvedValue({ cwd: `${HOME}/reports`, listing: [entry('q1.txt')] } as any);
            await openEntry(user, 'reports');

            await waitFor(() => expect(urlQuery()).toBe(`?cwd=${HOME}/reports`));
        });

        it('refreshes the current directory on request', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({ cwd: HOME, listing: [entry('notes.txt'), entry('added.txt')] } as any);

            await user.click(requireToolbarButton('Refresh'));

            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: HOME }));
            await waitForRow('added.txt');
        });
    });

    describe('creating a folder', () => {
        it('creates the folder the user named, then re-lists the directory', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await user.click(requireToolbarButton('Create folder'));

            const dialog = await findDialogContaining('Create folder');
            await user.type(within(dialog).getByLabelText(/Folder name/i), 'quarterly');

            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({ cwd: HOME, listing: [dir('quarterly'), entry('notes.txt')] } as any);
            await user.click(within(dialog).getByRole('button', { name: 'Create folder' }));

            await waitFor(() =>
                expect(api.createFile).toHaveBeenCalledWith({ cwd: HOME, filename: 'quarterly', is_folder: true })
            );
            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: HOME }));
            await waitForRow('quarterly');
        });

        it('shows the server message when the folder cannot be created', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.createFile.mockRejectedValue({ errorCode: 'DISK_QUOTA_EXCEEDED', message: 'Disk quota exceeded' });

            await user.click(requireToolbarButton('Create folder'));
            const dialog = await findDialogContaining('Create folder');
            await user.type(within(dialog).getByLabelText(/Folder name/i), 'quarterly');
            await user.click(within(dialog).getByRole('button', { name: 'Create folder' }));

            expect(await within(dialog).findByText('Disk quota exceeded')).toBeInTheDocument();
        });
    });

    describe('the file transfer tab', () => {
        const BASTION = { ssh_hostname: 'ssh.cluster.example', public: true, public_ip: '203.0.113.10' };

        it('gives the same host as the SSH access page', async () => {
            const { user } = renderFileBrowser({ bastion: BASTION });

            await waitForRow('notes.txt');
            await user.click(await screen.findByRole('tab', { name: 'File transfer' }));

            expect((await screen.findAllByText('ssh.cluster.example')).length).toBeGreaterThan(0);
            expect(screen.queryByText('203.0.113.10')).toBeNull();
        });

        it('says when a key could not be downloaded', async () => {
            const { user, context } = renderFileBrowser({ bastion: BASTION });
            vi.spyOn(context.auth(), 'downloadPrivateKey').mockRejectedValue({ message: 'key service is down' });

            await waitForRow('notes.txt');
            await user.click(await screen.findByRole('tab', { name: 'File transfer' }));
            await user.click((await screen.findAllByRole('button', { name: /Key file for macOS and Linux/ }))[0]);

            expect(await screen.findByText(/Could not download your key: key service is down/)).toBeInTheDocument();
        });

        it('shows the AWS Transfer setup only to administrators', async () => {
            const { user, context } = renderFileBrowser({ bastion: BASTION });
            const isAdmin = vi.spyOn(context.auth(), 'isAdmin').mockReturnValue(false);

            await waitForRow('notes.txt');
            await user.click(await screen.findByRole('tab', { name: 'File transfer' }));
            expect((await screen.findAllByText('FileZilla')).length).toBeGreaterThan(0);
            expect(screen.queryByText('AWS Transfer')).toBeNull();

            isAdmin.mockReturnValue(true);
            await user.click(screen.getByText('WinSCP'));
            expect(screen.getAllByText('AWS Transfer').length).toBeGreaterThan(0);
        });
    });

    describe('naming a new folder', () => {
        it('explains a name it cannot take, without asking the server', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await user.click(requireToolbarButton('Create folder'));
            const dialog = await findDialogContaining('Folder name');
            await user.type(within(dialog).getByRole('textbox'), 'my data');
            await user.click(within(dialog).getByRole('button', { name: /submit|create/i }));

            expect((await within(dialog).findAllByText(/can only contain letters, numbers/)).length).toBeGreaterThan(0);
            expect(api.createFile).not.toHaveBeenCalled();
        });

        it('drops the internal prefix from what the server says', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.createFile.mockRejectedValue({ errorCode: 'INVALID_PARAMS', message: 'Invalid params: directory: runs already exists under: /x' });
            await user.click(requireToolbarButton('Create folder'));
            const dialog = await findDialogContaining('Folder name');
            await user.type(within(dialog).getByRole('textbox'), 'runs');
            await user.click(within(dialog).getByRole('button', { name: /submit|create/i }));

            expect(await within(dialog).findByText('directory: runs already exists under: /x')).toBeInTheDocument();
        });
    });

    describe('uploading', () => {
        beforeEach(() => {
            FakeUpload.sent = [];
            FakeUpload.answer = { status: 200, responseText: JSON.stringify({ success: true, payload: {} }) };
            vi.stubGlobal('XMLHttpRequest', FakeUpload);
        });

        it('sends the chosen files in one PUT to the current directory, with a fresh token', async () => {
            const { user, api } = renderFileBrowser({ cwd: '/data/projects' });

            await waitForRow('notes.txt');
            const { request } = await uploadThroughDialog(user, [
                new File(['a'], 'a.txt', { type: 'text/plain' }),
                new File(['b'], 'b.txt', { type: 'text/plain' })
            ]);

            expect(request.method).toBe('PUT');
            expect(request.url).toBe('http://localhost:8080/cluster-manager/api/v1/upload?cwd=/data/projects');
            expect(request.headers.Authorization).toBe('Bearer test-access-token');
            expect(request.body!.getAll('files[]').map((part) => (part as File).name)).toEqual(['a.txt', 'b.txt']);
            // the listing is read again so the new files show
            await waitFor(() => expect(api.listFiles.mock.calls.length).toBeGreaterThan(1));
        });

        it('targets a folder whose name has special characters', async () => {
            const { user } = renderFileBrowser({ cwd: '/data/a&b' });

            await waitForRow('notes.txt');
            const { request } = await uploadThroughDialog(user, [new File(['a'], 'a.txt')]);

            expect(new URL(request.url).searchParams.get('cwd')).toBe('/data/a&b');
        });

        it('shows why an upload failed in the dialog', async () => {
            FakeUpload.answer = { status: 403, responseText: JSON.stringify({ error_code: 'UNAUTHORIZED_ACCESS', message: 'Unauthorized Access' }) };
            const { user } = renderFileBrowser();

            await waitForRow('notes.txt');
            const { dialog } = await uploadThroughDialog(user, [new File(['a'], 'a.txt')]);

            expect(await within(dialog).findByText("You don't have permission to add files to this folder.")).toBeInTheDocument();
        });

        it('says when an upload was saved under another name', async () => {
            FakeUpload.answer = { status: 200, responseText: JSON.stringify({ success: true, payload: {
                files_renamed: [{ original_name: 'my data.csv', final_name: 'my_data.csv' }],
                files_skipped: ['µ']
            } }) };
            const { user } = renderFileBrowser();

            await waitForRow('notes.txt');
            const { dialog } = await uploadThroughDialog(user, [new File(['a'], 'my data.csv')]);

            expect(await within(dialog).findByText(
                'Saved my data.csv as my_data.csv. Not saved: µ. The name or folder path could not be used: rename it and upload it again.'
            )).toBeInTheDocument();
        });

        it('stays open on a stray click beside it, and closes on Back', async () => {
            const { user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await user.click(requireToolbarButton('Upload files'));
            const dialog = await screen.findByRole('dialog', { name: 'Upload files' });
            await user.click(dialog.parentElement!);
            expect(screen.getByRole('dialog', { name: 'Upload files' })).toBeInTheDocument();

            window.dispatchEvent(new PopStateEvent('popstate'));
            await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Upload files' })).toBeNull());
        });

        it('says nothing when every file kept its name', () => {
            expect(describeUploadOutcome({ files_renamed: [], files_skipped: [] })).toBeNull();
        });

        it('falls back to plain words for an answer it cannot read', () => {
            expect(describeUploadFailure('<html>Bad Gateway</html>')).toBe('The upload failed. Try again.');
            expect(describeUploadFailure(JSON.stringify({ error_code: 'INVALID_PARAMS', message: 'cwd parameter is required' }))).toBe('cwd parameter is required');
        });
    });

    describe('downloading', () => {
        it('downloads a single small file directly', async () => {
            const { user, fetchMock, anchorClicks, api } = renderFileBrowser();

            await waitForRow('notes.txt');
            await chooseFromContextMenu(user, 'notes.txt', 'Download files');

            await waitFor(() => expect(fetchMock).toHaveBeenCalled());
            const [url, init] = fetchMock.mock.calls[0];
            expect(url).toBe('http://localhost:8080/cluster-manager/api/v1/generate-download-url');
            expect(init.method).toBe('POST');
            expect(JSON.parse(init.body)).toEqual({ file: `${HOME}/notes.txt` });

            // The user's browser is handed the signed URL.
            await waitFor(() => expect(anchorClicks).toHaveLength(1));
            expect(anchorClicks[0].href).toBe('https://cluster.example/signed/notes.txt');
            expect(anchorClicks[0].download).toBe('notes.txt');

            // A single small file is not an archive job.
            expect(api.downloadFiles).not.toHaveBeenCalled();
        });

        it('asks the server to build an archive for several selected files', async () => {
            const { api, user } = renderFileBrowser({
                listing: [entry('a.txt', { size: 10 }), entry('b.txt', { size: 20 })]
            });

            await waitForRow('a.txt');
            await selectEntry(user, 'a.txt');
            await addToSelection(user, 'b.txt');

            await chooseFromContextMenu(user, 'b.txt', 'Download files');

            await waitFor(() =>
                expect(api.downloadFiles).toHaveBeenCalledWith({ files: [`${HOME}/a.txt`, `${HOME}/b.txt`] })
            );
        });

        it('asks the server to build an archive for a directory', async () => {
            const { api, user } = renderFileBrowser({ listing: [dir('reports')] });

            await waitForRow('reports');
            await chooseFromContextMenu(user, 'reports', 'Download files');

            await waitFor(() => expect(api.downloadFiles).toHaveBeenCalledWith({ files: [`${HOME}/reports`] }));
        });

        it('tells the user an archive is being prepared, then that it is ready', async () => {
            const { user, flashbarSeen } = renderFileBrowser({ listing: [dir('reports')] });

            await waitForRow('reports');
            await chooseFromContextMenu(user, 'reports', 'Download files');

            await waitFor(() => expect(flashbarSeen.map((item) => item.header)).toContain('Download ready'), {
                timeout: 10000
            });
            const headers = flashbarSeen.map((item) => item.header);
            expect(headers.indexOf('Preparing download')).toBeGreaterThanOrEqual(0);
            expect(headers.indexOf('Preparing download')).toBeLessThan(headers.indexOf('Download ready'));
        });

        it('says when the zip is missing files that could not be read', async () => {
            const { api, user, flashbarSeen } = renderFileBrowser({ listing: [dir('reports')] });

            await waitForRow('reports');
            api.downloadFiles.mockResolvedValue({ download_url: '/data/home/x/idea_downloads/a.zip', skipped_files: 3 } as any);
            await chooseFromContextMenu(user, 'reports', 'Download files');

            await waitFor(() => expect(flashbarSeen.map((item) => item.header)).toContain('Download ready'));
            expect(flashbarSeen.find((item) => item.header === 'Download ready')!.content).toBe(
                'Your zip is ready. 3 files could not be read and are not in it.'
            );
        });

        it('surfaces a failure to prepare the archive', async () => {
            const { api, user, flashbarSeen } = renderFileBrowser({ listing: [dir('reports')] });

            await waitForRow('reports');
            api.downloadFiles.mockRejectedValue({ errorCode: 'GENERAL_ERROR', message: 'archive failed' });

            await chooseFromContextMenu(user, 'reports', 'Download files');

            await waitFor(() => expect(flashbarSeen.map((item) => item.header)).toContain('Download failed'), {
                timeout: 10000
            });
            expect(flashbarSeen.find((item) => item.header === 'Download failed')!.content).toContain('archive failed');
        });
    });

    describe('a refused download', () => {
        const refused = () => ({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ success: false, error_code: 'UNAUTHORIZED_ACCESS', message: 'Unauthorized Access' })
        });

        it('hands the browser nothing and says why', async () => {
            const { user, fetchMock, anchorClicks } = renderFileBrowser();

            await waitForRow('notes.txt');
            fetchMock.mockResolvedValue(refused());
            await chooseFromContextMenu(user, 'notes.txt', 'Download files');

            expect(await screen.findByText(/You do not have access to notes\.txt/)).toBeInTheDocument();
            expect(anchorClicks).toHaveLength(0);
        });

        it('does not call a large file ready when it was refused', async () => {
            const { user, fetchMock, anchorClicks, flashbarSeen } = renderFileBrowser({
                listing: [entry('big.dat', { size: 20 * 1024 * 1024 })]
            });

            await waitForRow('big.dat');
            fetchMock.mockResolvedValue(refused());
            await chooseFromContextMenu(user, 'big.dat', 'Download files');

            await waitFor(() => expect(flashbarSeen.map((item) => item.header)).toContain('Download failed'));
            await new Promise((resolve) => setTimeout(resolve, 600));
            expect(flashbarSeen.map((item) => item.header)).not.toContain('Download ready');
            expect(anchorClicks).toHaveLength(0);
        });

        it('reports an archive that was built but could not be handed over', async () => {
            const { user, fetchMock, flashbarSeen } = renderFileBrowser({ listing: [dir('reports')] });

            await waitForRow('reports');
            fetchMock.mockResolvedValue(refused());
            await chooseFromContextMenu(user, 'reports', 'Download files');

            await waitFor(() => expect(flashbarSeen.map((item) => item.header)).toContain('Download failed'));
            expect(flashbarSeen.map((item) => item.header)).not.toContain('Download ready');
        });

        it('says an archive that ran out of time is about size, not access', async () => {
            const { api, user, flashbarSeen } = renderFileBrowser({ listing: [dir('reports')] });

            await waitForRow('reports');
            api.downloadFiles.mockRejectedValue({ errorCode: 'FILE_OPERATION_TIMED_OUT', message: 'stopped' });
            await chooseFromContextMenu(user, 'reports', 'Download files');

            await waitFor(() => expect(flashbarSeen.map((item) => item.header)).toContain('Download failed'));
            expect(flashbarSeen.find((item) => item.header === 'Download failed')!.content).toMatch(/took too long to prepare.*SSH access page/);
        });

        it('never shows an error code', async () => {
            const { api, user, flashbarSeen } = renderFileBrowser({ listing: [dir('reports')] });

            await waitForRow('reports');
            api.downloadFiles.mockRejectedValue({ errorCode: 'GENERAL_ERROR', message: 'disk full' });
            await chooseFromContextMenu(user, 'reports', 'Download files');

            await waitFor(() => expect(flashbarSeen.map((item) => item.header)).toContain('Download failed'));
            const failed = flashbarSeen.find((item) => item.header === 'Download failed')!;
            expect(failed.content).toBe("Couldn't download reports: disk full");
        });
    });

    describe('deleting', () => {
        it('says what could not be deleted and refreshes the list', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.deleteFiles.mockRejectedValue({
                errorCode: 'DELETE_FAILED',
                message: 'Could not delete 1 of 1: notes.txt (permission denied)'
            });
            await chooseFromContextMenu(user, 'notes.txt', 'Delete files');
            const dialog = await findDialogContaining("This can't be undone");
            const callsBefore = api.listFiles.mock.calls.length;
            await user.click(within(dialog).getByRole('button', { name: /delete|confirm|yes|ok/i }));

            expect(await screen.findByText('Could not delete 1 of 1: notes.txt (permission denied)')).toBeInTheDocument();
            await waitFor(() => expect(api.listFiles.mock.calls.length).toBeGreaterThan(callsBefore));
        });

        it('keeps the folder dialog open when part of the folder could not be deleted', async () => {
            const { api, user } = renderFileBrowser();
            await waitForRow('reports');
            api.getStorageUsage.mockResolvedValue({
                state: 'ready', home: HOME, measured_at: Date.now() / 1000,
                folder: { identity: { device: '1', inode: '2' }, path: `${HOME}/reports`, name: 'reports', bytes: 1, files: 1, newest_mtime: null, oldest_mtime: null, unchanged_90_days_bytes: 0, partial: false }
            } as any);
            api.deleteFolder.mockRejectedValue({ errorCode: 'DELETE_FAILED', message: 'Could not delete 1 of 1' });

            await selectEntry(user, 'reports');
            await chooseFromToolbarMenu(user, 'Delete folder');
            const dialog = await findDialogContaining('Permanently delete');
            await user.type(await within(dialog).findByLabelText(/Type reports to confirm/), 'reports');
            await user.click(within(dialog).getByRole('button', { name: 'Delete folder' }));

            expect(await within(dialog).findByText("Some of this folder could not be deleted. What's left is still there.")).toBeInTheDocument();
        });

        it('swaps the toolbar for the selection bar, which keeps Actions and enables Delete folder for one folder', async () => {
            const {user} = renderFileBrowser();
            await waitForRow('reports');
            const deleteFolderEnabled = async () => {
                await user.click(screen.getByRole('button', {name: 'Actions'}));
                await waitFor(() => expect(openMenuItem('Delete folder')).not.toBeNull());
                const enabled = openMenuItem('Delete folder')!.getAttribute('aria-disabled') !== 'true';
                await user.keyboard('{Escape}');
                return enabled;
            };
            expect(toolbarButton('Upload files')).not.toBeNull();
            expect(await deleteFolderEnabled()).toBe(false);
            await selectEntry(user, 'reports');
            const bar = screen.getByRole('toolbar', {name: 'Selection actions'});
            expect(toolbarButton('Upload files')).toBeNull();
            expect(within(bar).getByRole('button', {name: 'Actions'})).toBeInTheDocument();
            expect(await deleteFolderEnabled()).toBe(true);
            await addToSelection(user, 'notes.txt');
            expect(await deleteFolderEnabled()).toBe(false);
            await user.click(within(bar).getByRole('button', {name: 'Clear selection'}));
            expect(screen.queryByRole('toolbar', {name: 'Selection actions'})).toBeNull();
            expect(toolbarButton('Upload files')).not.toBeNull();
        });

        it('requires the exact folder name and sends one delete even on a double click', async () => {
            const {api, user} = renderFileBrowser();
            const measured = Date.now() / 1000;
            api.getStorageUsage.mockResolvedValue({
                state: 'ready', home: HOME, measured_at: measured,
                folder: {path: `${HOME}/reports`, name: 'reports', bytes: 1024, files: 2,
                    newest_mtime: measured - 10 * 86400, oldest_mtime: measured - 100 * 86400,
                    unchanged_90_days_bytes: 512, partial: false, identity: {device: '12', inode: '34'}}
            });
            let finishDelete: (value: any) => void = () => {};
            api.deleteFolder.mockImplementation(() => new Promise(resolve => { finishDelete = resolve; }));
            await waitForRow('reports');
            await chooseFromContextMenu(user, 'reports', 'Delete folder');
            const dialog = await findDialogContaining('Permanently delete');
            expect(await within(dialog).findByText('Size: 1 KiB in 2 files')).toBeInTheDocument();
            expect(within(dialog).getByText(/Last changed: 10 days ago/)).toBeInTheDocument();
            expect(api.getStorageUsage).toHaveBeenCalledWith({folder: `${HOME}/reports`, refresh: true});
            const confirm = within(dialog).getByRole('button', {name: 'Delete folder'});
            const input = within(dialog).getByRole('textbox', {name: 'Type reports to confirm deletion'});
            expect(confirm).toBeDisabled();
            await user.type(input, 'Reports');
            expect(confirm).toBeDisabled();
            await user.clear(input);
            await user.type(input, 'reports ');
            expect(confirm).toBeDisabled();
            expect(api.deleteFolder).not.toHaveBeenCalled();
            await user.clear(input);
            await user.type(input, 'reports');
            expect(confirm).toBeEnabled();
            await user.dblClick(confirm);
            expect(api.deleteFolder).toHaveBeenCalledTimes(1);
            expect(api.deleteFolder).toHaveBeenCalledWith({path: `${HOME}/reports`, identity: {device: '12', inode: '34'}});
            api.listFiles.mockClear();
            finishDelete({});
            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({cwd: HOME}));
            await waitFor(() => expect(dialogContaining('Permanently delete')).toBeNull());
        });

        it('refuses folder deletion with partial usage and cancels without deleting', async () => {
            const {api, user} = renderFileBrowser();
            api.getStorageUsage.mockResolvedValue({state: 'ready', home: HOME, measured_at: Date.now() / 1000,
                folder: {path: `${HOME}/reports`, name: 'reports', bytes: 10, files: 1,
                    newest_mtime: null, oldest_mtime: null, unchanged_90_days_bytes: 0, partial: true}});
            await waitForRow('reports');
            await chooseFromContextMenu(user, 'reports', 'Delete folder');
            const dialog = await findDialogContaining('Permanently delete');
            await user.type(within(dialog).getByRole('textbox'), 'reports');
            expect(within(dialog).getByRole('button', {name: 'Delete folder'})).toBeDisabled();
            expect(within(dialog).getByText(/too large to measure/)).toBeInTheDocument();
            await user.click(within(dialog).getByRole('button', {name: 'Cancel'}));
            expect(api.deleteFolder).not.toHaveBeenCalled();
        });

        it('does not allow mixed selections to bypass folder confirmation', async () => {
            const {api, user} = renderFileBrowser();
            await waitForRow('reports');
            await selectEntry(user, 'reports');
            await addToSelection(user, 'notes.txt');
            await user.pointer({target: requireRow('notes.txt'), keys: '[MouseRight]'});
            await waitFor(() => expect(openMenuItem('Add to favorites')).not.toBeNull());
            expect(openMenuItem('Delete files')).toBeNull();
            expect(openMenuItem('Delete folder')).toBeNull();
            expect(api.deleteFiles).not.toHaveBeenCalled();
        });

        it('confirms with the user, names what will go, then deletes it', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await chooseFromContextMenu(user, 'notes.txt', 'Delete files');

            const dialog = await findDialogContaining("Delete notes.txt? This can't be undone.");
            expect(within(dialog).getByRole('heading', {name: 'Delete 1 file'})).toBeInTheDocument();
            expect(within(dialog).getByRole('button', {name: 'Delete 1 file'})).toHaveClass('ui-btn--danger');
            expect(within(dialog).getByText('notes.txt')).toBeInTheDocument();

            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({ cwd: HOME, listing: [dir('reports')] } as any);
            await user.click(within(dialog).getByRole('button', { name: /^Delete \d/ }));

            await waitFor(() => expect(api.deleteFiles).toHaveBeenCalledWith({ files: [`${HOME}/notes.txt`] }));
            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: HOME }));
            await waitForNoRow('notes.txt');
        });

        it('deletes everything the user selected', async () => {
            const { api, user } = renderFileBrowser({
                listing: [entry('a.txt', { size: 1 }), entry('b.txt', { size: 2 }), entry('c.txt', { size: 3 })]
            });

            await waitForRow('a.txt');
            await selectEntry(user, 'a.txt');
            await addToSelection(user, 'c.txt');

            await chooseFromContextMenu(user, 'c.txt', 'Delete files');
            const dialog = await findDialogContaining('Delete these 2 files?');
            expect(within(dialog).getByText('a.txt')).toBeInTheDocument();
            expect(within(dialog).getByText('c.txt')).toBeInTheDocument();
            expect(within(dialog).queryByText('b.txt')).toBeNull();

            await user.click(within(dialog).getByRole('button', { name: /^Delete \d/ }));

            await waitFor(() =>
                expect(api.deleteFiles).toHaveBeenCalledWith({ files: [`${HOME}/a.txt`, `${HOME}/c.txt`] })
            );
        });

        it('deletes nothing if the user backs out', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await chooseFromContextMenu(user, 'notes.txt', 'Delete files');

            const dialog = await findDialogContaining('Delete notes.txt?');
            await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

            await waitFor(() => expect(dialogContaining('Delete notes.txt?')).toBeNull());
            expect(api.deleteFiles).not.toHaveBeenCalled();
        });

        it('tells the user when the server refuses the delete', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.deleteFiles.mockRejectedValue({ errorCode: 'UNAUTHORIZED_ACCESS', message: 'not allowed' });

            await chooseFromContextMenu(user, 'notes.txt', 'Delete files');
            const dialog = await findDialogContaining('Delete notes.txt?');
            await user.click(within(dialog).getByRole('button', { name: /^Delete \d/ }));

            expect(await screen.findByText('Permission denied')).toBeInTheDocument();
        });
    });

    describe('renaming', () => {
        const RENAME_DIALOG = /^Rename /;

        it('checks permissions for the selection before offering to rename', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.checkFilesPermissions.mockResolvedValue({
                results: [{ file: `${HOME}/notes.txt`, has_permission: true, is_protected: false }]
            } as any);

            await chooseFromContextMenu(user, 'notes.txt', 'Rename');

            await waitFor(() =>
                expect(api.checkFilesPermissions).toHaveBeenCalledWith({
                    files: [`${HOME}/notes.txt`],
                    operation: 'rename'
                })
            );
            const dialog = await findDialogContaining(RENAME_DIALOG);
            expect(within(dialog).getByDisplayValue('notes.txt')).toBeInTheDocument();
        });

        it('renames the file to the name the user typed, then re-lists', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.checkFilesPermissions.mockResolvedValue({
                results: [{ file: `${HOME}/notes.txt`, has_permission: true, is_protected: false }]
            } as any);

            await chooseFromContextMenu(user, 'notes.txt', 'Rename');
            const dialog = await findDialogContaining(RENAME_DIALOG);

            await replaceText(user, within(dialog).getByDisplayValue('notes.txt'), 'minutes.txt');

            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({ cwd: HOME, listing: [dir('reports'), entry('minutes.txt')] } as any);
            await user.click(within(dialog).getByRole('button', { name: 'Rename 1 item' }));

            await waitFor(() =>
                expect(api.renameFile).toHaveBeenCalledWith({ file: `${HOME}/notes.txt`, new_name: 'minutes.txt' })
            );
            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: HOME }));
            await waitForRow('minutes.txt');
        });

        it('renames several selected files in one pass', async () => {
            const { api, user } = renderFileBrowser({
                listing: [entry('a.txt', { size: 1 }), entry('b.txt', { size: 2 })]
            });

            await waitForRow('a.txt');
            api.checkFilesPermissions.mockResolvedValue({
                results: [
                    { file: `${HOME}/a.txt`, has_permission: true, is_protected: false },
                    { file: `${HOME}/b.txt`, has_permission: true, is_protected: false }
                ]
            } as any);

            await selectEntry(user, 'a.txt');
            await addToSelection(user, 'b.txt');
            await chooseFromContextMenu(user, 'b.txt', 'Rename');

            const dialog = await findDialogContaining(RENAME_DIALOG);
            await replaceText(user, within(dialog).getByDisplayValue('a.txt'), 'alpha.txt');
            await replaceText(user, within(dialog).getByDisplayValue('b.txt'), 'bravo.txt');

            await user.click(within(dialog).getByRole('button', { name: 'Rename 2 items' }));

            await waitFor(() => expect(api.renameFile).toHaveBeenCalledTimes(2));
            expect(api.renameFile).toHaveBeenCalledWith({ file: `${HOME}/a.txt`, new_name: 'alpha.txt' });
            expect(api.renameFile).toHaveBeenCalledWith({ file: `${HOME}/b.txt`, new_name: 'bravo.txt' });
        });

        it('marks protected and forbidden entries and leaves them alone', async () => {
            const { api, user } = renderFileBrowser({
                listing: [
                    entry('ok.txt', { size: 1 }),
                    entry('locked.txt', { size: 2 }),
                    entry('forbidden.txt', { size: 3 })
                ]
            });

            await waitForRow('ok.txt');
            api.checkFilesPermissions.mockResolvedValue({
                results: [
                    { file: `${HOME}/ok.txt`, has_permission: true, is_protected: false },
                    { file: `${HOME}/locked.txt`, has_permission: true, is_protected: true },
                    { file: `${HOME}/forbidden.txt`, has_permission: false, is_protected: false }
                ]
            } as any);

            await selectEntry(user, 'ok.txt');
            await addToSelection(user, 'locked.txt');
            await addToSelection(user, 'forbidden.txt');
            await chooseFromContextMenu(user, 'ok.txt', 'Rename');

            const dialog = await findDialogContaining(RENAME_DIALOG);
            expect(within(dialog).getByText(/Protected, cannot be renamed/)).toBeInTheDocument();
            expect(within(dialog).getByText(/Permission denied/)).toBeInTheDocument();
            expect(within(dialog).getByDisplayValue('locked.txt')).toBeDisabled();
            expect(within(dialog).getByDisplayValue('forbidden.txt')).toBeDisabled();

            await replaceText(user, within(dialog).getByDisplayValue('ok.txt'), 'fine.txt');
            await user.click(within(dialog).getByRole('button', { name: 'Rename 1 item' }));

            await waitFor(() => expect(api.renameFile).toHaveBeenCalledTimes(1));
            expect(api.renameFile).toHaveBeenCalledWith({ file: `${HOME}/ok.txt`, new_name: 'fine.txt' });
            expect(await screen.findByText(/Skipped 2 protected or inaccessible items/)).toBeInTheDocument();
        });

        it('refuses to submit a name the server would reject', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.checkFilesPermissions.mockResolvedValue({
                results: [{ file: `${HOME}/notes.txt`, has_permission: true, is_protected: false }]
            } as any);

            await chooseFromContextMenu(user, 'notes.txt', 'Rename');
            const dialog = await findDialogContaining(RENAME_DIALOG);

            await replaceText(user, within(dialog).getByDisplayValue('notes.txt'), 'bad/name.txt');

            expect(await within(dialog).findByText(/cannot contain path separators/i)).toBeInTheDocument();
            expect(within(dialog).getByRole('button', { name: 'Fix invalid names' })).toBeDisabled();
            expect(api.renameFile).not.toHaveBeenCalled();
        });
    });

    describe('opening a file', () => {
        it('reads a text file and shows it in an editor', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await openEntry(user, 'notes.txt');

            await waitFor(() => expect(api.readFile).toHaveBeenCalledWith({ file: `${HOME}/notes.txt` }));
            expect(await screen.findByText(`${HOME}/notes.txt`)).toBeInTheDocument();
        });

        it('keeps characters outside plain ASCII when reading and saving', () => {
            // the base64 of the UTF-8 bytes of "1 µm → 2 Å", as the server sends it
            const fromServer = 'MSDCtW0g4oaSIDIgw4U=';

            expect(decodeFileContent(fromServer)).toBe('1 µm → 2 Å');
            expect(encodeFileContent('1 µm → 2 Å')).toBe(fromServer);
        });

        it('saves the edited file back to the same path', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await openEntry(user, 'notes.txt');

            const dialog = await findDialogContaining(`${HOME}/notes.txt`);
            await user.click(within(dialog).getByRole('button', { name: 'Save' }));

            await waitFor(() =>
                expect(api.saveFile).toHaveBeenCalledWith({ file: `${HOME}/notes.txt`, content: btoa('hello') })
            );
            expect(await screen.findByText('Saved')).toBeInTheDocument();
        });

        it('reports a rejected save instead of pretending it worked', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await openEntry(user, 'notes.txt');

            const dialog = await findDialogContaining(`${HOME}/notes.txt`);
            api.saveFile.mockRejectedValue({ errorCode: 'UNAUTHORIZED_ACCESS', message: 'nope' });
            await user.click(within(dialog).getByRole('button', { name: 'Save' }));

            expect(await screen.findByText(/Not saved: Permission denied/)).toBeInTheDocument();
        });

        it('refuses to open a file too large to edit, and does not fetch it', async () => {
            const { api, user, anchorClicks } = renderFileBrowser({
                listing: [entry('huge.log', { size: 6 * 1024 * 1024 })]
            });

            await waitForRow('huge.log');
            await openEntry(user, 'huge.log');

            const dialog = await findDialogContaining('huge.log is 6.0 MB');
            expect(api.readFile).not.toHaveBeenCalled();

            await user.click(within(dialog).getByRole('button', { name: 'Watch end of file' }));
            await waitFor(() => expect(anchorClicks).toHaveLength(1));
            expect(anchorClicks[0].href).toContain(`/#/home/file-browser/tail?file=${HOME}/huge.log`);
        });

        it('offers a download for a file too large to edit', async () => {
            const { user, fetchMock } = renderFileBrowser({
                listing: [entry('huge.log', { size: 6 * 1024 * 1024 })]
            });

            await waitForRow('huge.log');
            await openEntry(user, 'huge.log');

            const dialog = await findDialogContaining('huge.log is 6.0 MB');
            await user.click(within(dialog).getByRole('button', { name: 'Download' }));
            await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        });

        it('says a file is not text and downloads it only when asked', async () => {
            const { api, user, fetchMock } = renderFileBrowser({
                listing: [entry('image.png', { size: 1024 })]
            });

            await waitForRow('image.png');
            api.readFile.mockRejectedValue({ errorCode: 'NOT_A_TEXT_FILE', message: 'not text' });

            await openEntry(user, 'image.png');

            const dialog = await findDialogContaining("image.png isn't a text file");
            expect(fetchMock).not.toHaveBeenCalled();
            await user.click(within(dialog).getByRole('button', { name: 'Download' }));

            await waitFor(() => expect(fetchMock).toHaveBeenCalled());
            expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ file: `${HOME}/image.png` });
            // and the editor never showed it
            expect(screen.queryByText(`${HOME}/image.png`)).toBeNull();
        });
    });

    describe('acting on the selection', () => {
        it('copies the absolute path of the selected file', async () => {
            const { user, clipboardWrites } = renderFileBrowser();

            await waitForRow('notes.txt');
            await chooseFromContextMenu(user, 'notes.txt', 'Copy path');

            await waitFor(() => expect(clipboardWrites).toEqual([`${HOME}/notes.txt`]));
            expect(await screen.findByText(/notes\.txt path copied to clipboard/)).toBeInTheDocument();
        });

        it('opens the log tail view for the selected file in a new tab', async () => {
            const { user, anchorClicks } = renderFileBrowser();

            await waitForRow('notes.txt');
            await chooseFromContextMenu(user, 'notes.txt', 'Watch end of file');

            await waitFor(() => expect(anchorClicks).toHaveLength(1));
            expect(anchorClicks[0].href).toBe(`/#/home/file-browser/tail?file=${HOME}/notes.txt&cwd=${HOME}`);
            expect(anchorClicks[0].target).toBe('_blank');
        });

        it('keeps special characters in a name when opening other views', async () => {
            const { user, anchorClicks } = renderFileBrowser({ listing: [entry('a&b+c#d.log')] });

            await waitForRow('a&b+c#d.log');
            await chooseFromContextMenu(user, 'a&b+c#d.log', 'Watch end of file');

            await waitFor(() => expect(anchorClicks).toHaveLength(1));
            const query = anchorClicks[0].href.split('?')[1];
            expect(new URLSearchParams(query).get('file')).toBe(`${HOME}/a&b+c#d.log`);
        });

        it('does not offer file actions on a folder', async () => {
            const { user } = renderFileBrowser({ schedulerDeployed: true });

            await waitForRow('reports');
            await user.pointer({ target: requireRow('reports'), keys: '[MouseRight]' });
            await waitFor(() => expect(openMenuItem('Copy path')).not.toBeNull());

            for (const label of ['Watch end of file', 'Open in script editor', 'Submit job']) {
                expect(openMenuItem(label)).toBeNull();
            }
            expect(openMenuItem('Copy path')).not.toBeNull();
        });

        it('does not offer one-thing actions for several files', async () => {
            const { user } = renderFileBrowser({
                schedulerDeployed: true,
                listing: [entry('a.txt'), entry('b.txt')]
            });

            await waitForRow('a.txt');
            await selectEntry(user, 'a.txt');
            await addToSelection(user, 'b.txt');
            await openContextMenu(user, 'b.txt');

            for (const label of ['Watch end of file', 'Open in script editor', 'Submit job', 'Copy path']) {
                expect(openMenuItem(label)).toBeNull();
            }
        });

        it('hands a text file to the script workbench', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await chooseFromContextMenu(user, 'notes.txt', 'Open in script editor');

            await waitFor(() => expect(api.readFile).toHaveBeenCalledWith({ file: `${HOME}/notes.txt` }));
        });

        it('refuses to hand a binary file to the script workbench', async () => {
            const { api, user } = renderFileBrowser({ listing: [entry('binary.bin', { size: 1024 })] });

            await waitForRow('binary.bin');
            api.readFile.mockRejectedValue({ errorCode: 'NOT_A_TEXT_FILE', message: 'not text' });

            await chooseFromContextMenu(user, 'binary.bin', 'Open in script editor');

            await waitFor(() => expect(api.readFile).toHaveBeenCalledWith({ file: `${HOME}/binary.bin` }));
            expect(await screen.findByText(/Cannot open binary files in Script Workbench/)).toBeInTheDocument();
        });

        it('does not carry a Shift-click range anchor across a directory change', async () => {
            const { api, user, anchorClicks } = renderFileBrowser({
                cwd: `${HOME}/reports`,
                listing: [entry('m.txt'), entry('a.txt')]
            });

            await waitForRow('m.txt');
            // Anchors row index 1 (a.txt sorts to 0, m.txt to 1) in the old directory.
            await selectEntry(user, 'm.txt');

            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({
                cwd: HOME,
                listing: [entry('x.txt'), entry('y.txt'), entry('z.txt')]
            } as any);
            await user.click(breadcrumb('testuser')!);
            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: HOME }));
            await waitForRow('z.txt');

            // The anchor from the old directory is not in this listing, so this Shift-click falls
            // through to a plain single click on 'z.txt' rather than resolving row index 1.
            await selectRangeTo(user, 'z.txt');
            await chooseFromContextMenu(user, 'z.txt', 'Download files');

            await waitFor(() => expect(anchorClicks).toHaveLength(1));
            expect(anchorClicks[0].download).toBe('z.txt');
            expect(api.downloadFiles).not.toHaveBeenCalled();
        });

        it('does not carry a Shift-click range anchor past a filter that hides it', async () => {
            const { api, user, anchorClicks } = renderFileBrowser({
                listing: [entry('apple.txt'), entry('item-b.txt'), entry('item-c.txt'), entry('item-d.txt')]
            });

            await waitForRow('apple.txt');
            await selectEntry(user, 'apple.txt');

            await replaceText(user, searchBox(), 'item');
            await waitForRow('item-d.txt');
            await waitForNoRow('apple.txt');

            // The anchor ('apple.txt') is filtered out of view, so this
            // Shift-click must fall through to a plain single click on
            // 'item-d.txt' rather than sweeping in 'item-b.txt' and 'item-c.txt'.
            await selectRangeTo(user, 'item-d.txt');
            await chooseFromContextMenu(user, 'item-d.txt', 'Download files');

            await waitFor(() => expect(anchorClicks).toHaveLength(1));
            expect(anchorClicks[0].download).toBe('item-d.txt');
            expect(api.downloadFiles).not.toHaveBeenCalled();
        });
    });

    describe('scheduler integration', () => {
        it('offers no job submission when the scheduler is not deployed', async () => {
            const { user } = renderFileBrowser({ schedulerDeployed: false });

            await waitForRow('notes.txt');
            await openActionsMenu(user);
            await waitFor(() => expect(openMenuItem('Rename')).not.toBeNull());
            expect(openMenuItem('Submit job')).toBeNull();
            await user.keyboard('{Escape}');

            await openContextMenu(user, 'notes.txt');
            expect(openMenuItem('Submit job')).toBeNull();
        });

        it('offers job submission for the selected file when the scheduler is deployed', async () => {
            const { user } = renderFileBrowser({ schedulerDeployed: true });

            await waitForRow('notes.txt');
            await selectEntry(user, 'notes.txt');
            await chooseFromToolbarMenu(user, 'Submit job');

            await waitFor(() => expect(urlQuery()).toBe(`?input_file=${HOME}/notes.txt`));
        });
    });

    describe('favourites', () => {
        it('submits a favourite with the file filled in', async () => {
            const { user } = renderFileBrowser({ schedulerDeployed: true });

            await waitForRow('notes.txt');
            await selectEntry(user, 'notes.txt');
            await chooseFromToolbarMenu(user, 'Add to favorites');
            await user.click(screen.getByRole('tab', { name: 'Favorites' }));
            await waitForRow(`(${HOME}) notes.txt`);
            await selectEntry(user, `(${HOME}) notes.txt`);
            await chooseFromToolbarMenu(user, 'Submit job');

            await waitFor(() => expect(urlQuery()).toBe(`?input_file=${HOME}/notes.txt`));
        });


        it('remembers a favourite and shows it on the Favorites tab', async () => {
            const { user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await selectEntry(user, 'notes.txt');
            await chooseFromToolbarMenu(user, 'Add to favorites');

            await user.click(screen.getByRole('tab', { name: 'Favorites' }));
            await waitForRow(`(${HOME}) notes.txt`);
        });

        it('offers job submission only for a favourite file', async () => {
            const { user } = renderFileBrowser({ schedulerDeployed: true });
            await waitForRow('reports');
            await selectEntry(user, 'reports');
            await chooseFromToolbarMenu(user, 'Add to favorites');
            await user.click(screen.getByRole('tab', { name: 'Favorites' }));
            await waitForRow(`(${HOME}) reports`);
            await selectEntry(user, `(${HOME}) reports`);
            await openActionsMenu(user);
            await waitFor(() => expect(openMenuItem('Submit job')).not.toBeNull());
            expect(openMenuItem('Submit job')!.getAttribute('aria-disabled')).toBe('true');
        });

        it('survives a reload, because favourites are stored per user', async () => {
            const first = renderFileBrowser();

            await waitForRow('notes.txt');
            await selectEntry(first.user, 'notes.txt');
            await chooseFromToolbarMenu(first.user, 'Add to favorites');
            await waitFor(() => expect(localStorage.length).toBeGreaterThan(0));
            first.unmount();

            const second = renderFileBrowser();
            await waitForRow('notes.txt');
            await second.user.click(screen.getByRole('tab', { name: 'Favorites' }));
            await waitForRow(`(${HOME}) notes.txt`);
        });

        it('forgets a favourite the user removes', async () => {
            const { user } = renderFileBrowser();

            await waitForRow('notes.txt');
            await selectEntry(user, 'notes.txt');
            await chooseFromToolbarMenu(user, 'Add to favorites');

            await user.click(screen.getByRole('tab', { name: 'Favorites' }));
            await waitForRow(`(${HOME}) notes.txt`);

            await chooseFromContextMenu(user, `(${HOME}) notes.txt`, 'Remove from favorites');

            await waitForNoRow(`(${HOME}) notes.txt`);
        });

        it('returns to the file list at the favourite directory when one is opened', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('reports');
            await selectEntry(user, 'reports');
            await chooseFromToolbarMenu(user, 'Add to favorites');

            await user.click(screen.getByRole('tab', { name: 'Favorites' }));
            await waitForRow(`(${HOME}) reports`);

            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({ cwd: `${HOME}/reports`, listing: [entry('q1.txt')] } as any);
            await openEntry(user, `(${HOME}) reports`);

            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: `${HOME}/reports` }));
            await waitForRow('q1.txt');
        });
    });

    describe('searching and empty folders', () => {
        it('drops the search text on entering another folder', async () => {
            const { api, user } = renderFileBrowser({ listing: [dir('reports'), entry('notes.txt')] });

            await waitForRow('reports');
            await user.type(searchBox(), 'rep');
            await waitForNoRow('notes.txt');

            api.listFiles.mockResolvedValue({ cwd: `${HOME}/reports`, listing: [entry('summary.txt')] } as any);
            await openEntry(user, 'reports');

            await waitForRow('summary.txt');
            expect((searchBox() as HTMLInputElement).value).toBe('');
        });

        it('filters shortly after typing stops, not on every keystroke', async () => {
            const { user } = renderFileBrowser({ listing: [entry('alpha.txt'), entry('beta.txt')] });

            await waitForRow('alpha.txt');
            await user.click(searchBox());
            await user.paste('alpha');
            expect(row('beta.txt')).not.toBeNull();

            await waitForNoRow('beta.txt');
        });

        it('says when nothing matches, and offers to clear', async () => {
            const { user } = renderFileBrowser({ listing: [entry('notes.txt')] });

            await waitForRow('notes.txt');
            await user.type(searchBox(), 'zzz');

            expect(await screen.findByText('No names here match "zzz".')).toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: 'Clear' }));
            await waitForRow('notes.txt');
        });

        it('says when a folder holds only hidden files, and offers to show them', async () => {
            const { user } = renderFileBrowser({ listing: [entry('.bashrc', { is_hidden: true })] });

            expect(await screen.findByText('Only hidden files here.')).toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: 'Show hidden files' }));
            await waitForRow('.bashrc');
        });
    });

    describe('when the API fails', () => {
        it('tells the user why a directory would not open', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('reports');
            api.listFiles.mockRejectedValue({ errorCode: 'UNAUTHORIZED_ACCESS', message: 'Unauthorized Access' });

            await openEntry(user, 'reports');

            expect(await screen.findByText(/Cannot open \/home\/testuser\/reports\. It does not exist, is not a folder, or you do not have access/)).toBeInTheDocument();
            expect(screen.queryByText('Unauthorized Access')).toBeNull();
            // and leaves the user where they were
            expect(row('reports')).not.toBeNull();
            expect(breadcrumbTrail()).toEqual(['root', 'home', 'testuser']);
        });

        it('keeps the reason on screen, and clears it when a folder opens', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('reports');
            api.listFiles.mockRejectedValueOnce({ errorCode: 'UNAUTHORIZED_ACCESS', message: 'Unauthorized Access' });
            await openEntry(user, 'reports');
            await screen.findByText(/It does not exist/);

            await new Promise((resolve) => setTimeout(resolve, 2100));
            expect(screen.getByText(/It does not exist/)).toBeInTheDocument();

            // the folder stays selected after the failed open, and the selection bar has the toolbar's place
            await user.click(requireToolbarButton('Clear selection'));
            await user.click(requireToolbarButton('Refresh'));
            await waitFor(() => expect(screen.queryByText(/It does not exist/)).toBeNull());
        });

        it('says a listing that ran out of time took too long', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('reports');
            api.listFiles.mockRejectedValue({ errorCode: 'FILE_OPERATION_TIMED_OUT', message: 'stopped' });
            await openEntry(user, 'reports');

            expect(await screen.findByText(/took too long to list\. To see it, run this in a terminal: ls/)).toBeInTheDocument();
        });

        // the first listing asks for the home folder without a path, so there is no path to put in a command
        it('gives a command that works when the home folder took too long to list', async () => {
            renderFileBrowser({ listFailure: { errorCode: 'FILE_OPERATION_TIMED_OUT', message: 'stopped' } });

            expect(await screen.findByText("Your home folder took too long to list. To see it, run this in a terminal: ls ~")).toBeInTheDocument();
        });

        it('does not blame the open folder, which is empty, for a failed move to another', async () => {
            const { user, api } = renderFileBrowser({ listing: [] });
            await waitFor(() => expect(api.listFiles).toHaveBeenCalled());
            await waitFor(() => expect(browserText()).not.toContain('Loading'));
            api.listFiles.mockRejectedValueOnce({ errorCode: 'UNAUTHORIZED_ACCESS', message: 'Unauthorized Access' });
            await user.click(screen.getByRole('button', { name: /Refresh/ }));
            expect(await screen.findByText(/Cannot open/)).toBeInTheDocument();
            expect(browserText()).not.toContain('This folder could not be opened.');
        });

        it('does not call a folder that failed to open empty', async () => {
            renderFileBrowser({
                url: '/?cwd=/data/shared/locked',
                listFailure: { errorCode: 'UNAUTHORIZED_ACCESS', message: 'Unauthorized Access' }
            });

            expect(await screen.findByText(/Cannot open \/data\/shared\/locked/)).toBeInTheDocument();
            expect(browserText()).toContain('This folder could not be opened.');
            expect(showsEmptyState()).toBe(false);
        });

        it('tells the user why a rename could not be attempted', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.checkFilesPermissions.mockRejectedValue({ errorCode: 'GENERAL_ERROR', message: 'backend is down' });

            await chooseFromContextMenu(user, 'notes.txt', 'Rename');

            expect(await screen.findByText(/Failed to check permissions: backend is down/)).toBeInTheDocument();
            expect(api.renameFile).not.toHaveBeenCalled();
        });

        it('tells the user why a file would not open', async () => {
            const { api, user } = renderFileBrowser();

            await waitForRow('notes.txt');
            api.readFile.mockRejectedValue({ errorCode: 'GENERAL_ERROR', message: 'read failed' });

            await openEntry(user, 'notes.txt');

            expect(await screen.findByText('Could not open notes.txt: read failed')).toBeInTheDocument();
        });
    });

    describe('a directory with many entries', () => {
        // ListFiles has a paginator field it never populates: the backend returns the whole directory
        // in one response. Every other fixture in this suite is small, so only this test notices.
        const LARGE_DIRECTORY_SIZE = 5000;

        function name(index: number) {
            return `file-${String(index).padStart(5, '0')}.txt`;
        }

        function largeListing() {
            return Array.from({ length: LARGE_DIRECTORY_SIZE }, (_, index) => entry(name(index), { size: index }));
        }

        it('lists every entry and stays usable', async () => {
            const started = Date.now();
            const { user } = renderFileBrowser({ listing: largeListing() });

            await waitForRow(name(0));
            const elapsed = Date.now() - started;

            // The count is of the whole directory, not of a page of it.
            expect(reportedItemCount()).toBe(LARGE_DIRECTORY_SIZE);

            // Entries throughout the listing are reachable. Whether a given row
            // is already in the DOM or arrives when the list is filtered is the
            // component's business; that a user can get to it is not.
            for (const index of [2500, LARGE_DIRECTORY_SIZE - 1]) {
                await replaceText(user, searchBox(), name(index).replace('.txt', ''));
                await waitForRow(name(index));
            }

            // Not a benchmark, a smoke guard against a replacement that renders
            // every row, and a number to compare against after the swap.
            // eslint-disable-next-line no-console
            console.info(`[characterization] ${LARGE_DIRECTORY_SIZE}-entry directory first render: ${elapsed}ms`);
            expect(elapsed).toBeLessThan(20000);
        }, 120000);

        it('deletes only the entries selected out of a large directory', async () => {
            const { api, user } = renderFileBrowser({ listing: largeListing() });

            await waitForRow(name(0));
            await selectEntry(user, name(0));
            await addToSelection(user, name(2));

            await chooseFromContextMenu(user, name(2), 'Delete files');
            const dialog = await findDialogContaining('Delete these 2 files?');
            await user.click(within(dialog).getByRole('button', { name: /^Delete \d/ }));

            await waitFor(() =>
                expect(api.deleteFiles).toHaveBeenCalledWith({
                    files: [`${HOME}/${name(0)}`, `${HOME}/${name(2)}`]
                })
            );
        }, 120000);
    });

    describe('select all', () => {
        function manyEntries(count: number) {
            return Array.from({ length: count }, (_, index) => entry(`file-${String(index).padStart(4, '0')}.txt`));
        }

        it('says all pages are selected, and the delete dialog counts them without listing them all', async () => {
            const count = FILE_BROWSER_PAGE_SIZE + 20;
            const { user } = renderFileBrowser({ listing: manyEntries(count) });

            await waitForRow('file-0000.txt');
            await user.click(headerSelectAllCheckbox());
            expect(browserText()).toContain(`All ${count} in this view are selected, not just this page.`);

            await chooseFromContextMenu(user, 'file-0000.txt', 'Delete files');
            const dialog = await findDialogContaining(`Delete these ${count} files?`);
            expect(within(dialog).getByRole("heading", {name: `Delete ${count} files`})).toBeInTheDocument();
            expect(dialog.querySelectorAll('li')).toHaveLength(21);
            expect(within(dialog).getByText(`and ${count - 20} more`)).toBeInTheDocument();
        });

        it('covers the whole directory from the header checkbox, not just the page on screen', async () => {
            const count = FILE_BROWSER_PAGE_SIZE + 20;
            const { api, user } = renderFileBrowser({ listing: manyEntries(count) });

            await waitForRow('file-0000.txt');
            await user.click(headerSelectAllCheckbox());

            // The count reads against the whole directory rather than the page on screen.
            expect(browserText()).toMatch(new RegExp(`\\(${count}/${count}\\)`));

            await chooseFromContextMenu(user, 'file-0000.txt', 'Delete files');
            const dialog = await findDialogContaining(`Delete these ${count} files?`);
            await user.click(within(dialog).getByRole('button', { name: /^Delete \d/ }));

            const expectedFiles = manyEntries(count).map((file) => `${HOME}/${file.name}`);
            await waitFor(() => expect(api.deleteFiles).toHaveBeenCalledWith({ files: expectedFiles }));
        });

        it('clears the whole selection from the header checkbox once everything is checked', async () => {
            const count = FILE_BROWSER_PAGE_SIZE + 20;
            const { user } = renderFileBrowser({ listing: manyEntries(count) });

            await waitForRow('file-0000.txt');
            await user.click(headerSelectAllCheckbox());
            await waitFor(() => expect(browserText()).toMatch(new RegExp(`\\(${count}/${count}\\)`)));

            await user.click(headerSelectAllCheckbox());

            await waitFor(() => expect(browserText()).not.toMatch(/\(\d+\/\d+\)/));
            expect(reportedItemCount()).toBe(count);
        });

        it('selects the whole directory with Ctrl+A while the table has focus', async () => {
            const count = FILE_BROWSER_PAGE_SIZE + 20;
            const { user } = renderFileBrowser({ listing: manyEntries(count) });

            await waitForRow('file-0000.txt');
            await user.click(rowCheckbox('file-0000.txt'));

            await user.keyboard('{Control>}a{/Control}');

            await waitFor(() => expect(browserText()).toMatch(new RegExp(`\\(${count}/${count}\\)`)));
        });

        it('leaves Ctrl+A alone outside the table, such as while typing in the search box', async () => {
            const { user } = renderFileBrowser({ listing: [entry('apple.txt'), entry('banana.txt')] });

            await waitForRow('apple.txt');
            await user.click(searchBox());
            await user.keyboard('{Control>}a{/Control}');

            expect(browserText()).not.toMatch(/\(\d+\/\d+\)/);
        });

        it('clears the selection with Escape while the table has focus', async () => {
            const { user } = renderFileBrowser({ listing: [entry('apple.txt'), entry('banana.txt')] });

            await waitForRow('apple.txt');
            await user.click(rowCheckbox('apple.txt'));
            await waitFor(() => expect(browserText()).toMatch(/\(1\/2\)/));

            await user.keyboard('{Escape}');

            await waitFor(() => expect(browserText()).not.toMatch(/\(\d+\/\d+\)/));
        });
    });

    describe('toolbar, columns and path', () => {
        it('keeps only Refresh, Actions, Create folder and Upload files on the toolbar', async () => {
            const { user } = renderFileBrowser({ schedulerDeployed: true });

            await waitForRow('notes.txt');
            for (const label of ['Refresh', 'Actions', 'Create folder', 'Upload files']) {
                expect(toolbarButton(label)).not.toBeNull();
            }
            for (const label of ['Favorite', 'Add to favorites', 'Rename', 'Submit job', 'Submit Job']) {
                expect(toolbarButton(label)).toBeNull();
            }

            /** Which of the labels are enabled, read from one opening of the Actions menu. */
            const enabledIn = async (labels: string[]) => {
                await openActionsMenu(user);
                await waitFor(() => expect(openMenuItem(labels[0])).not.toBeNull());
                const result = labels.map((label) => openMenuItem(label)!.getAttribute('aria-disabled') !== 'true');
                await user.keyboard('{Escape}');
                return result;
            };
            const selectionActions = ['Open', 'Download files', 'Copy path', 'Rename', 'Add to favorites', 'Submit job',
                'Watch end of file', 'Open in script editor', 'Delete files'];
            expect(await enabledIn([...selectionActions, 'Show hidden files'])).toEqual([...selectionActions.map(() => false), true]);

            await selectEntry(user, 'notes.txt');
            expect(await enabledIn(selectionActions)).toEqual(selectionActions.map(() => true));
        });

        it('shows date and time, a dash for folder sizes, and the count beside the title', async () => {
            renderFileBrowser({
                listing: [dir('reports'), entry('notes.txt', { size: 2048, mod_date: '2026-01-02T03:04:05.000Z' })]
            });

            const notes = (await waitForRow('notes.txt')).closest('tr')!;
            const expected = new Intl.DateTimeFormat(undefined, {
                year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
            }).format(new Date('2026-01-02T03:04:05.000Z'));
            expect(notes.textContent).toContain(expected);
            expect(notes.textContent).toContain('2.0 KB');
            expect(requireRow('reports').closest('tr')!.textContent).toContain('–');
            expect(browserText()).toMatch(/My files\s*\(2\)/);
            expect(screen.getByRole('tab', { name: 'My files' })).toBeInTheDocument();
            expect(screen.getByRole('tab', { name: 'File transfer' })).toBeInTheDocument();
        });

        it('starts the trail at Home inside the home directory and still copies the real path', async () => {
            const { api, user, clipboardWrites } = renderFileBrowser({
                home: HOME,
                cwd: `${HOME}/reports`,
                listing: [entry('q1.txt')]
            });

            await waitForRow('q1.txt');
            await waitFor(() => expect(breadcrumbTrail()).toEqual(['Home', 'reports']));
            expect(breadcrumb('Home')!.closest('[title]')!.getAttribute('title')).toBe(HOME);

            await user.click(requireToolbarButton('Copy path'));
            await waitFor(() => expect(clipboardWrites).toContain(`${HOME}/reports`));

            api.listFiles.mockClear();
            api.listFiles.mockResolvedValue({ cwd: HOME, listing: [dir('reports')] } as any);
            await user.click(breadcrumb('Home')!);
            await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: HOME }));
        });

        it('shows the whole trail from root outside the home directory', async () => {
            renderFileBrowser({ home: HOME, cwd: '/data/projects', listing: [entry('run.log')] });

            await waitForRow('run.log');
            expect(breadcrumbTrail()).toEqual(['root', 'data', 'projects']);
        });
    });
});

/* Not covered: grid view, sort and search as features in their own right (asserting row order is the
 * coupling this file avoids), bytes reaching the server, the File Transfer tab, dark mode, icons, dropping
 * a folder (jsdom has no webkitGetAsEntry), and deleting at the filesystem root. Check those by hand. */

describe('the upload request', () => {
    const sentNames = (files: {name: string, relativePath?: string | null}[]) =>
        uploadBody(files.map((file) => ({ file: new File(['marker'], file.name), name: uploadName(file.name, file.relativePath) })))
            .getAll('files[]').map((part) => (part as File).name);

    it('sends each file of a chosen folder under its path from that folder', () => {
        expect(sentNames([
            {name: 'a.jpg', relativePath: 'photos/2024/a.jpg'},
            {name: 'a.jpg', relativePath: 'photos/2025/a.jpg'},
            {name: 'notes.txt', relativePath: 'photos/notes.txt'},
        ])).toEqual(['photos/2024/a.jpg', 'photos/2025/a.jpg', 'photos/notes.txt']);
    });

    it('sends the files of a dropped folder under their path, without the leading slash', () => {
        expect(sentNames([{name: 'a.jpg', relativePath: '/photos/a.jpg'}, {name: 'b.txt', relativePath: '/b.txt'}])).toEqual(['photos/a.jpg', 'b.txt']);
    });

    it('sends a plain file under its own name, as before', () => {
        expect(sentNames([{name: 'report.pdf'}, {name: 'data.csv', relativePath: 'data.csv'}])).toEqual(['report.pdf', 'data.csv']);
    });

    it('lists every file the server did not save', () => {
        const skipped = Array.from({length: 12}, (_, i) => `photos/bad${i}`);
        expect(describeUploadOutcome({files_skipped: skipped})).toBe(`Not saved: ${skipped.slice(0, 10).join(', ')}, and 2 more. The name or folder path could not be used: rename it and upload it again.`);
    });
});

describe('acting on a selection', () => {
    beforeEach(() => localStorage.clear());
    afterEach(() => {
        toast.dismiss();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    const bar = () => screen.getByRole('toolbar', { name: 'Selection actions' });

    it('shows the selection bar only while something is selected, and deletes files after a confirm', async () => {
        const { api, user } = renderFileBrowser();
        await waitForRow('notes.txt');
        expect(screen.queryByRole('toolbar', { name: 'Selection actions' })).toBeNull();

        await selectEntry(user, 'notes.txt');
        expect(within(bar()).getByText('1 selected')).toBeInTheDocument();
        await user.click(within(bar()).getByRole('button', { name: 'Delete' }));
        expect(api.deleteFiles).not.toHaveBeenCalled();
        const dialog = await findDialogContaining('Delete notes.txt?');
        await user.click(within(dialog).getByRole('button', { name: /^Delete \d/ }));
        await waitFor(() => expect(api.deleteFiles).toHaveBeenCalledWith({ files: [`${HOME}/notes.txt`] }));
    });

    it('copies the path of the one selected entry', async () => {
        // a wide screen: Copy path is on the bar (below 1180px it is in Actions)
        const restore = mockViewport(1440);
        try {
            const { user, clipboardWrites } = renderFileBrowser();
            await waitForRow('notes.txt');
            await selectEntry(user, 'notes.txt');
            await user.click(within(bar()).getByRole('button', { name: 'Copy path' }));
            await waitFor(() => expect(clipboardWrites).toContain(`${HOME}/notes.txt`));
        } finally {
            restore();
        }
    });

    it('keeps Copy path in Actions below 1180px so the bar stays on one row', async () => {
        const restore = mockViewport(1024);
        try {
            const { user } = renderFileBrowser();
            await waitForRow('notes.txt');
            await selectEntry(user, 'notes.txt');
            expect(within(bar()).queryByRole('button', { name: 'Copy path' })).toBeNull();
        } finally {
            restore();
        }
    });

    it('previews a selected text file, wrapped, and edits it from there', async () => {
        const { api, user } = renderFileBrowser();
        await waitForRow('notes.txt');
        await selectEntry(user, 'notes.txt');

        const preview = await screen.findByRole('complementary', { name: 'Preview of notes.txt' });
        await waitFor(() => expect(within(preview).getByText('hello')).toBeInTheDocument());
        expect(api.readFile).toHaveBeenCalledWith({ file: `${HOME}/notes.txt` });
        await user.click(within(preview).getByRole('button', { name: 'Edit' }));
        expect(await findDialogContaining(`${HOME}/notes.txt`)).toBeInTheDocument();
    });

    it('offers to submit only a job script as a job from the preview', async () => {
        const { user } = renderFileBrowser({ schedulerDeployed: true, listing: [entry('README.md'), entry('run.sh')] });
        await waitForRow('README.md');
        await selectEntry(user, 'README.md');
        const readme = await screen.findByRole('complementary', { name: 'Preview of README.md' });
        expect(within(readme).queryByRole('button', { name: 'Submit as job' })).toBeNull();

        await selectEntry(user, 'run.sh');
        const script = await screen.findByRole('complementary', { name: 'Preview of run.sh' });
        await user.click(within(script).getByRole('button', { name: 'Submit as job' }));
        await waitFor(() => expect(urlQuery()).toBe(`?input_file=${HOME}/run.sh`));
    });

    it('knows a job script by its extension', () => {
        expect(['run.sh', 'job.PBS', 'train.slurm', 'a.bash', 'x.job'].every(isJobScript)).toBe(true);
        expect(['README.md', 'sh', '.sh', 'case.cas', 'run.sh.bak'].some(isJobScript)).toBe(false);
    });

    it('names the one file in the delete confirm and makes the button a danger button', async () => {
        const { user } = renderFileBrowser();
        await waitForRow('notes.txt');
        await selectEntry(user, 'notes.txt');
        await user.click(within(bar()).getByRole('button', { name: 'Delete' }));
        const dialog = await findDialogContaining("Delete notes.txt? This can't be undone.");
        expect(within(dialog).getByRole('button', { name: 'Delete 1 file' })).toHaveClass('ui-btn--danger');
        expect(within(dialog).queryByRole('button', { name: 'Yes' })).toBeNull();
        expect(dialog.querySelector('li')).toBeNull();
    });

    it('does not fetch a large file to preview it', async () => {
        const { api, user } = renderFileBrowser({ listing: [entry('big.log', { size: 3 * 1024 * 1024 })] });
        await waitForRow('big.log');
        await selectEntry(user, 'big.log');

        const preview = await screen.findByRole('complementary', { name: 'Preview of big.log' });
        expect(within(preview).getByText(/3.0 MB is too large to preview/)).toBeInTheDocument();
        expect(within(preview).getByRole('button', { name: 'Watch end of file' })).toBeInTheDocument();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(api.readFile).not.toHaveBeenCalled();
    });
});

describe('on a phone', () => {
    let restore: () => void = () => {};
    beforeEach(() => {
        localStorage.clear();
        restore = mockViewport(375);
    });
    afterEach(() => {
        restore();
        vi.restoreAllMocks();
    });

    it('lists cards of name, then date and size, with Upload and one menu for the rest', async () => {
        const { api, user } = renderFileBrowser({
            listing: [dir('reports'), entry('notes.txt', { size: 2048, mod_date: '2025-11-29T12:00:00.000Z' })]
        });
        const notes = await screen.findByRole('button', { name: 'notes.txt' });
        const card = notes.closest('li')!;
        const day = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
            .format(new Date('2025-11-29T12:00:00.000Z'));
        expect(card.textContent).toContain(`${day} \u00b7 2.0 KB`);
        expect(within(card).getByRole('checkbox', { name: 'Select notes.txt' })).toBeInTheDocument();
        expect(document.querySelector('table')).toBeNull();

        expect(toolbarButton('Upload files')).not.toBeNull();
        expect(toolbarButton('Create folder')).toBeNull();
        await user.click(screen.getByRole('button', { name: 'More actions' }));
        await waitFor(() => expect(openMenuItem('Create folder')).not.toBeNull());
        expect(openMenuItem('Refresh')).not.toBeNull();
        await user.keyboard('{Escape}');

        // a tap on a file selects it; a tap on a folder opens it
        await user.click(notes);
        expect(screen.getByRole('toolbar', { name: 'Selection actions' })).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'reports' }));
        await waitFor(() => expect(api.listFiles).toHaveBeenCalledWith({ cwd: `${HOME}/reports` }));
    });
});

describe('a folder listed only in part', () => {
    afterEach(() => vi.restoreAllMocks());

    it('says the folder has more items and where to see them', async () => {
        renderFileBrowser({ truncated: true });
        await screen.findByText('notes.txt');
        expect(await screen.findByText('This folder has more items than are shown')).toBeInTheDocument();
        expect(screen.getByText(/Showing the first 10,000 items/)).toBeInTheDocument();
    });

    it('says nothing for a complete listing', async () => {
        renderFileBrowser();
        await screen.findByText('notes.txt');
        expect(screen.queryByText('This folder has more items than are shown')).not.toBeInTheDocument();
    });
});

describe('adding files to upload', () => {
    it('skips a file already listed, by name, size and modified time', () => {
        const item = (name: string, body: string, lastModified: number) => ({ file: new File([body], name, { lastModified }), name });
        const first = item('a.txt', 'a', 1);
        const list = addUploadItems([first], [item('a.txt', 'a', 1), item('a.txt', 'a', 2), item('a.txt', 'ab', 1), item('b.txt', 'b', 1), item('b.txt', 'b', 1)]);
        expect(list.map(({ file, name }) => [name, file.size, file.lastModified])).toEqual([
            ['a.txt', 1, 1], ['a.txt', 1, 2], ['a.txt', 2, 1], ['b.txt', 1, 1]
        ]);
    });
});

it('says what to do when a download fails, not the status code', () => {
    expect(describeDownloadFailure('README.md', {errorCode: 'FILE_NOT_FOUND', message: 'the server answered 404'})).toBe("Couldn't download README.md. It may have moved; refresh the folder and try again.");
    expect(describeDownloadFailure('README.md', {errorCode: 'HTTP_ERROR', message: 'the server answered 502'})).not.toMatch(/502/);
});
