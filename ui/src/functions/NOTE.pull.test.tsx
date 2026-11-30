import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTEPane } from "./NOTE";
import { runFunction } from "@/lib/functions";
import { useFunction } from "@/lib/useFunction";
import type { NoteRow } from "./notesfiles/notes-model";

vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/lib/functions", () => ({ runFunction: vi.fn() }));
vi.mock("@/lib/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
vi.mock("@/lib/palette-actions", () => ({ navigateToFunction: vi.fn() }));
vi.mock("@/lib/toast", () => ({
  toast: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function note(
  id: string,
  symbols: string[],
  sentiment: NoteRow["sentiment"],
  tag: NoteRow["sentiment_tag"],
): NoteRow {
  return {
    id,
    title: `Meeting ${id}`,
    body: "",
    category: "Meetings",
    priority: "normal",
    sentiment,
    tags: [],
    tickers: symbols,
    symbols,
    body_mentions: [],
    body_chars: 0,
    preview: "",
    favourite: false,
    archived: false,
    sentiment_tag: tag,
    created_at: "2026-11-01T10:00:00+00:00",
    updated_at: "2026-11-02T14:03:22+00:00",
  };
}

const rows: NoteRow[] = [
  note("a", ["AAPL"], "bullish", { label: "positive", score: 0.5, model: "keyword" }),
  note("b", ["AAPL"], "", null),
];
const refetch = vi.fn();

function mockList(list: NoteRow[]) {
  vi.mocked(useFunction).mockReturnValue({
    state: "ok",
    data: {
      code: "NOTE",
      data: {
        status: "ok",
        rows: list,
        totals: { total: list.length, active: list.length, favourites: 0, archived: 0 },
        categories: [{ name: "Meetings", count: list.length }],
        as_of: "2026-11-02T14:03:22+00:00",
        source: "local notes store",
      },
      metadata: {},
      fetched_at: "",
      sources: [],
      warnings: [],
      elapsed_ms: null,
    } as never,
    refetch,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockList(rows);
});

describe("NOTE pull from meeting-note sources", () => {
  it("pulls from Granola only when pressed and reports what was imported", async () => {
    vi.mocked(runFunction).mockResolvedValueOnce({
      data: {
        status: "ok",
        imported: 2,
        updated: 1,
        found: 3,
        as_of: "2026-11-30T09:00:00+00:00",
        sources: {},
      },
    } as never);
    render(<NOTEPane code="NOTE" />);
    expect(runFunction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Pull from Granola" }));
    const result = await screen.findByRole("region", { name: "Pull result" });
    expect(runFunction).toHaveBeenCalledWith("NOTE", {
      params: { action: "pull", source: "granola" },
    });
    expect(within(result).getByRole("status")).toHaveTextContent(
      "Imported 2 and updated 1 of 3 meeting notes read.",
    );
    expect(refetch).toHaveBeenCalled();
  });

  it("says plainly when the Granola database is not found, and does not claim an import", async () => {
    vi.mocked(runFunction).mockResolvedValueOnce({
      data: {
        status: "not_configured",
        reason:
          "No Granola database was found. Set GRANOLA_DB_PATH to your Granola notes.sqlite.",
        imported: 0,
        updated: 0,
        found: 0,
        sources: {},
      },
    } as never);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByRole("button", { name: "Pull from Granola" }));
    const result = await screen.findByRole("region", { name: "Pull result" });
    expect(within(result).getByRole("status")).toHaveTextContent("Nothing was read.");
    expect(within(result).getByRole("status")).toHaveTextContent("GRANOLA_DB_PATH");
    expect(refetch).not.toHaveBeenCalled();
  });

  it("shows a request failure as a pull that did not finish", async () => {
    vi.mocked(runFunction).mockRejectedValueOnce(new Error("sidecar went away"));
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByRole("button", { name: "Pull from Granola" }));
    const result = await screen.findByRole("region", { name: "Pull result" });
    await waitFor(() =>
      expect(within(result).getByRole("status")).toHaveTextContent(
        "The pull did not finish.",
      ),
    );
    expect(within(result).getByRole("status")).toHaveTextContent("sidecar went away");
  });
});

describe("NOTE sentiment by ticker", () => {
  it("opens a roll-up of user and machine sentiment counts per ticker, with gaps shown as unscored", () => {
    render(<NOTEPane code="NOTE" />);
    expect(screen.queryByRole("region", { name: "Sentiment by ticker" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "By ticker" }));
    const panel = screen.getByRole("region", { name: "Sentiment by ticker" });
    expect(within(panel).getByRole("button", { name: "AAPL" })).toBeInTheDocument();
    expect(within(panel).getByRole("cell", { name: "2" })).toBeInTheDocument();
    // The user column (bull / neutral / bear / unset) and the machine column happen to read the same here.
    expect(within(panel).getAllByRole("cell", { name: "1 / 0 / 0 / 1" })).toHaveLength(2);
    expect(within(panel).getByRole("cell", { name: "+0.50" })).toBeInTheDocument();
  });

  it("explains the empty roll-up when no note names a ticker", () => {
    mockList([note("c", [], "", null)]);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByRole("button", { name: "By ticker" }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "No note in this view names a ticker.",
    );
  });
});

describe("NOTE pull with a failing source", () => {
  it("names the failing source even when another source imported notes", async () => {
    vi.mocked(runFunction).mockResolvedValueOnce({
      data: {
        status: "ok",
        imported: 1,
        updated: 0,
        found: 1,
        as_of: "2026-11-30T09:00:00+00:00",
        reason: "Notion did not answer (ConnectionError), so Notion pages were not imported.",
        sources: {},
      },
    } as never);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByRole("button", { name: "Pull from Granola" }));
    const result = await screen.findByRole("region", { name: "Pull result" });
    expect(within(result).getByRole("status")).toHaveTextContent(
      "Imported 1 and updated 0 of 1 meeting notes read.",
    );
    expect(within(result).getByText(/Notion did not answer/)).toBeInTheDocument();
  });
});
