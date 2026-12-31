import {render, screen, waitFor, within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach, describe, expect, it, vi} from "vitest";
import {StorageUsageResult, TrashEntry} from "../../client/file-browser-client";
import FreeSpaceView, {formatRelativeDay} from "./free-space-view";

const GIB = 1024 * 1024 * 1024;
const NOW = Math.floor(Date.now() / 1000);

function sampleUsage(overrides: Partial<StorageUsageResult> = {}): StorageUsageResult {
    return {
        state: "ready",
        home: "/home/alex",
        measured_at: NOW - 300,
        quotas: [
            {
                target: "/home/alex",
                volume: "vol_home_internal",
                qtree: "qt_alex",
                used_bytes: 940 * GIB,
                files: 80000,
                limit_bytes: 1000 * GIB,
                measured_at: NOW - 300
            },
            {
                target: "/projects/alpha",
                volume: "vol_data_lustre",
                qtree: "qt_alpha",
                used_bytes: 400 * GIB,
                files: 50000,
                limit_bytes: 2000 * GIB,
                measured_at: NOW - 300
            }
        ],
        folders: [
            {
                path: "/home/alex/sim-2025",
                name: "sim-2025",
                bytes: 210 * GIB,
                files: 42000,
                newest_mtime: NOW - 130 * 86400,
                oldest_mtime: NOW - 200 * 86400,
                unchanged_90_days_bytes: 210 * GIB,
                partial: false
            },
            {
                path: "/home/alex/scratch-cache",
                name: "scratch-cache",
                bytes: 120 * GIB,
                files: 18500,
                newest_mtime: NOW - 4 * 86400,
                oldest_mtime: NOW - 40 * 86400,
                unchanged_90_days_bytes: 0,
                partial: false
            },
            {
                path: "/home/alex/active-run",
                name: "active-run",
                bytes: 40 * GIB,
                files: 4000,
                newest_mtime: NOW - 1200,
                oldest_mtime: NOW - 86400,
                unchanged_90_days_bytes: 0,
                partial: false
            },
            {
                path: "/home/alex/archive/nested-dump",
                name: "nested-dump",
                bytes: 25 * GIB,
                files: 1200,
                newest_mtime: NOW - 86400,
                oldest_mtime: NOW - 95 * 86400,
                unchanged_90_days_bytes: 10 * GIB,
                partial: false
            }
        ],
        ...overrides
    };
}

const TRASH: TrashEntry[] = [
    {
        id: "tr-1",
        name: "old-mesh",
        original_path: "/home/alex/old-mesh",
        is_dir: true,
        trashed_at: NOW - 86400,
        empties_at: NOW + 6 * 86400,
        bytes: 45 * GIB,
        files: 300
    }
];

describe("FreeSpaceView", () => {
    afterEach(() => vi.restoreAllMocks());

    it("shows one home quota without internal names, one Empty now button, one biggest-first table with 90-day filter, and one Move to trash action", async () => {
        const onTrashPaths = vi.fn().mockImplementation(async (paths: string[]) => paths);
        const onEmptyTrash = vi.fn();
        const onOpenFolder = vi.fn();

        render(
            <FreeSpaceView
                usage={sampleUsage()}
                usageLoading={false}
                usageError={null}
                tiles={[
                    {name: "home", title: "Home", path: "/home/alex"},
                    {name: "alpha", title: "Project Alpha", path: "/projects/alpha"}
                ]}
                trashEntries={TRASH}
                trashLoading={false}
                onRefresh={() => {}}
                onOpenFolder={onOpenFolder}
                onTrashPaths={onTrashPaths}
                onEmptyTrash={onEmptyTrash}
            />
        );

        // One home quota with human title, no internal volume/qtree names.
        expect(screen.getByText(/940 GiB of 1000 GiB|940\.0 GiB of 1,000\.0 GiB|940 GiB/)).toBeInTheDocument();
        expect(screen.queryByText(/vol_home_internal/i)).toBeNull();
        expect(screen.queryByText(/vol_data_lustre/i)).toBeNull();
        expect(screen.queryByText(/qt_alex/i)).toBeNull();
        expect(screen.queryByText("Project Alpha")).toBeNull();

        // Only one Empty now button on the page.
        const emptyButtons = screen.getAllByRole("button", {name: "Empty now"});
        expect(emptyButtons).toHaveLength(1);
        const user = userEvent.setup();
        await user.click(emptyButtons[0]);
        expect(onEmptyTrash).toHaveBeenCalledTimes(1);

        // Only one table (biggest first) and no per-row Move to trash buttons.
        const tables = screen.getAllByRole("table");
        expect(tables).toHaveLength(1);
        const table = screen.getByRole("table", {name: "Folders by size"});
        expect(within(table).queryByRole("button", {name: "Move to trash"})).toBeNull();

        // Direct children of home omit duplicate path lines; nested folders show their relative parent path.
        expect(within(table).queryByText("/home/alex/sim-2025")).toBeNull();
        expect(within(table).getByText("archive")).toBeInTheDocument();

        // Relative dates never say "0 days ago" and keep full date in tooltip.
        expect(within(table).queryByText(/^0 days ago/i)).toBeNull();
        const todayCell = within(table).getByText("Today");
        expect(todayCell.getAttribute("title")).toBeTruthy();
        expect(within(table).getByText("4 days ago")).toBeInTheDocument();

        // Multi-select shows running total + single Move to trash button.
        await user.click(within(table).getByRole("checkbox", {name: /sim-2025/}));
        await user.click(within(table).getByRole("checkbox", {name: /scratch-cache/}));
        expect(screen.getByText(/2 selected · 330 GiB/)).toBeInTheDocument();

        await user.click(screen.getByRole("button", {name: "Move to trash"}));
        await waitFor(() =>
            expect(onTrashPaths).toHaveBeenCalledWith(["/home/alex/sim-2025", "/home/alex/scratch-cache"])
        );

        // Clicking a folder name opens it in My files.
        await user.click(within(table).getByRole("link", {name: "sim-2025"}));
        expect(onOpenFolder).toHaveBeenCalledWith("/home/alex/sim-2025");

        // Unchanged for 90 days filter narrows the single list.
        await user.click(screen.getByRole("checkbox", {name: "Unchanged for 90 days"}));
        expect(within(table).getByText("sim-2025")).toBeInTheDocument();
        expect(within(table).getByText("nested-dump")).toBeInTheDocument();
        expect(within(table).queryByText("scratch-cache")).toBeNull();
        expect(within(table).queryByText("active-run")).toBeNull();
    });

    it("keeps folders selected when Move to trash fails or rejects a large batch", async () => {
        const onTrashPaths = vi.fn().mockResolvedValue([]);

        render(
            <FreeSpaceView
                usage={sampleUsage()}
                usageLoading={false}
                usageError={null}
                tiles={[{name: "home", title: "Home", path: "/home/alex"}]}
                trashEntries={[]}
                trashLoading={false}
                onRefresh={() => {}}
                onOpenFolder={() => {}}
                onTrashPaths={onTrashPaths}
                onEmptyTrash={() => {}}
            />
        );

        const user = userEvent.setup();
        const table = screen.getByRole("table", {name: "Folders by size"});
        await user.click(within(table).getByRole("checkbox", {name: /sim-2025/}));
        await user.click(screen.getByRole("button", {name: "Move to trash"}));

        await waitFor(() => expect(onTrashPaths).toHaveBeenCalledWith(["/home/alex/sim-2025"]));
        expect(screen.getByText(/1 selected · 210 GiB/)).toBeInTheDocument();
    });

    it("omits the table when sizes are unavailable and shows the empty state when ready with no folders", () => {
        const {rerender} = render(
            <FreeSpaceView
                usage={{state: "unavailable", home: "/home/alex", folders: []}}
                usageLoading={false}
                usageError={null}
                tiles={[{name: "home", title: "Home", path: "/home/alex"}]}
                trashEntries={[]}
                trashLoading={false}
                onRefresh={() => {}}
                onOpenFolder={() => {}}
                onTrashPaths={vi.fn().mockResolvedValue([])}
                onEmptyTrash={() => {}}
            />
        );

        expect(screen.getByText(/Folder sizes are not available right now/i)).toBeInTheDocument();
        expect(screen.queryByRole("table")).toBeNull();

        rerender(
            <FreeSpaceView
                usage={{state: "ready", home: "/home/alex", measured_at: NOW, folders: []}}
                usageLoading={false}
                usageError={null}
                tiles={[{name: "home", title: "Home", path: "/home/alex"}]}
                trashEntries={[]}
                trashLoading={false}
                onRefresh={() => {}}
                onOpenFolder={() => {}}
                onTrashPaths={vi.fn().mockResolvedValue([])}
                onEmptyTrash={() => {}}
            />
        );

        expect(screen.getByText("No folders to clean up here.")).toBeInTheDocument();
    });

    it("formats Today, Yesterday, and N days ago using calendar days with full-date tooltips", () => {
        const noonToday = new Date(2026, 11, 28, 12, 0, 0).getTime();
        const sameMorning = Math.floor(new Date(2026, 11, 28, 8, 30, 0).getTime() / 1000);
        const yesterdayEvening = Math.floor(new Date(2026, 11, 27, 23, 0, 0).getTime() / 1000);
        const fourDaysAgo = Math.floor(new Date(2026, 11, 24, 15, 0, 0).getTime() / 1000);

        expect(formatRelativeDay(sameMorning, noonToday).text).toBe("Today");
        expect(formatRelativeDay(sameMorning, noonToday).title).toBeTruthy();
        expect(formatRelativeDay(yesterdayEvening, noonToday).text).toBe("Yesterday");
        expect(formatRelativeDay(fourDaysAgo, noonToday).text).toBe("4 days ago");
        expect(formatRelativeDay(null, noonToday).text).toBe("No files");
    });
});
