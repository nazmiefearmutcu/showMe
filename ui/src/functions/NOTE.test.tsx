import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTEPane } from "./NOTE";
import { runFunction } from "@/lib/functions";
import { useFunction } from "@/lib/useFunction";
import { confirmAction } from "@/lib/confirm";
import { navigateToFunction } from "@/lib/palette-actions";
import { toast } from "@/lib/toast";
import type { NoteRow } from "./notesfiles/notes-model";

vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/lib/functions", () => ({ runFunction: vi.fn() }));
vi.mock("@/lib/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
vi.mock("@/lib/palette-actions", () => ({ navigateToFunction: vi.fn() }));
vi.mock("@/lib/toast", () => ({
  toast: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const AAPL: NoteRow = {
  id: "n1",
  title: "AAPL thesis",
  body: "Watch $AAPL on margins",
  category: "Equities",
  priority: "high",
  sentiment: "bullish",
  tags: ["earnings"],
  tickers: [],
  symbols: ["AAPL"],
  body_mentions: ["AAPL"],
  body_chars: 22,
  preview: "Watch $AAPL on margins",
  favourite: false,
  archived: false,
  created_at: "2026-11-01T10:00:00+00:00",
  updated_at: "2026-11-02T14:03:22+00:00",
};

function listPayload(
  rows: NoteRow[],
  totals?: Partial<{ total: number; active: number; favourites: number; archived: number }>,
) {
  return {
    status: rows.length ? "ok" : "empty",
    rows,
    totals: {
      total: rows.length,
      active: rows.length,
      favourites: 0,
      archived: 0,
      ...totals,
    },
    categories: [{ name: "Equities", count: 1 }],
    as_of: "2026-11-02T14:03:22+00:00",
    source: "local notes store (notes.json in the app data folder)",
  };
}

function mockList(payload: unknown, refetch = vi.fn()) {
  vi.mocked(useFunction).mockReturnValue({
    state: "ok",
    data: {
      code: "NOTE",
      data: payload,
      metadata: {},
      fetched_at: "",
      sources: [],
      warnings: [],
      elapsed_ms: null,
    } as never,
    refetch,
  });
  return refetch;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("NOTE pane", () => {
  it("shows the empty state with a create action when no notes exist", () => {
    mockList(listPayload([]));
    render(<NOTEPane code="NOTE" />);
    expect(screen.getByText("No notes yet")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New note" }).length).toBeGreaterThan(0);
  });

  it("lists notes and loads the selected note into the editor", async () => {
    mockList(listPayload([AAPL]));
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    await waitFor(() =>
      expect(screen.getByLabelText("Note title")).toHaveValue("AAPL thesis"),
    );
    expect(screen.getByLabelText("Note tags")).toHaveValue("earnings");
    expect(screen.getByLabelText("Note body")).toHaveValue("Watch $AAPL on margins");
  });

  it("saves through the NOTE handler with the save action and updates the saved stamp", async () => {
    mockList(listPayload([AAPL]));
    const saved = { ...AAPL, title: "AAPL thesis v2" };
    vi.mocked(runFunction).mockResolvedValue({
      data: { status: "saved", created: false, note: saved },
    } as never);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    const title = await screen.findByLabelText("Note title");
    fireEvent.change(title, { target: { value: "AAPL thesis v2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(runFunction).toHaveBeenCalledWith(
        "NOTE",
        expect.objectContaining({
          params: expect.objectContaining({
            action: "save",
            id: "n1",
            title: "AAPL thesis v2",
          }),
        }),
      ),
    );
    await waitFor(() => expect(screen.getByText(/Saved 14:03:22 UTC/)).toBeInTheDocument());
  });

  it("reports a rejected save as an error toast and keeps the draft", async () => {
    mockList(listPayload([AAPL]));
    vi.mocked(runFunction).mockResolvedValue({
      data: { status: "input_error", reason: "a note needs a title" },
    } as never);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    fireEvent.change(await screen.findByLabelText("Note title"), {
      target: { value: "x" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("a note needs a title"));
    expect(screen.getByLabelText("Note title")).toHaveValue("x");
  });

  it("asks before discarding unsaved edits on cancel and keeps them when refused", async () => {
    mockList(listPayload([AAPL]));
    vi.mocked(confirmAction).mockResolvedValueOnce(false);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    const title = await screen.findByLabelText("Note title");
    fireEvent.change(title, { target: { value: "changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(confirmAction).toHaveBeenCalled());
    expect(screen.getByLabelText("Note title")).toHaveValue("changed");
  });

  it("opens the Description page when a linked ticker chip is clicked", async () => {
    mockList(listPayload([AAPL]));
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    const linked = await screen.findByLabelText("Linked tickers");
    fireEvent.click(
      within(linked).getByRole("button", { name: "Open AAPL in Description" }),
    );
    expect(navigateToFunction).toHaveBeenCalledWith("DES", "AAPL");
  });

  it("confirms before delete and calls the delete action", async () => {
    mockList(listPayload([AAPL]));
    vi.mocked(runFunction).mockResolvedValue({ data: { status: "deleted" } } as never);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    await screen.findByLabelText("Note title");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByText("Delete this note?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
    await waitFor(() =>
      expect(runFunction).toHaveBeenCalledWith(
        "NOTE",
        expect.objectContaining({ params: { action: "delete", id: "n1" } }),
      ),
    );
  });

  it("exports the selected note as Markdown and reports the file", async () => {
    mockList(listPayload([AAPL]));
    vi.mocked(runFunction).mockResolvedValue({
      data: { status: "exported", file: { name: "aapl-thesis-n1.md" } },
    } as never);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    await screen.findByLabelText("Note title");
    fireEvent.click(screen.getByRole("button", { name: "Export .md" }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Exported aapl-thesis-n1.md to the File Manager",
      ),
    );
  });

  it("shows the source and as-of line in the footer", () => {
    mockList(listPayload([AAPL]));
    render(<NOTEPane code="NOTE" />);
    expect(screen.getByText(/Source: local notes store/)).toBeInTheDocument();
    expect(screen.getByText(/as of 14:03:22 UTC/)).toBeInTheDocument();
  });
});

const MSFT: NoteRow = {
  ...AAPL,
  id: "n2",
  title: "MSFT notes",
  body: "Cloud growth",
  category: "Equities",
  tags: [],
  symbols: [],
  body_mentions: [],
  preview: "Cloud growth",
  updated_at: "2026-11-03T09:00:00+00:00",
};

describe("NOTE pane review fixes", () => {
  it("says the notes file cannot be read instead of showing an empty notebook", () => {
    mockList({ ...listPayload([]), status: "unreadable" });
    render(<NOTEPane code="NOTE" />);
    expect(screen.getByText("Notes file cannot be read")).toBeInTheDocument();
    expect(screen.queryByText("No notes yet")).toBeNull();
  });

  it("never writes a late save result into the note now on screen", async () => {
    mockList(listPayload([AAPL, MSFT]));
    let resolveSave: (value: unknown) => void = () => undefined;
    vi.mocked(runFunction).mockImplementation(
      () => new Promise((resolve) => (resolveSave = resolve)) as never,
    );
    vi.mocked(confirmAction).mockResolvedValue(true);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    fireEvent.change(await screen.findByLabelText("Note title"), {
      target: { value: "AAPL edited" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(runFunction).toHaveBeenCalled());
    fireEvent.click(screen.getByText("MSFT notes"));
    await waitFor(() =>
      expect(screen.getByLabelText("Note title")).toHaveValue("MSFT notes"),
    );
    resolveSave({
      data: { status: "saved", created: false, note: { ...AAPL, title: "AAPL edited" } },
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Note title")).toHaveValue("MSFT notes"),
    );
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(screen.getByLabelText("Note body")).toHaveValue("Cloud growth");
  });

  it("keeps Unarchive available for a note archived from the Active view", async () => {
    mockList(listPayload([AAPL]));
    vi.mocked(runFunction).mockResolvedValue({
      data: { status: "flagged", note: { ...AAPL, archived: true } },
    } as never);
    const { rerender } = render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    await screen.findByLabelText("Note title");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Note archived"));
    mockList(listPayload([]));
    rerender(<NOTEPane code="NOTE" />);
    expect(await screen.findByRole("button", { name: "Unarchive" })).toBeEnabled();
  });

  it("disables Export while the open note has unsaved edits", async () => {
    mockList(listPayload([AAPL]));
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByText("AAPL thesis"));
    fireEvent.change(await screen.findByLabelText("Note title"), {
      target: { value: "changed" },
    });
    expect(screen.getByRole("button", { name: "Export .md" })).toBeDisabled();
  });
});
