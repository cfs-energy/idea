import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import FileBrowserClient, {FileOperation} from "../client/file-browser-client";
import {
    fileActivityStore,
    formatOperationOutcome,
    formatOperationProgress,
    operationPercent,
    UploadSender
} from "./file-activity-store";

function makeOperation(overrides: Partial<FileOperation> = {}): FileOperation {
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
        bytes_done: 100 * 1024 * 1024,
        bytes_total: 200 * 1024 * 1024,
        failures: [],
        failures_count: 0,
        created_at: 1735372800,
        updated_at: 1735372805,
        finished_at: null,
        message: null,
        download_path: null,
        ...overrides
    };
}

function makeMockClient(operations: FileOperation[] = []): {
    client: FileBrowserClient
    listOperations: ReturnType<typeof vi.fn>
    cancelOperation: ReturnType<typeof vi.fn>
    dismissOperation: ReturnType<typeof vi.fn>
} {
    const listOperations = vi.fn().mockResolvedValue({operations});
    const cancelOperation = vi.fn().mockResolvedValue({operation: makeOperation({state: "cancelled"})});
    const dismissOperation = vi.fn().mockResolvedValue({});
    const client = {
        listOperations,
        cancelOperation,
        dismissOperation
    } as Partial<FileBrowserClient> as FileBrowserClient;
    return {client, listOperations, cancelOperation, dismissOperation};
}

describe("file-activity-store", () => {
    beforeEach(() => {
        fileActivityStore.reset();
        vi.useFakeTimers();
    });

    afterEach(() => {
        fileActivityStore.reset();
        vi.useRealTimers();
        vi.restoreAllMocks();
        Object.defineProperty(document, "visibilityState", {value: "visible", configurable: true});
    });

    it("formats progress and outcomes in plain words with items, optional totals, and server messages", () => {
        expect(formatOperationProgress(makeOperation({bytes_total: null, bytes_done: 0}))).toBe("312,400 of 500,000 items");
        expect(formatOperationProgress(makeOperation())).toBe("312,400 of 500,000 items · 100 MiB of 200 MiB");
        expect(operationPercent(makeOperation())).toBe(62);
        expect(formatOperationProgress(makeOperation({items_done: 120, items_total: null, bytes_total: null, bytes_done: 0}))).toBe("120 items");
        expect(formatOperationProgress(makeOperation({items_done: 120, items_total: null, bytes_total: null, bytes_done: 100 * 1024 * 1024}))).toBe("120 items · 100 MiB");
        expect(operationPercent(makeOperation({items_total: null, bytes_total: null}))).toBeNull();
        expect(formatOperationProgress(makeOperation({state: "queued"}))).toBe("Waiting to start");
        expect(formatOperationOutcome(makeOperation({state: "done", items_done: 500000, items_total: 500000}))).toBe("500,000 items · 100 MiB");
        expect(formatOperationOutcome(makeOperation({state: "done", items_done: 40, items_total: null, bytes_done: 0, message: "4 existing items skipped"}))).toBe("40 items · 4 existing items skipped");
        expect(formatOperationOutcome(makeOperation({state: "partial", items_done: 400, items_total: null, failures_count: 3, message: "2 existing items skipped"}))).toBe("400 items · 3 failed · 2 existing items skipped");
        expect(formatOperationOutcome(makeOperation({state: "partial", items_done: 400, failures_count: 3, message: "2 existing items skipped"}))).toBe("400 of 500,000 items · 3 failed · 2 existing items skipped");
        expect(formatOperationOutcome(makeOperation({state: "cancelled", items_done: 12, message: "Stopped early"}))).toBe("Cancelled after 12 items · Stopped early");
    });

    it("polls every 2s while active, slows to 5s after 60s, pauses when hidden, and stops when idle", async () => {
        const running = makeOperation({state: "running"});
        const {client, listOperations} = makeMockClient([running]);

        await fileActivityStore.loadOperations(client);
        expect(listOperations).toHaveBeenCalledTimes(1);

        // Fast polling at 2s intervals during the first 60s.
        await vi.advanceTimersByTimeAsync(2000);
        expect(listOperations).toHaveBeenCalledTimes(2);

        // Hide the tab: polling must pause completely.
        Object.defineProperty(document, "visibilityState", {value: "hidden", configurable: true});
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(20000);
        expect(listOperations).toHaveBeenCalledTimes(2);

        // Returning to visible triggers an immediate poll.
        Object.defineProperty(document, "visibilityState", {value: "visible", configurable: true});
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
        expect(listOperations).toHaveBeenCalledTimes(3);

        // Advance well past 60s (20s hidden + 45s visible) so the next scheduled poll uses 5s.
        await vi.advanceTimersByTimeAsync(45000);
        // Drain any tick right on the boundary, then verify the slow 5s cadence.
        await vi.advanceTimersByTimeAsync(5000);
        const countAtSlow = listOperations.mock.calls.length;
        await vi.advanceTimersByTimeAsync(2000);
        expect(listOperations.mock.calls.length).toBe(countAtSlow);
        await vi.advanceTimersByTimeAsync(3100);
        expect(listOperations.mock.calls.length).toBe(countAtSlow + 1);

        // Once the operation completes, finishedVersion bumps and polling stops.
        const versionBefore = fileActivityStore.get().finishedVersion;
        listOperations.mockResolvedValue({operations: [makeOperation({state: "done"})]});
        await vi.advanceTimersByTimeAsync(5000);
        expect(fileActivityStore.get().finishedVersion).toBe(versionBefore + 1);
        const finalCount = listOperations.mock.calls.length;
        await vi.advanceTimersByTimeAsync(30000);
        expect(listOperations.mock.calls.length).toBe(finalCount);
    });

    it("cancels and dismisses server operations through the client", async () => {
        const running = makeOperation({state: "running"});
        const {client, cancelOperation, dismissOperation} = makeMockClient([running]);
        await fileActivityStore.loadOperations(client);

        await fileActivityStore.cancelOperation(client, "op-1");
        expect(cancelOperation).toHaveBeenCalledWith({operation_id: "op-1"});
        expect(fileActivityStore.get().operations[0].state).toBe("cancelled");

        await fileActivityStore.dismissOperation(client, "op-1");
        expect(dismissOperation).toHaveBeenCalledWith({operation_id: "op-1"});
        expect(fileActivityStore.get().operations).toHaveLength(0);
    });

    it("uploads one file per request, arms beforeunload, and preserves done files on cancel", async () => {
        vi.useRealTimers();
        const sent: string[] = [];
        const controls: {finishFirst: (() => void) | null; abortSecond: (() => void) | null} = {
            finishFirst: null,
            abortSecond: null
        };

        const sender: UploadSender = (_endpoint, _token, items) => {
            const name = items[0].name;
            sent.push(name);
            let resolveDone: (result: {ok: boolean; message: string | null}) => void = () => {};
            const done = new Promise<{ok: boolean; message: string | null}>((resolve) => {
                resolveDone = resolve;
            });
            if (name === "a.txt") {
                controls.finishFirst = () => resolveDone({ok: true, message: null});
            } else if (name === "b.txt") {
                controls.abortSecond = () => resolveDone({ok: false, message: "Upload cancelled."});
            } else {
                queueMicrotask(() => resolveDone({ok: true, message: null}));
            }
            return {
                done,
                abort: () => {
                    controls.abortSecond?.();
                }
            };
        };

        const batchId = fileActivityStore.startUpload(
            "/home/alex",
            "/upload?cwd=/home/alex",
            [
                {file: new File(["a"], "a.txt"), name: "a.txt"},
                {file: new File(["b"], "b.txt"), name: "b.txt"},
                {file: new File(["c"], "c.txt"), name: "c.txt"}
            ],
            () => Promise.resolve("token-1"),
            sender
        );

        await vi.waitFor(() => expect(sent).toEqual(["a.txt"]));
        const unloadEvent = new Event("beforeunload", {cancelable: true});
        window.dispatchEvent(unloadEvent);
        expect(unloadEvent.defaultPrevented).toBe(true);

        controls.finishFirst?.();
        await vi.waitFor(() => expect(sent).toEqual(["a.txt", "b.txt"]));
        fileActivityStore.cancelUpload(batchId);

        await vi.waitFor(() => {
            const batch = fileActivityStore.get().uploads.find((item) => item.id === batchId);
            expect(batch?.files.map((file) => file.state)).toEqual(["done", "cancelled", "cancelled"]);
        });
        expect(sent).toEqual(["a.txt", "b.txt"]);
    });

    it("keeps an operation started while an older list request was still in flight", async () => {
        const {client, listOperations} = makeMockClient([]);
        const started = makeOperation({id: "op-new"});
        let answerOldList: (result: {operations: FileOperation[]}) => void = () => {};
        listOperations.mockReturnValueOnce(new Promise((resolve) => { answerOldList = resolve; }));
        listOperations.mockResolvedValue({operations: [started]});

        const loading = fileActivityStore.loadOperations(client);
        fileActivityStore.trackOperation(client, started);
        answerOldList({operations: []});
        await loading;
        expect(fileActivityStore.get().operations.map((op) => op.id)).toEqual(["op-new"]);

        let answerOldPoll: (result: {operations: FileOperation[]}) => void = () => {};
        listOperations.mockReturnValueOnce(new Promise((resolve) => { answerOldPoll = resolve; }));
        await vi.advanceTimersByTimeAsync(2000);
        const second = makeOperation({id: "op-second"});
        fileActivityStore.trackOperation(client, second);
        answerOldPoll({operations: [{...started, state: "done"}]});
        await vi.advanceTimersByTimeAsync(0);
        expect(fileActivityStore.get().operations.map((op) => op.id)).toContain("op-second");
    });

    it("sends nothing when an upload is cancelled while the sign-in is being renewed", async () => {
        vi.useRealTimers();
        let giveToken: (token: string) => void = () => {};
        const sender = vi.fn<UploadSender>();
        const batchId = fileActivityStore.startUpload(
            "/home/alex",
            "/upload?cwd=/home/alex",
            [{file: new File(["a"], "a.txt"), name: "a.txt"}],
            () => new Promise((resolve) => { giveToken = resolve; }),
            sender
        );
        fileActivityStore.cancelUpload(batchId);
        giveToken("token-1");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(sender).not.toHaveBeenCalled();
        expect(fileActivityStore.get().uploads[0].cancelledCount).toBe(1);
    });

    it("clears state on owner change", async () => {
        const {client} = makeMockClient([makeOperation({state: "done"})]);
        fileActivityStore.setOwner("alex");
        await fileActivityStore.loadOperations(client);
        expect(fileActivityStore.get().operations).toHaveLength(1);

        fileActivityStore.setOwner("sam");
        expect(fileActivityStore.get().operations).toHaveLength(0);
    });

    it("handles progress updates on a 10,000-file upload batch in O(1) per tick without cloning", async () => {
        vi.useRealTimers();
        const hooks: {
            onProgress: ((loaded: number, total: number) => void) | null
            abortCurrent: (() => void) | null
        } = {onProgress: null, abortCurrent: null};

        const sender: UploadSender = (_endpoint, _token, _items, onProgress) => {
            hooks.onProgress = onProgress;
            let resolveDone: (result: {ok: boolean; message: string | null}) => void = () => {};
            const done = new Promise<{ok: boolean; message: string | null}>((resolve) => {
                resolveDone = resolve;
            });
            hooks.abortCurrent = () => resolveDone({ok: false, message: "Upload cancelled."});
            return {done, abort: () => hooks.abortCurrent?.()};
        };

        const items = Array.from({length: 10000}, (_, index) => ({
            file: new File(["payload"], `f-${index}.bin`),
            name: `f-${index}.bin`
        }));

        const batchId = fileActivityStore.startUpload(
            "/home/alex",
            "/upload?cwd=/home/alex",
            items,
            () => Promise.resolve("tok"),
            sender
        );

        await vi.waitFor(() => expect(hooks.onProgress).not.toBeNull());
        const started = performance.now();
        for (let step = 1; step <= 500; step++) {
            hooks.onProgress?.(step, 500);
        }
        const elapsedMs = performance.now() - started;

        const batch = fileActivityStore.get().uploads.find((item) => item.id === batchId);
        expect(batch?.totalFiles).toBe(10000);
        expect(batch?.activeCount).toBe(10000);
        expect(elapsedMs).toBeLessThan(200);
        await vi.waitFor(() => {
            const updated = fileActivityStore.get().uploads.find((item) => item.id === batchId);
            expect(updated?.sentBytes).toBeGreaterThan(0);
        });

        fileActivityStore.cancelUpload(batchId);
        await vi.waitFor(() => {
            const current = fileActivityStore.get().uploads.find((item) => item.id === batchId);
            expect(current?.cancelledCount).toBe(10000);
            expect(current?.activeCount).toBe(0);
        });
    });
});
