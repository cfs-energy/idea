import {render, screen, waitFor, within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {describe, expect, it, vi} from "vitest";
import {TrashEntry} from "../../client/file-browser-client";
import {mockViewport} from "../../test-support";
import TrashView, {EmptyTrashModal} from "./trash-view";

const GIB = 1024 * 1024 * 1024;
const NOW = Math.floor(Date.now() / 1000);

const ENTRIES: TrashEntry[] = [
    {
        id: "tr-1",
        name: "sim-2025",
        original_path: "/home/alex/sim-2025",
        is_dir: true,
        trashed_at: NOW - 2 * 86400,
        empties_at: NOW + 5 * 86400,
        bytes: 210 * GIB,
        files: 42000
    },
    {
        id: "tr-2",
        name: "notes.txt",
        original_path: "/home/alex/docs/notes.txt",
        is_dir: false,
        trashed_at: NOW - 86400,
        empties_at: NOW + 6 * 86400,
        bytes: null,
        files: null
    }
];

describe("TrashView", () => {
    it("shows item name with path tooltip, capitalized summary, Empties column, and restores items", async () => {
        const onRestore = vi.fn().mockResolvedValue(undefined);
        const onEmptyAll = vi.fn();

        render(
            <TrashView
                entries={ENTRIES}
                retentionDays={7}
                loading={false}
                error={null}
                onRefresh={() => {}}
                onRestore={onRestore}
                onEmptyAll={onEmptyAll}
                onDeleteSelected={vi.fn()}
            />
        );

        // Capitalized sentence start for "At least ...".
        expect(screen.getByText(/^At least 210 GiB\./)).toBeInTheDocument();
        expect(screen.getByText(/7 days/)).toBeInTheDocument();
        expect(screen.getByText("/home/alex/docs")).toBeInTheDocument();
        const table = screen.getByRole("table", {name: /Trash/i});
        expect(within(table).getByText(/210/)).toBeInTheDocument();
        expect(within(table).getByText(/Not measured/i)).toBeInTheDocument();
        expect(within(table).getByText("notes.txt").closest("[title]")?.getAttribute("title")).toBe("/home/alex/docs/notes.txt");

        const user = userEvent.setup();
        const restoreButtons = within(table).getAllByRole("button", {name: "Restore"});
        await user.click(restoreButtons[0]);
        await waitFor(() => expect(onRestore).toHaveBeenCalledWith(["tr-1"]));

        await user.click(screen.getByRole("button", {name: "Empty now"}));
        expect(onEmptyAll).toHaveBeenCalledTimes(1);
    });

    it("keeps Empties visible at 820px and hides From instead", async () => {
        const restore = mockViewport(820);
        const OriginalResizeObserver = globalThis.ResizeObserver;
        const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
        Object.defineProperty(HTMLElement.prototype, "clientWidth", {configurable: true, value: 820});
        class Width820Observer {
            private readonly callback: ResizeObserverCallback;
            constructor(callback: ResizeObserverCallback) {
                this.callback = callback;
            }
            observe(target: Element) {
                this.callback(
                    [{target, contentRect: {width: 820} as DOMRectReadOnly} as ResizeObserverEntry],
                    this as ResizeObserver
                );
            }
            unobserve() {}
            disconnect() {}
        }
        vi.stubGlobal("ResizeObserver", Width820Observer);
        try {
            render(
                <TrashView
                    entries={ENTRIES}
                    retentionDays={7}
                    loading={false}
                    error={null}
                    onRefresh={() => {}}
                    onRestore={vi.fn()}
                    onEmptyAll={() => {}}
                    onDeleteSelected={vi.fn()}
                />
            );
            const table = screen.getByRole("table", {name: /Trash/i});
            await waitFor(() => expect(within(table).queryByRole("columnheader", {name: "From"})).toBeNull());
            expect(within(table).getByRole("columnheader", {name: "Empties"})).toBeInTheDocument();
        } finally {
            if (originalClientWidth) {
                Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
            }
            vi.stubGlobal("ResizeObserver", OriginalResizeObserver);
            restore();
        }
    });

    it("renders empty state with the 7-day note once, and renders error state cleanly", () => {
        const {rerender} = render(
            <TrashView
                entries={[]}
                retentionDays={7}
                loading={false}
                error={null}
                onRefresh={() => {}}
                onRestore={vi.fn()}
                onEmptyAll={() => {}}
                onDeleteSelected={vi.fn()}
            />
        );
        expect(screen.getByText("Trash is empty.")).toBeInTheDocument();
        expect(screen.getAllByText(/7 days/)).toHaveLength(1);
        expect(screen.queryByRole("button", {name: "Empty now"})).toBeNull();

        rerender(
            <TrashView
                entries={[]}
                retentionDays={7}
                loading={false}
                error="Could not read Trash."
                onRefresh={() => {}}
                onRestore={vi.fn()}
                onEmptyAll={() => {}}
                onDeleteSelected={vi.fn()}
            />
        );
        expect(screen.getByText("Could not read Trash.")).toBeInTheDocument();
    });

    it("confirms Empty now with item count and size before starting background delete", async () => {
        const onConfirm = vi.fn().mockResolvedValue(undefined);
        render(
            <EmptyTrashModal
                visible={true}
                entries={ENTRIES}
                busy={false}
                error={null}
                onCancel={() => {}}
                onConfirm={onConfirm}
            />
        );

        expect(screen.getByText(/2 items/)).toBeInTheDocument();
        expect(screen.getByText(/cannot be undone|permanent/i)).toBeInTheDocument();
        const user = userEvent.setup();
        await user.click(screen.getByRole("button", {name: "Empty trash"}));
        expect(onConfirm).toHaveBeenCalledTimes(1);
    });
});
