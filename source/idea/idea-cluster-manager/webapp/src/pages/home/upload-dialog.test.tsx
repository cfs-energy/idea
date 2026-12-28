import {fireEvent, render, screen} from "@testing-library/react";
import {afterEach, expect, it, vi} from "vitest";
import {initTestAppContext} from "../../test-support";
import {fileActivityStore} from "../../service/file-activity-store";
import UploadDialog from "./upload-dialog";

afterEach(() => {
    fileActivityStore.reset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it("says why and offers Retry when the sign-in cannot be renewed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(initTestAppContext().auth(), "getAccessToken").mockRejectedValue(new Error("expired"));
    render(<UploadDialog visible={true} cwd="/home/testuser" endpoint={(cwd) => cwd} onClose={() => {}} onUploaded={() => {}}/>);
    const input = document.querySelector("input[type=file]");
    if (input == null) {
        throw new Error("missing file input");
    }
    fireEvent.change(input, {target: {files: [new File(["x"], "run.log")]}});
    fireEvent.click(screen.getByRole("button", {name: "Upload"}));
    expect(await screen.findByText(/sign-in could not be renewed/)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Retry"})).toBeEnabled();
    expect(screen.getAllByRole("button", {name: "Close"}).length).toBeGreaterThan(0);
    screen.getAllByRole("button", {name: "Close"}).forEach((btn) => expect(btn).toBeEnabled());
});

it("uploads files one per request and lets the user retry only a failed file", async () => {
    const context = initTestAppContext();
    vi.spyOn(context.auth(), "getAccessToken").mockResolvedValue("tok");
    const sentNames: string[] = [];
    let failSecond = true;

    class MockXhr {
        status = 200;
        responseText = JSON.stringify({success: true, payload: {}});
        upload: {onprogress?: (event: {loaded: number; total: number}) => void} = {};
        onload?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        open() {}
        setRequestHeader() {}
        send(body: FormData) {
            const first = body.getAll("files[]")[0] as File;
            sentNames.push(first.name);
            if (first.name === "bad.txt" && failSecond) {
                this.status = 403;
                this.responseText = JSON.stringify({error_code: "UNAUTHORIZED_ACCESS", message: "Unauthorized Access"});
            }
            queueMicrotask(() => this.onload?.());
        }
        abort() { this.onabort?.(); }
    }
    vi.stubGlobal("XMLHttpRequest", MockXhr);

    const onUploaded = vi.fn();
    render(<UploadDialog visible={true} cwd="/home/testuser" endpoint={(cwd) => cwd} onClose={() => {}} onUploaded={onUploaded}/>);
    const input = document.querySelector("input[type=file]");
    if (input == null) {
        throw new Error("missing file input");
    }
    fireEvent.change(input, {target: {files: [new File(["a"], "good.txt"), new File(["b"], "bad.txt")]}});
    fireEvent.click(screen.getByRole("button", {name: "Upload 2 files"}));

    expect(await screen.findByText(/1 file failed/)).toBeInTheDocument();
    expect(screen.getByText("bad.txt")).toBeInTheDocument();
    expect(sentNames).toEqual(["good.txt", "bad.txt"]);

    failSecond = false;
    fireEvent.click(screen.getByRole("button", {name: "Retry"}));
    expect(await screen.findByText("Uploaded 2 files.")).toBeInTheDocument();
    expect(sentNames).toEqual(["good.txt", "bad.txt", "bad.txt"]);
});

it("summarizes large file selections instead of rendering 10,000 rows and warns to keep the tab open", () => {
    initTestAppContext();
    render(<UploadDialog visible={true} cwd="/home/testuser" endpoint={(cwd) => cwd} onClose={() => {}} onUploaded={() => {}}/>);
    expect(screen.getByText(/while this tab stays open/i)).toBeInTheDocument();

    const input = document.querySelector("input[type=file]");
    if (input == null) {
        throw new Error("missing file input");
    }
    const many = Array.from({length: 10000}, (_, index) => new File(["x"], `file-${index}.dat`));
    fireEvent.change(input, {target: {files: many}});

    expect(screen.getByText(/10,000 files selected/)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Upload 10,000 files"})).toBeInTheDocument();
    expect(screen.getByText(/and 9,995 more/)).toBeInTheDocument();
    expect(document.querySelectorAll("li").length).toBeLessThanOrEqual(10);
});
