import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTEPane } from "./NOTE";
import { runFunction } from "@/lib/functions";
import { useFunction } from "@/lib/useFunction";
import { sentimentTagView, type NoteRow } from "./notesfiles/notes-model";

vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/lib/functions", () => ({ runFunction: vi.fn() }));
vi.mock("@/lib/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
vi.mock("@/lib/palette-actions", () => ({ navigateToFunction: vi.fn() }));
vi.mock("@/lib/toast", () => ({
  toast: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const NOTE_ROW: NoteRow = {
  id: "n1",
  title: "Chip export rules",
  body: "Export controls tighten",
  category: "Equities",
  priority: "normal",
  sentiment: "",
  tags: [],
  tickers: [],
  symbols: [],
  body_mentions: [],
  body_chars: 24,
  preview: "Export controls tighten",
  favourite: false,
  archived: false,
  sentiment_tag: { label: "negative", score: -0.4, model: "keyword" },
  created_at: "2026-11-01T10:00:00+00:00",
  updated_at: "2026-11-02T14:03:22+00:00",
};

function mockList(rows: NoteRow[]) {
  vi.mocked(useFunction).mockReturnValue({
    state: "ok",
    data: {
      code: "NOTE",
      data: {
        status: rows.length ? "ok" : "empty",
        rows,
        totals: { total: rows.length, active: rows.length, favourites: 0, archived: 0 },
        categories: [{ name: "Equities", count: rows.length }],
        as_of: "2026-11-02T14:03:22+00:00",
        source: "local notes store",
      },
      metadata: {},
      fetched_at: "",
      sources: [],
      warnings: [],
      elapsed_ms: null,
    } as never,
    refetch: vi.fn(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sentimentTagView", () => {
  it("shows a signed score with its scale and scorer in the tooltip", () => {
    const view = sentimentTagView({ label: "negative", score: -0.4, model: "keyword" });
    expect(view?.text).toBe("▼ −0.40");
    expect(view?.title).toContain("scored by keyword");
    expect(view?.title).toContain("neutral band");
  });

  it("marks the neutral band as neutral", () => {
    expect(sentimentTagView({ label: "neutral", score: 0.05, model: "vader" })?.text).toBe(
      "● +0.05",
    );
  });

  it("returns nothing for a missing score rather than zero", () => {
    expect(sentimentTagView(null)).toBeNull();
    expect(sentimentTagView({ label: "neutral", score: null, model: "x" })).toBeNull();
  });
});

describe("NOTE AI digest", () => {
  it("shows the machine sentiment tag on the note row", () => {
    mockList([NOTE_ROW]);
    render(<NOTEPane code="NOTE" />);
    expect(screen.getByLabelText("Machine sentiment ▼ −0.40")).toBeInTheDocument();
  });

  it("disables the digest when no notes are in view", () => {
    mockList([]);
    render(<NOTEPane code="NOTE" />);
    expect(screen.getByRole("button", { name: "AI digest" })).toBeDisabled();
  });

  it("runs only on press and names the not-configured state", async () => {
    mockList([NOTE_ROW]);
    vi.mocked(runFunction).mockResolvedValue({
      data: {
        status: "not_configured",
        reason: "No LLM key is configured.",
      },
    } as never);
    render(<NOTEPane code="NOTE" />);
    expect(runFunction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "AI digest" }));
    await waitFor(() =>
      expect(screen.getByText(/AI digest needs an LLM key/)).toBeInTheDocument(),
    );
    expect(runFunction).toHaveBeenCalledWith("NOTE", {
      params: { action: "digest", ids: "n1" },
      timeoutMs: 60_000,
    });
  });

  it("shows the model-generated digest with its label and model", async () => {
    mockList([NOTE_ROW]);
    vi.mocked(runFunction).mockResolvedValue({
      data: {
        status: "ok",
        digest: "Export controls are the theme [1].",
        model: "claude-haiku",
        label: "Model-generated digest of the notes listed.",
      },
    } as never);
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByRole("button", { name: "AI digest" }));
    const panel = await screen.findByRole("region", { name: "AI digest" });
    expect(panel).toHaveTextContent("Export controls are the theme");
    expect(panel).toHaveTextContent("Model: claude-haiku");
  });

  it("reports a failed digest instead of an empty panel", async () => {
    mockList([NOTE_ROW]);
    vi.mocked(runFunction).mockRejectedValue(new Error("network down"));
    render(<NOTEPane code="NOTE" />);
    fireEvent.click(screen.getByRole("button", { name: "AI digest" }));
    await waitFor(() =>
      expect(screen.getByText(/AI digest did not run: network down/)).toBeInTheDocument(),
    );
  });
});
