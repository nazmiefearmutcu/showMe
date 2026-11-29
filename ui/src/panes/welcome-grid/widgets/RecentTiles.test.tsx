import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useFunction } from "@/lib/useFunction";
import { navigate } from "@/lib/router";
import { NotesRecentTile, RecentFilesTile, stampLabel } from "./RecentTiles";

vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

function mockFunction(result: Record<string, unknown>) {
  vi.mocked(useFunction).mockReturnValue({ refetch: vi.fn(), ...result } as never);
}

function lastCall() {
  const calls = vi.mocked(useFunction).mock.calls;
  return calls[calls.length - 1]?.[0] as { code: string; params: Record<string, unknown> };
}

function note(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    title: `Note ${id}`,
    body: "",
    category: "General",
    priority: "normal",
    sentiment: "",
    tags: [],
    tickers: [],
    symbols: [],
    body_mentions: [],
    body_chars: 0,
    preview: "",
    favourite: false,
    archived: false,
    created_at: "2026-11-01T00:00:00+00:00",
    updated_at: "2026-11-01T00:00:00+00:00",
    ...over,
  };
}

const NOTES_PAYLOAD = {
  data: {
    status: "ok",
    as_of: "2026-11-28T09:30:00+00:00",
    totals: { total: 4, active: 4, favourites: 1, archived: 0 },
    rows: [
      note("a", { updated_at: "2026-11-27T10:00:00+00:00" }),
      note("b", { updated_at: "2026-11-28T10:00:00+00:00" }),
      note("c", {
        favourite: true,
        title: "Pinned thesis",
        updated_at: "2026-11-01T00:00:00+00:00",
      }),
      note("d", { updated_at: "2026-11-20T10:00:00+00:00" }),
    ],
  },
  sources: ["local_notes_store"],
};

const FILES_ROWS = Array.from({ length: 10 }, (_, i) => ({
  name: `export-${i}.csv`,
  type: "csv",
  source: "UNKNOWN",
  size_bytes: i === 0 ? null : 2048,
  added: null,
  modified: `2026-11-${String(i + 10).padStart(2, "0")}T08:00:00+00:00`,
}));

describe("NotesRecentTile", () => {
  beforeEach(() => {
    mockFunction({ state: "idle", data: undefined, error: undefined });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("asks the NOTE store for active notes sorted by update time", () => {
    mockFunction({ state: "ok", data: NOTES_PAYLOAD });
    render(<NotesRecentTile />);
    expect(lastCall().code).toBe("NOTE");
    expect(lastCall().params).toMatchObject({
      action: "list",
      view: "active",
      sort: "updated",
    });
  });

  it("lists favourites first, then the latest notes, and states the source and as-of", () => {
    mockFunction({ state: "ok", data: NOTES_PAYLOAD });
    render(<NotesRecentTile />);
    const list = screen.getByRole("list", { name: "Recent notes" });
    const titles = within(list)
      .getAllByRole("button")
      .map((b) => b.textContent?.replace(/^Fav\s*/, "").trim());
    expect(titles).toEqual(["Pinned thesis", "Note b", "Note a", "Note d"]);
    expect(screen.getByLabelText("Favourite")).toBeTruthy();
    expect(screen.getByText("Source: Local notes store (this device)")).toBeTruthy();
    expect(screen.getByText("As of 09:30:00 UTC")).toBeTruthy();
    expect(screen.getByText("4 notes in total")).toBeTruthy();
  });

  it("jumps to the Notes pane from a note row and from the footer button", () => {
    mockFunction({ state: "ok", data: NOTES_PAYLOAD });
    render(<NotesRecentTile />);
    fireEvent.click(screen.getByRole("button", { name: /Note b/ }));
    expect(navigate).toHaveBeenLastCalledWith("/fn/NOTE");
    fireEvent.click(screen.getByRole("button", { name: "Open Notes" }));
    expect(navigate).toHaveBeenLastCalledWith("/fn/NOTE");
  });

  it("shows an honest empty state when there are no notes", () => {
    mockFunction({
      state: "ok",
      data: { data: { status: "empty", rows: [], as_of: null, totals: { total: 0 } } },
    });
    render(<NotesRecentTile />);
    expect(screen.getByText("No notes yet")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("names an unreadable notes store instead of showing it as empty", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          status: "unreadable",
          reason: "notes.json unreadable (JSONDecodeError); review C:/app/notes.json",
          rows: [],
        },
      },
    });
    render(<NotesRecentTile />);
    expect(screen.getByText("Notes store unreadable")).toBeTruthy();
    expect(screen.queryByText("No notes yet")).toBeNull();
  });

  it("shows the request error when the store call fails", () => {
    mockFunction({ state: "error", error: new Error("sidecar offline") });
    render(<NotesRecentTile />);
    expect(screen.getByText("Notes unavailable")).toBeTruthy();
    expect(screen.getByText("sidecar offline")).toBeTruthy();
  });
});

describe("RecentFilesTile", () => {
  beforeEach(() => {
    mockFunction({ state: "idle", data: undefined, error: undefined });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("asks the FILES store for its list", () => {
    mockFunction({ state: "ok", data: { data: { rows: [], status: "empty" } } });
    render(<RecentFilesTile />);
    expect(lastCall().code).toBe("FILES");
    expect(lastCall().params).toEqual({ action: "list" });
  });

  it("shows the eight newest files, sizes in bytes units, and a dash for an unknown size", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          status: "ok",
          rows: FILES_ROWS,
          total_files: 10,
          as_of: "2026-11-28T09:30:00+00:00",
        },
      },
    });
    render(<RecentFilesTile />);
    const table = screen.getByRole("table", { name: "Recent files" });
    const names = within(table)
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(names).toHaveLength(8);
    expect(names[0]).toBe("export-9.csv");
    expect(names).not.toContain("export-0.csv");
    expect(screen.getAllByText("2.0 KB")).toHaveLength(8);
    expect(screen.getByText("Newest 8 of 10")).toBeTruthy();
    expect(screen.getByText("Source: Managed file store (app data folder)")).toBeTruthy();
    expect(screen.getByText("As of 09:30:00 UTC")).toBeTruthy();
  });

  it("jumps to the Files pane from a file row", () => {
    mockFunction({
      state: "ok",
      data: { data: { status: "ok", rows: FILES_ROWS, total_files: 10 } },
    });
    render(<RecentFilesTile />);
    fireEvent.click(screen.getByRole("button", { name: "export-9.csv" }));
    expect(navigate).toHaveBeenLastCalledWith("/fn/FILES");
  });

  it("shows an empty state when the store holds no files", () => {
    mockFunction({
      state: "ok",
      data: { data: { status: "empty", rows: [], total_files: 0 } },
    });
    render(<RecentFilesTile />);
    expect(screen.getByText("No files yet")).toBeTruthy();
  });

  it("states a write or read failure of the file store", () => {
    mockFunction({
      state: "ok",
      data: { data: { status: "write_error", reason: "disk full", rows: [] } },
    });
    render(<RecentFilesTile />);
    expect(screen.getByText("File store unavailable")).toBeTruthy();
    expect(screen.getByText("disk full")).toBeTruthy();
  });
});

describe("stampLabel", () => {
  it("formats an ISO stamp in UTC and dashes a missing one", () => {
    expect(stampLabel("2026-11-28T09:30:00+00:00")).toBe("2026-11-28 09:30 UTC");
    expect(stampLabel(null)).toBe("—");
    expect(stampLabel("garbage")).toBe("—");
  });
});

describe("recent tiles keep their rows while refreshing", () => {
  beforeEach(() => {
    mockFunction({ state: "idle", data: undefined, error: undefined });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("keeps the notes on screen during a refresh instead of showing Loading", () => {
    mockFunction({ state: "refreshing", data: NOTES_PAYLOAD });
    render(<NotesRecentTile />);
    expect(screen.queryByText("Loading notes")).toBeNull();
    expect(screen.getByRole("list", { name: "Recent notes" })).toBeTruthy();
  });

  it("keeps the files on screen during a refresh instead of showing Loading", () => {
    mockFunction({
      state: "refreshing",
      data: { data: { status: "ok", rows: FILES_ROWS, total_files: 10 } },
    });
    render(<RecentFilesTile />);
    expect(screen.queryByText("Loading files")).toBeNull();
    expect(screen.getByRole("table", { name: "Recent files" })).toBeTruthy();
  });

  it("says when every note is archived instead of reporting no notes", () => {
    mockFunction({
      state: "ok",
      data: { data: { status: "ok", rows: [], as_of: null, totals: { total: 2, active: 0 } } },
    });
    render(<NotesRecentTile />);
    expect(screen.getByText("All notes are archived")).toBeTruthy();
    expect(screen.queryByText("No notes yet")).toBeNull();
  });
});
