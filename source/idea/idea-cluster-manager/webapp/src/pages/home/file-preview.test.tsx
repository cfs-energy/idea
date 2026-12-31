import {act, fireEvent, render, screen, waitFor} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach, describe, expect, it, vi} from "vitest";
import {initTestAppContext} from "../../test-support";
import FilePreview from "./file-preview";

function setupReadFile(impl?: () => Promise<{content: string}>) {
    const context = initTestAppContext();
    return vi.spyOn(context.client().fileBrowser(), "readFile").mockImplementation(
        impl ?? (async () => ({content: btoa("line 1\nline 2")}))
    );
}

describe("FilePreview", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("auto-reads small files up to 64 KiB", async () => {
        const readFile = setupReadFile(async () => ({content: btoa("small text")}));
        render(
            <FilePreview
                entry={{id: "small.txt", name: "small.txt", size: 2048, isDir: false}}
                path="/home/alex/small.txt"
                onEdit={() => {}}
                onDownload={() => {}}
                onTail={() => {}}
            />
        );

        expect(await screen.findByText("small text")).toBeInTheDocument();
        expect(readFile).toHaveBeenCalledWith({file: "/home/alex/small.txt"});
    });

    it("waits for a Preview click on files between 64 KiB and 1 MiB", async () => {
        const readFile = setupReadFile(async () => ({content: btoa("medium content")}));
        render(
            <FilePreview
                entry={{id: "medium.log", name: "medium.log", size: 256 * 1024, isDir: false}}
                path="/home/alex/medium.log"
                onEdit={() => {}}
                onDownload={() => {}}
                onTail={() => {}}
            />
        );

        expect(screen.getByText(/Read it only when you want a preview/)).toBeInTheDocument();
        expect(readFile).not.toHaveBeenCalled();

        const user = userEvent.setup();
        await user.click(screen.getByRole("button", {name: "Preview"}));
        expect(await screen.findByText("medium content")).toBeInTheDocument();
        expect(readFile).toHaveBeenCalledTimes(1);
    });

    it("shows a slow-storage note after 2 seconds and cancels cleanly", async () => {
        vi.useFakeTimers();
        setupReadFile(() => new Promise(() => {}));
        render(
            <FilePreview
                entry={{id: "slow.txt", name: "slow.txt", size: 1024, isDir: false}}
                path="/home/alex/slow.txt"
                onEdit={() => {}}
                onDownload={() => {}}
                onTail={() => {}}
            />
        );

        // Wait past the 250ms auto-preview debounce, then past the 2000ms slow-read notice.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(300);
        });
        expect(screen.getByText("Reading")).toBeInTheDocument();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(2100);
        });
        expect(screen.getByText(/Still reading\. This file may be on slower storage\./)).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", {name: "Cancel"}));
        expect(screen.getByText(/Preview cancelled\./)).toBeInTheDocument();
        expect(screen.getByRole("button", {name: "Preview"})).toBeInTheDocument();
    });

    it("offers Watch end of file and Download for files over 1 MiB without reading them", async () => {
        const readFile = setupReadFile();
        const onTail = vi.fn();
        const onDownload = vi.fn();
        render(
            <FilePreview
                entry={{id: "big.log", name: "big.log", size: 2 * 1024 * 1024, isDir: false}}
                path="/home/alex/big.log"
                onEdit={() => {}}
                onDownload={onDownload}
                onTail={onTail}
            />
        );

        expect(screen.getByText(/over the 1\.0 MB preview limit/)).toBeInTheDocument();
        expect(readFile).not.toHaveBeenCalled();

        const user = userEvent.setup();
        await user.click(screen.getByRole("button", {name: "Watch end of file"}));
        await waitFor(() => expect(onTail).toHaveBeenCalledTimes(1));
        await user.click(screen.getByRole("button", {name: "Download"}));
        expect(onDownload).toHaveBeenCalledTimes(1);
    });
});
