import {render, screen, waitFor, within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach, describe, expect, it, vi} from "vitest";
import {initTestAppContext} from "../../test-support";
import {FileOperation} from "../../client/file-browser-client";
import PermanentDeleteDialog from "./permanent-delete-dialog";

function setupStartOperation() {
    const context = initTestAppContext();
    return vi.spyOn(context.client().fileBrowser(), "startOperation").mockImplementation(async (request) => {
        const operation: FileOperation = {
            id: "op-del-1",
            kind: "delete",
            state: "running",
            title: "Delete permanently",
            sources_count: (request.sources ?? []).length,
            first_source: (request.sources ?? [""])[0],
            destination: null,
            items_done: 0,
            items_total: null,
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
}

describe("PermanentDeleteDialog", () => {
    afterEach(() => vi.restoreAllMocks());

    it("requires typing the folder name for a folder and explains why it cannot go to trash", async () => {
        const startOperation = setupStartOperation();
        const onStarted = vi.fn();
        render(
            <PermanentDeleteDialog
                visible={true}
                items={[{path: "/scratch/run/old-sim", name: "old-sim", isDir: true, size: 1024 * 1024}]}
                onClose={() => {}}
                onStarted={onStarted}
            />
        );

        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByText(/can't go to trash because it is on another file system/i)).toBeInTheDocument();
        expect(within(dialog).getByText(/background/i)).toBeInTheDocument();

        const confirm = within(dialog).getByRole("button", {name: "Delete permanently"});
        const input = within(dialog).getByRole("textbox", {name: /Type old-sim to confirm/});
        expect(confirm).toBeDisabled();

        const user = userEvent.setup();
        await user.type(input, "old-sim");
        expect(confirm).toBeEnabled();
        await user.click(confirm);

        await waitFor(() =>
            expect(startOperation).toHaveBeenCalledWith(
                expect.objectContaining({kind: "delete", sources: ["/scratch/run/old-sim"]})
            )
        );
        expect(onStarted).toHaveBeenCalledTimes(1);
    });

    it("does not require typing a name when deleting files only", async () => {
        const startOperation = setupStartOperation();
        const onStarted = vi.fn();
        render(
            <PermanentDeleteDialog
                visible={true}
                items={[
                    {path: "/scratch/run/a.dat", name: "a.dat", isDir: false, size: 512},
                    {path: "/scratch/run/b.dat", name: "b.dat", isDir: false, size: 1024}
                ]}
                onClose={() => {}}
                onStarted={onStarted}
            />
        );

        const dialog = screen.getByRole("dialog");
        expect(within(dialog).queryByRole("textbox")).toBeNull();
        const confirm = within(dialog).getByRole("button", {name: "Delete permanently"});
        expect(confirm).toBeEnabled();

        const user = userEvent.setup();
        await user.click(confirm);

        await waitFor(() =>
            expect(startOperation).toHaveBeenCalledWith(
                expect.objectContaining({kind: "delete", sources: ["/scratch/run/a.dat", "/scratch/run/b.dat"]})
            )
        );
        expect(onStarted).toHaveBeenCalledTimes(1);
    });

    it("keeps request_id on plain retry and allocates a new one when items change", async () => {
        const startOperation = setupStartOperation();
        startOperation
            .mockRejectedValueOnce({message: "Backend busy"})
            .mockRejectedValueOnce({message: "Backend busy"});

        const {rerender} = render(
            <PermanentDeleteDialog
                visible={true}
                items={[{path: "/scratch/run/a.dat", name: "a.dat", isDir: false, size: 512}]}
                onClose={() => {}}
                onStarted={vi.fn()}
            />
        );

        const user = userEvent.setup();
        const dialog = screen.getByRole("dialog");
        await user.click(within(dialog).getByRole("button", {name: "Delete permanently"}));
        await within(dialog).findByText("Backend busy");
        const firstId = startOperation.mock.calls[0][0].request_id;

        // Plain retry reuses the same request_id.
        await user.click(within(dialog).getByRole("button", {name: "Delete permanently"}));
        await waitFor(() => expect(startOperation).toHaveBeenCalledTimes(2));
        expect(startOperation.mock.calls[1][0].request_id).toBe(firstId);

        // Different items must get a new request_id.
        rerender(
            <PermanentDeleteDialog
                visible={true}
                items={[{path: "/scratch/run/b.dat", name: "b.dat", isDir: false, size: 1024}]}
                onClose={() => {}}
                onStarted={vi.fn()}
            />
        );
        await user.click(within(dialog).getByRole("button", {name: "Delete permanently"}));
        await waitFor(() => expect(startOperation).toHaveBeenCalledTimes(3));
        expect(startOperation.mock.calls[2][0].request_id).not.toBe(firstId);
    });
});
