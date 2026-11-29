import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FILESPane } from "./FILES";
import { runFunction } from "@/lib/functions";
import { useFunction } from "@/lib/useFunction";
import { toast } from "@/lib/toast";
import { invoke, isInTauri } from "@/lib/tauri";

vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/lib/functions", () => ({ runFunction: vi.fn() }));
vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: vi.fn(() => false),
}));
vi.mock("@/lib/toast", () => ({
  toast: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const ROWS = [
  {
    name: "aapl-thesis.md",
    type: "md",
    source: "NOTE",
    source_recorded: true,
    size_bytes: 2048,
    added: "2026-11-02T10:00:00+00:00",
    modified: "2026-11-02T10:00:00+00:00",
  },
  {
    name: "legacy.csv",
    type: "csv",
    source: "UNKNOWN",
    source_recorded: false,
    size_bytes: 120,
    added: "2026-11-01T09:00:00+00:00",
    modified: "2026-11-01T09:00:00+00:00",
  },
];

function listPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    rows: ROWS,
    total_files: ROWS.length,
    as_of: "2026-11-02T10:05:00+00:00",
    storage: {
      used_bytes: 2168,
      budget_bytes: null,
      used_pct: null,
      over_budget: false,
      budget_is_guideline: true,
    },
    trash: { count: 0, items: [] },
    source_counts: { NOTE: 1, UNKNOWN: 1 },
    unrecorded_files: 1,
    types: ["csv", "md"],
    ...overrides,
  };
}

function previewPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    row: ROWS[0],
    binary: false,
    empty: false,
    truncated: false,
    text: "# AAPL thesis\n\nWatch margins",
    total_bytes: 40,
    notice: null,
    ...overrides,
  };
}

function wire({
  list = listPayload(),
  preview = null as unknown,
}: { list?: unknown; preview?: unknown } = {}) {
  const refetch = vi.fn();
  vi.mocked(useFunction).mockImplementation(((args: { params?: { action?: string } }) => {
    const data = args.params?.action === "preview" ? preview : list;
    return {
      state: data ? "ok" : "idle",
      data: data
        ? ({
            code: "FILES",
            data,
            metadata: {},
            fetched_at: "",
            sources: [],
            warnings: [],
            elapsed_ms: null,
          } as never)
        : undefined,
      refetch,
    };
  }) as never);
  return refetch;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isInTauri).mockReturnValue(false);
});

describe("FILES pane", () => {
  it("lists files with their recorded source and marks unrecorded ones UNKNOWN", () => {
    wire();
    render(<FILESPane code="FILES" />);
    const table = screen.getByRole("table", { name: "Managed files" });
    expect(within(table).getByText("aapl-thesis.md")).toBeInTheDocument();
    expect(within(table).getByText("NOTE")).toBeInTheDocument();
    expect(within(table).getByText("UNKNOWN")).toBeInTheDocument();
  });

  it("states the source, as-of time and unrecorded count in the footer", () => {
    wire();
    render(<FILESPane code="FILES" />);
    expect(screen.getByText(/Source: managed file store/)).toBeInTheDocument();
    expect(screen.getByText(/1 without a recorded source/)).toBeInTheDocument();
  });

  it("says no budget is set rather than showing zero", () => {
    wire();
    render(<FILESPane code="FILES" />);
    expect(screen.getByText(/No budget set/)).toBeInTheDocument();
  });

  it("shows a preview with a binary notice and no text", () => {
    wire({
      preview: previewPayload({
        binary: true,
        text: null,
        notice: "Binary file: content is not shown.",
      }),
    });
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByText("aapl-thesis.md"));
    return waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Binary file"),
    ).then(() => {
      expect(screen.queryByLabelText("File text")).toBeNull();
    });
  });

  it("moves checked files to the trash only after confirmation", async () => {
    wire();
    vi.mocked(runFunction).mockResolvedValue({
      data: { status: "deleted", deleted: ["legacy.csv"] },
    } as never);
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByLabelText("Select legacy.csv"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash (Del)" }));
    expect(screen.getByText("Move 1 file to the trash?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() =>
      expect(runFunction).toHaveBeenCalledWith(
        "FILES",
        expect.objectContaining({ params: { action: "delete", names: ["legacy.csv"] } }),
      ),
    );
  });

  it("opens rename on F2 for a single selected file and submits the new name", async () => {
    wire();
    vi.mocked(runFunction).mockResolvedValue({
      data: { status: "renamed", new_name: "thesis.md" },
    } as never);
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByLabelText("Select aapl-thesis.md"));
    fireEvent.keyDown(screen.getByRole("table", { name: "Managed files" }), { key: "F2" });
    const input = await screen.findByLabelText("New file name");
    fireEvent.change(input, { target: { value: "thesis.md" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(runFunction).toHaveBeenCalledWith(
        "FILES",
        expect.objectContaining({
          params: { action: "rename", name: "aapl-thesis.md", new_name: "thesis.md" },
        }),
      ),
    );
  });

  it("refuses an invalid new name before any request", async () => {
    wire();
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByLabelText("Select aapl-thesis.md"));
    fireEvent.click(screen.getByRole("button", { name: "Rename (F2)" }));
    const input = await screen.findByLabelText("New file name");
    fireEvent.change(input, { target: { value: "bad/name.md" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/not allowed/));
    expect(runFunction).not.toHaveBeenCalled();
  });

  it("disables the desktop-only folder action outside Tauri and says why", () => {
    wire();
    render(<FILESPane code="FILES" />);
    const btn = screen.getByRole("button", { name: "Open data folder" });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("title", "Available in the desktop app");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows restore buttons for trashed files", async () => {
    wire({
      list: listPayload({
        trash: {
          count: 1,
          items: [
            {
              trash_name: "t1__x__legacy.csv",
              name: "legacy.csv",
              source: "UNKNOWN",
              trashed_at: "2026-11-02T10:06:00+00:00",
            },
          ],
        },
      }),
    });
    vi.mocked(runFunction).mockResolvedValue({
      data: { status: "restored", restored_as: "legacy.csv" },
    } as never);
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByRole("tab", { name: /Trash/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(runFunction).toHaveBeenCalledWith(
        "FILES",
        expect.objectContaining({
          params: { action: "restore", trash_name: "t1__x__legacy.csv" },
        }),
      ),
    );
  });
});

describe("FILES pane review fixes", () => {
  it("does not report a delete as successful when the backend moved nothing", async () => {
    wire();
    vi.mocked(runFunction).mockResolvedValue({
      data: {
        status: "nothing_deleted",
        deleted: [],
        failed: [{ name: "legacy.csv", reason: "not found in the managed store" }],
      },
    } as never);
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByLabelText("Select legacy.csv"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash (Del)" }));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/No file was moved/)),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("warns about the names that could not be moved when only some were", async () => {
    wire();
    vi.mocked(runFunction).mockResolvedValue({
      data: {
        status: "deleted",
        deleted: ["aapl-thesis.md"],
        failed: [{ name: "legacy.csv", reason: "not found in the managed store" }],
      },
    } as never);
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByLabelText("Select aapl-thesis.md"));
    fireEvent.click(screen.getByLabelText("Select legacy.csv"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash (Del)" }));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() =>
      expect(toast.warn).toHaveBeenCalledWith(expect.stringMatching(/could not be moved/)),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows the reason instead of loading forever when the previewed file is gone", async () => {
    wire({
      preview: {
        status: "input_error",
        reason: "aapl-thesis.md is not in the managed store (it may have been moved).",
        rows: [],
        binary: false,
        empty: false,
        truncated: false,
        text: null,
        total_bytes: 0,
        notice: null,
      },
    });
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByText("aapl-thesis.md"));
    expect(await screen.findByText("Preview unavailable")).toBeInTheDocument();
    expect(screen.getByText(/may have been moved/)).toBeInTheDocument();
    expect(screen.queryByText("Loading preview…")).toBeNull();
  });

  it("does not offer Save a copy for a capped preview, which would drop the rest of the file", async () => {
    wire({
      preview: previewPayload({
        truncated: true,
        notice: "Showing the first 65,536 characters of a file that is 200,000 bytes.",
      }),
    });
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByText("aapl-thesis.md"));
    const copy = await screen.findByRole("button", { name: "Save a copy" });
    expect(copy).toBeDisabled();
  });

  it("opens the preview of the selected row when Enter is pressed", async () => {
    wire({ preview: previewPayload() });
    render(<FILESPane code="FILES" />);
    fireEvent.click(screen.getByLabelText("Select aapl-thesis.md"));
    fireEvent.keyDown(screen.getByRole("table", { name: "Managed files" }), {
      key: "Enter",
    });
    const aside = screen.getByLabelText("File preview");
    expect(await within(aside).findByText(/source NOTE/)).toBeInTheDocument();
  });
});
