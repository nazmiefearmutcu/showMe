import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalysisPanel, TranslatePanel } from "./StoryAiPanels";
import type { NewsRow } from "./news-types";

const analyzeStory = vi.fn();
const translateStory = vi.fn();

vi.mock("./ai-actions", () => ({
  analyzeStory: (...args: unknown[]) => analyzeStory(...args),
  translateStory: (...args: unknown[]) => translateStory(...args),
}));

function row(id: string, overrides: Partial<NewsRow> = {}): NewsRow {
  return {
    id,
    title: `Headline ${id}`,
    url: `https://news.example/${id}`,
    publisher: "Wire",
    publisher_tier: 2,
    published_at: "2026-11-29T10:00:00Z",
    summary: null,
    language: "de",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 60,
    quality_label: "premium",
    quality_score: 80,
    quality_reasons: [],
    story_id: id,
    story_size: 1,
    is_paywalled: false,
    ...overrides,
  } as NewsRow;
}

beforeEach(() => {
  analyzeStory.mockReset();
  translateStory.mockReset();
});

afterEach(() => cleanup());

describe("story-scoped AI panels", () => {
  it("drops an analysis when the drawer moves to another story", async () => {
    analyzeStory.mockResolvedValueOnce({
      status: "ok",
      cached: false,
      model: "claude-haiku",
      analysis: {
        summary: "Story A summary",
        key_points: [],
        risk_signals: [],
        topics: [],
        sentiment: { label: "neutral", confidence: null },
        urgency: null,
        outlook: null,
        keywords: [],
      },
    });
    const { rerender } = render(<AnalysisPanel row={row("a")} />);
    fireEvent.click(screen.getByRole("button", { name: "Analyse" }));
    await waitFor(() => expect(screen.getByText("Story A summary")).toBeTruthy());

    rerender(<AnalysisPanel row={row("b")} />);

    expect(screen.queryByText("Story A summary")).toBeNull();
    expect(screen.getByRole("button", { name: "Analyse" })).toBeTruthy();
  });

  it("does not show a late analysis for story A after the drawer moved to B", async () => {
    let resolve!: (v: unknown) => void;
    analyzeStory.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const { rerender } = render(<AnalysisPanel row={row("a")} />);
    fireEvent.click(screen.getByRole("button", { name: "Analyse" }));

    rerender(<AnalysisPanel row={row("b")} />);
    resolve({
      status: "ok",
      cached: false,
      model: "claude-haiku",
      analysis: {
        summary: "Late A summary",
        key_points: [],
        risk_signals: [],
        topics: [],
        sentiment: { label: null, confidence: null },
        urgency: null,
        outlook: null,
        keywords: [],
      },
    });

    await waitFor(() => expect(analyzeStory).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Late A summary")).toBeNull();
    expect(screen.getByRole("button", { name: "Analyse" })).toBeTruthy();
  });

  it("drops a translation when the drawer moves to another story", async () => {
    translateStory.mockResolvedValueOnce({
      status: "ok",
      cached: false,
      detected_language: "de",
      provider: "deepl",
      translated: { title: "Translated A", summary: null },
    });
    const { rerender } = render(<TranslatePanel row={row("a")} />);
    fireEvent.click(screen.getByRole("button", { name: "Translate to English" }));
    await waitFor(() => expect(screen.getByText("Translated A")).toBeTruthy());

    rerender(<TranslatePanel row={row("b")} />);

    expect(screen.queryByText("Translated A")).toBeNull();
    expect(screen.getByRole("button", { name: "Translate to English" })).toBeTruthy();
  });
});
