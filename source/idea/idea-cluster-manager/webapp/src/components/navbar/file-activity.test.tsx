import {render, screen, waitFor} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {initTestAppContext} from "../../test-support";
import {FileOperation} from "../../client/file-browser-client";
import {fileActivityStore} from "../../service/file-activity-store";
import FileActivity from "./file-activity";

function op(overrides: Partial<FileOperation> = {}): FileOperation {
    return {
        id: "op-1",
        kind: "delete",
        state: "running",
        title: "Delete old-runs",
        sources_count: 1,
        first_source: "/home/alex/old-runs",
        destination: null,
        items_done: 312400,
        items_total: 500000,
        bytes_done: 0,
        bytes_total: null,
        failures: [],
        failures_count: 0,
        created_at: 1735372800,
        updated_at: 1735372810,
        finished_at: null,
        message: null,
        download_path: null,
        ...overrides
    };
}

describe("FileActivity header control", () => {
    beforeEach(() => {
        fileActivityStore.reset();
    });

    afterEach(() => {
        fileActivityStore.reset();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("renders nothing when there are no operations or uploads", async () => {
        const context = initTestAppContext();
        const client = context.client().fileBrowser();
        vi.spyOn(client, "listOperations").mockResolvedValue({operations: []});
        await fileActivityStore.loadOperations(client);
        const {container} = render(<FileActivity/>);
        expect(fileActivityStore.get().loaded).toBe(true);
        expect(container.firstChild).toBeNull();
    });

    it("shows plain progress, cancels a running job, shows failures, and downloads a ready archive", async () => {
        const context = initTestAppContext();
        const client = context.client().fileBrowser();
        vi.spyOn(context.auth(), "getAccessToken").mockResolvedValue("tok");
        const running = op({id: "op-run", state: "running"});
        const failed = op({
            id: "op-fail",
            kind: "move",
            state: "partial",
            title: "Move results",
            items_done: 48,
            items_total: 50,
            failures_count: 2,
            failures: [
                {path: "/home/alex/results/locked.dat", message: "Permission denied"},
                {path: "/home/alex/results/in-use.dat", message: "File is busy"}
            ]
        });
        const archive = op({
            id: "op-zip",
            kind: "archive",
            state: "done",
            title: "Download reports",
            items_done: 12,
            items_total: 12,
            download_path: "/home/alex/.idea_downloads/reports.zip"
        });
        vi.spyOn(client, "listOperations").mockResolvedValue({operations: [running, failed, archive]});
        const cancelSpy = vi.spyOn(client, "cancelOperation").mockResolvedValue({
            operation: {...running, state: "cancelled"}
        });
        const dismissSpy = vi.spyOn(client, "dismissOperation").mockResolvedValue({});
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: () => Promise.resolve({download_url: "https://cluster.example/signed/reports.zip"})
        });
        vi.stubGlobal("fetch", fetchMock);
        const clicks: string[] = [];
        vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
            clicks.push(this.getAttribute("href") ?? "");
        });

        await fileActivityStore.loadOperations(client);
        render(<FileActivity/>);
        const user = userEvent.setup();
        const trigger = await screen.findByRole("button", {name: /File activity/i});
        await user.click(trigger);

        expect(await screen.findByText("312,400 of 500,000 items")).toBeInTheDocument();
        expect(screen.getByText(/Permission denied/)).toBeInTheDocument();
        expect(screen.getByText(/File is busy/)).toBeInTheDocument();

        await user.click(screen.getByRole("button", {name: "Cancel"}));
        expect(cancelSpy).toHaveBeenCalledWith({operation_id: "op-run"});

        await user.click(screen.getByRole("button", {name: "Download"}));
        await waitFor(() => expect(clicks).toEqual(["https://cluster.example/signed/reports.zip"]));

        const dismissButtons = screen.getAllByRole("button", {name: /^Dismiss/i});
        await user.click(dismissButtons[0]);
        expect(dismissSpy).toHaveBeenCalled();

        await user.keyboard("{Escape}");
        expect(screen.queryByRole("region", {name: "File activity"})).toBeNull();
    });

    it("does not claim it is safe to leave this page while browser uploads are running", async () => {
        initTestAppContext();
        fileActivityStore.startUpload(
            "/home/alex",
            "/upload?cwd=/home/alex",
            [{file: new File(["x"], "run.dat"), name: "run.dat"}],
            () => Promise.resolve("tok"),
            () => ({done: new Promise(() => {}), abort: () => {}})
        );

        render(<FileActivity/>);
        const user = userEvent.setup();
        await user.click(await screen.findByRole("button", {name: /File activity/i}));

        expect(screen.queryByText(/Safe to leave this page/i)).toBeNull();
        expect(screen.getByText(/Keep this tab open until uploads finish/i)).toBeInTheDocument();
    });

    it("renders running counts with no fake progress bar when totals are null, and shows op.message on finished operations", async () => {
        const context = initTestAppContext();
        const client = context.client().fileBrowser();
        const noTotalsRunning = op({
            id: "op-nototal",
            kind: "copy",
            state: "running",
            title: "Copy datasets",
            items_done: 1420,
            items_total: null,
            bytes_done: 64 * 1024 * 1024,
            bytes_total: null
        });
        const doneWithSkip = op({
            id: "op-skip",
            kind: "copy",
            state: "done",
            title: "Copy reports",
            items_done: 24,
            items_total: null,
            bytes_done: 0,
            bytes_total: null,
            message: "4 existing items skipped"
        });
        vi.spyOn(client, "listOperations").mockResolvedValue({operations: [noTotalsRunning, doneWithSkip]});

        await fileActivityStore.loadOperations(client);
        render(<FileActivity/>);
        const user = userEvent.setup();
        await user.click(await screen.findByRole("button", {name: /File activity/i}));

        expect(await screen.findByText("1,420 items · 64 MiB")).toBeInTheDocument();
        expect(screen.queryByRole("progressbar")).toBeNull();
        expect(screen.getByText("24 items · 4 existing items skipped")).toBeInTheDocument();
        expect(screen.getByText("Safe to leave this page")).toBeInTheDocument();
    });
});
