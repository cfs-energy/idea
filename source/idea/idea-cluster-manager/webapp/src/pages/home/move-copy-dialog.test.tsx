import {render, screen, waitFor, within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach, describe, expect, it, vi} from "vitest";
import {initTestAppContext} from "../../test-support";
import {FileOperation} from "../../client/file-browser-client";
import MoveCopyDialog from "./move-copy-dialog";

function setupContext(listings: Record<string, Array<{name: string; is_dir: boolean}>>) {
    const context = initTestAppContext();
    const client = context.client().fileBrowser();
    vi.spyOn(client, "listFiles").mockImplementation(async ({cwd}) => {
        const path = cwd ?? "/home/alex";
        const entries = listings[path] ?? [];
        return {
            cwd: path,
            listing: entries.map((entry) => ({
                file_id: entry.name,
                name: entry.name,
                is_dir: entry.is_dir,
                is_hidden: false,
                size: 10
            }))
        };
    });
    const startOperation = vi.spyOn(client, "startOperation").mockImplementation(async (request) => {
        const operation: FileOperation = {
            id: "op-move-1",
            kind: request.kind,
            state: "running",
            title: `${request.kind} results`,
            sources_count: (request.sources ?? []).length,
            first_source: (request.sources ?? [""])[0],
            destination: request.destination ?? null,
            items_done: 0,
            items_total: 1,
            bytes_done: 0,
            bytes_total: null,
            failures: [],
            failures_count: 0,
            created_at: 1735372800,
            updated_at: 1735372801,
            finished_at: null,
            message: null,
            download_path: null
        };
        return {operation};
    });
    return {startOperation};
}

describe("MoveCopyDialog", () => {
    afterEach(() => vi.restoreAllMocks());

    it("supports quick jumps, conflict resolution, and sends on_conflict to StartOperation", async () => {
        const {startOperation} = setupContext({
            "/home/alex": [{name: "results", is_dir: true}],
            "/projects/alpha": [
                {name: "results", is_dir: true},
                {name: "archive", is_dir: true}
            ]
        });
        const onStarted = vi.fn();

        render(
            <MoveCopyDialog
                visible={true}
                mode="move"
                sources={[{path: "/home/alex/results", name: "results", isDir: true}]}
                initialCwd="/home/alex"
                homeDir="/home/alex"
                tiles={[
                    {name: "home", title: "Home", path: "/home/alex"},
                    {name: "alpha", title: "Project Alpha", path: "/projects/alpha"}
                ]}
                favorites={[{id: "/projects/alpha/archive", name: "archive", path: "/projects/alpha/archive", isDir: true}]}
                recentDestinations={[]}
                onClose={() => {}}
                onStarted={onStarted}
            />
        );

        const dialog = screen.getByRole("dialog");
        const user = userEvent.setup();

        // Starting in the same folder disables Move here.
        await waitFor(() => expect(within(dialog).getByRole("button", {name: "Move here"})).toBeDisabled());

        // Jump to Project Alpha, where "results" already exists -> conflict options appear.
        await user.click(within(dialog).getByRole("button", {name: "Project Alpha"}));
        expect(await within(dialog).findByText(/already exists/i)).toBeInTheDocument();

        // Choose "Keep both" and confirm.
        await user.click(within(dialog).getByLabelText(/Keep both/i));
        await user.click(within(dialog).getByRole("button", {name: "Move here"}));

        await waitFor(() =>
            expect(startOperation).toHaveBeenCalledWith(
                expect.objectContaining({
                    kind: "move",
                    sources: ["/home/alex/results"],
                    destination: "/projects/alpha",
                    on_conflict: "rename"
                })
            )
        );
        expect(onStarted).toHaveBeenCalledTimes(1);
    });

    it("blocks moving a folder into itself", async () => {
        setupContext({
            "/home/alex": [{name: "results", is_dir: true}],
            "/home/alex/results": [{name: "sub", is_dir: true}]
        });

        render(
            <MoveCopyDialog
                visible={true}
                mode="move"
                sources={[{path: "/home/alex/results", name: "results", isDir: true}]}
                initialCwd="/home/alex"
                homeDir="/home/alex"
                tiles={[{name: "home", title: "Home", path: "/home/alex"}]}
                favorites={[]}
                recentDestinations={[]}
                onClose={() => {}}
                onStarted={vi.fn()}
            />
        );

        const dialog = screen.getByRole("dialog");
        const user = userEvent.setup();
        await within(dialog).findByRole("button", {name: "results"});
        const input = within(dialog).getByRole("textbox");
        await user.clear(input);
        await user.type(input, "/home/alex/results/sub");
        await user.click(within(dialog).getByRole("button", {name: "Go"}));

        expect(await within(dialog).findByText(/into itself/i)).toBeInTheDocument();
        expect(within(dialog).getByRole("button", {name: "Move here"})).toBeDisabled();
    });

    it("does not move into the previous folder when a new path is typed without clicking Go", async () => {
        const {startOperation} = setupContext({
            "/home/alex": [{name: "results", is_dir: true}],
            "/projects/alpha": [],
            "/projects/beta": []
        });

        render(
            <MoveCopyDialog
                visible={true}
                mode="move"
                sources={[{path: "/home/alex/results", name: "results", isDir: true}]}
                initialCwd="/home/alex"
                homeDir="/home/alex"
                tiles={[
                    {name: "home", title: "Home", path: "/home/alex"},
                    {name: "alpha", title: "Project Alpha", path: "/projects/alpha"}
                ]}
                favorites={[]}
                recentDestinations={[]}
                onClose={() => {}}
                onStarted={vi.fn()}
            />
        );

        const dialog = screen.getByRole("dialog");
        const user = userEvent.setup();
        await user.click(within(dialog).getByRole("button", {name: "Project Alpha"}));
        await waitFor(() => expect(within(dialog).getByRole("button", {name: "Move here"})).toBeEnabled());

        const input = within(dialog).getByRole("textbox");
        await user.clear(input);
        await user.type(input, "/projects/beta");

        // Typing a different path without pressing Go must disable Move here so it never acts on /projects/alpha.
        expect(within(dialog).getByRole("button", {name: "Move here"})).toBeDisabled();

        await user.click(within(dialog).getByRole("button", {name: "Go"}));
        await waitFor(() => expect(within(dialog).getByRole("button", {name: "Move here"})).toBeEnabled());
        await user.click(within(dialog).getByRole("button", {name: "Move here"}));

        await waitFor(() =>
            expect(startOperation).toHaveBeenCalledWith(expect.objectContaining({destination: "/projects/beta"}))
        );
    });

    it("ignores stale folder loads when clicking two places quickly", async () => {
        const context = initTestAppContext();
        const client = context.client().fileBrowser();
        const pending: {
            resolveSlow: ((value: {cwd: string; listing: []}) => void) | null
            resolveFast: ((value: {cwd: string; listing: []}) => void) | null
        } = {resolveSlow: null, resolveFast: null};

        vi.spyOn(client, "listFiles").mockImplementation(({cwd}) => {
            if (cwd === "/projects/slow") {
                return new Promise((resolve) => { pending.resolveSlow = resolve; });
            }
            if (cwd === "/projects/fast") {
                return new Promise((resolve) => { pending.resolveFast = resolve; });
            }
            return Promise.resolve({cwd: cwd ?? "/home/alex", listing: []});
        });
        const startOperation = vi.spyOn(client, "startOperation").mockResolvedValue({
            operation: {
                id: "op-move-2", kind: "move", state: "running", title: "Move results",
                sources_count: 1, first_source: "/home/alex/results", destination: "/projects/fast",
                items_done: 0, items_total: null, bytes_done: 0, bytes_total: null,
                failures: [], failures_count: 0, created_at: 1, updated_at: 1,
                finished_at: null, message: null, download_path: null
            }
        });

        render(
            <MoveCopyDialog
                visible={true}
                mode="move"
                sources={[{path: "/home/alex/results", name: "results", isDir: true}]}
                initialCwd="/home/alex"
                homeDir="/home/alex"
                tiles={[
                    {name: "home", title: "Home", path: "/home/alex"},
                    {name: "slow", title: "Slow share", path: "/projects/slow"},
                    {name: "fast", title: "Fast share", path: "/projects/fast"}
                ]}
                favorites={[]}
                recentDestinations={[]}
                onClose={() => {}}
                onStarted={vi.fn()}
            />
        );

        const dialog = screen.getByRole("dialog");
        const user = userEvent.setup();
        await waitFor(() => expect(within(dialog).getByRole("button", {name: "Slow share"})).toBeInTheDocument());

        // Click Slow share, then immediately click Fast share while Slow is still pending.
        await user.click(within(dialog).getByRole("button", {name: "Slow share"}));
        await user.click(within(dialog).getByRole("button", {name: "Fast share"}));
        expect(within(dialog).getByRole("button", {name: "Move here"})).toBeDisabled();

        // Fast share resolves first, then Slow share arrives late and must be ignored.
        pending.resolveFast?.({cwd: "/projects/fast", listing: []});
        await waitFor(() => expect(within(dialog).getByRole("button", {name: "Move here"})).toBeEnabled());

        pending.resolveSlow?.({cwd: "/projects/slow", listing: []});
        await new Promise((resolve) => setTimeout(resolve, 20));

        await user.click(within(dialog).getByRole("button", {name: "Move here"}));
        await waitFor(() =>
            expect(startOperation).toHaveBeenCalledWith(expect.objectContaining({destination: "/projects/fast"}))
        );
    });

    it("reuses request_id on a plain retry, and generates a new request_id when destination or conflict choice changes", async () => {
        const {startOperation} = setupContext({
            "/home/alex": [{name: "results", is_dir: true}],
            "/projects/alpha": [{name: "results", is_dir: true}],
            "/projects/beta": [{name: "results", is_dir: true}]
        });
        startOperation
            .mockRejectedValueOnce({message: "Temporary error"})
            .mockRejectedValueOnce({message: "Still failing"})
            .mockRejectedValueOnce({message: "Still failing"});

        render(
            <MoveCopyDialog
                visible={true}
                mode="move"
                sources={[{path: "/home/alex/results", name: "results", isDir: true}]}
                initialCwd="/home/alex"
                homeDir="/home/alex"
                tiles={[
                    {name: "home", title: "Home", path: "/home/alex"},
                    {name: "alpha", title: "Project Alpha", path: "/projects/alpha"},
                    {name: "beta", title: "Project Beta", path: "/projects/beta"}
                ]}
                favorites={[]}
                recentDestinations={[]}
                onClose={() => {}}
                onStarted={vi.fn()}
            />
        );

        const dialog = screen.getByRole("dialog");
        const user = userEvent.setup();
        await user.click(within(dialog).getByRole("button", {name: "Project Alpha"}));
        await within(dialog).findByText(/already exists/i);

        // First attempt fails.
        await user.click(within(dialog).getByRole("button", {name: "Move here"}));
        await within(dialog).findByText("Temporary error");
        const firstId = startOperation.mock.calls[0][0].request_id;

        // Plain retry with identical inputs keeps the same request_id.
        await user.click(within(dialog).getByRole("button", {name: "Move here"}));
        await within(dialog).findByText("Still failing");
        const retryId = startOperation.mock.calls[1][0].request_id;
        expect(retryId).toBe(firstId);

        // Changing conflict policy gets a new request_id.
        await user.click(within(dialog).getByLabelText(/Keep both/i));
        await user.click(within(dialog).getByRole("button", {name: "Move here"}));
        await waitFor(() => expect(startOperation).toHaveBeenCalledTimes(3));
        const afterConflictId = startOperation.mock.calls[2][0].request_id;
        expect(afterConflictId).not.toBe(firstId);

        // Changing destination gets a new request_id.
        await user.click(within(dialog).getByRole("button", {name: "Project Beta"}));
        await within(dialog).findByText(/already exists/i);
        await user.click(within(dialog).getByRole("button", {name: "Move here"}));
        await waitFor(() => expect(startOperation).toHaveBeenCalledTimes(4));
        const afterDestId = startOperation.mock.calls[3][0].request_id;
        expect(afterDestId).not.toBe(afterConflictId);
    });

    it("blocks copying a folder into itself and explains why", async () => {
        setupContext({
            "/home/alex": [{name: "results", is_dir: true}],
            "/home/alex/results": [{name: "sub", is_dir: true}]
        });

        render(
            <MoveCopyDialog
                visible={true}
                mode="copy"
                sources={[{path: "/home/alex/results", name: "results", isDir: true}]}
                initialCwd="/home/alex"
                homeDir="/home/alex"
                tiles={[{name: "home", title: "Home", path: "/home/alex"}]}
                favorites={[]}
                recentDestinations={[]}
                onClose={() => {}}
                onStarted={vi.fn()}
            />
        );

        const dialog = screen.getByRole("dialog");
        const user = userEvent.setup();
        await within(dialog).findByRole("button", {name: "results"});
        const input = within(dialog).getByRole("textbox");
        await user.clear(input);
        await user.type(input, "/home/alex/results/sub");
        await user.click(within(dialog).getByRole("button", {name: "Go"}));

        expect(await within(dialog).findByText(/cannot copy a folder into itself/i)).toBeInTheDocument();
        expect(within(dialog).getByRole("button", {name: "Copy here"})).toBeDisabled();
    });

    it("keeps one primary button, uses neutral selected chips, shows the path once, and surfaces server limit errors plainly", async () => {
        const {startOperation} = setupContext({
            "/home/alex": [{name: "results", is_dir: true}],
            "/projects/alpha": [{name: "archive", is_dir: true}]
        });
        startOperation.mockRejectedValueOnce({
            errorCode: "INVALID_PARAMS",
            message: "Invalid params: Too many items selected (max 500)."
        });

        render(
            <MoveCopyDialog
                visible={true}
                mode="move"
                sources={[{path: "/home/alex/results", name: "results", isDir: true}]}
                initialCwd="/home/alex"
                homeDir="/home/alex"
                tiles={[
                    {name: "home", title: "Home", path: "/home/alex"},
                    {name: "alpha", title: "Project Alpha", path: "/projects/alpha"}
                ]}
                favorites={[]}
                recentDestinations={[]}
                onClose={() => {}}
                onStarted={vi.fn()}
            />
        );

        const dialog = screen.getByRole("dialog");
        const user = userEvent.setup();

        // Only one primary button in the dialog.
        expect(dialog.querySelectorAll(".ui-btn--primary")).toHaveLength(1);
        const homeChip = within(dialog).getByRole("button", {name: "Home"});
        expect(homeChip).toHaveAttribute("aria-pressed", "true");
        expect(homeChip.className).not.toContain("ui-btn--primary");

        // Destination path appears in the input, not duplicated as text in the subfolder header.
        expect(within(dialog).getByDisplayValue("/home/alex")).toBeInTheDocument();
        expect(within(dialog).queryByText("/home/alex")).toBeNull();
        expect(within(dialog).getByText("Subfolders")).toBeInTheDocument();

        // Selecting another place updates aria-pressed and shows plain server limit message on error.
        await user.click(within(dialog).getByRole("button", {name: "Project Alpha"}));
        expect(within(dialog).getByRole("button", {name: "Project Alpha"})).toHaveAttribute("aria-pressed", "true");
        expect(homeChip).toHaveAttribute("aria-pressed", "false");

        await user.click(within(dialog).getByRole("button", {name: "Move here"}));
        expect(await within(dialog).findByText("Too many items selected (max 500).")).toBeInTheDocument();
    });
});
