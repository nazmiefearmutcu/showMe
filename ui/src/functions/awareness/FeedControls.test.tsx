import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { refreshStatusText, useNewStoryCounter } from "./FeedControls";
import type { NewsRow } from "./news-types";
import type { AwarenessProvider } from "./types";

function row(id: string, published_at: string): NewsRow {
  return {
    id,
    title: `Story ${id}`,
    url: `https://news.example/${id}`,
    publisher: "Wire",
    publisher_tier: 2,
    published_at,
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 50,
    quality_label: "standard",
    quality_score: 60,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
  } as NewsRow;
}

describe("refreshStatusText", () => {
  it("says paused only when auto-refresh is off", () => {
    expect(refreshStatusText("0")).toBe("Paused · auto-refresh off");
  });

  it("still names a failing provider when auto-refresh is paused", () => {
    const providers: AwarenessProvider[] = [{ provider: "news.b", status: "down" }];
    expect(refreshStatusText("0", providers)).toBe("Paused · auto-refresh off · news.b failing");
  });

  it("says polling with the interval when every provider is healthy", () => {
    const providers: AwarenessProvider[] = [{ provider: "news.a", status: "ok" }];
    expect(refreshStatusText("60", providers)).toBe("Polling every 1 min");
  });

  it("names the first failing provider from the same list the health strip reads", () => {
    const providers: AwarenessProvider[] = [
      { provider: "news.a", status: "ok" },
      { provider: "news.b", status: "down" },
      { provider: "news.c", status: "never" },
    ];
    expect(refreshStatusText("300", providers)).toBe("Polling every 5 min · news.b failing");
  });

  it("uses the not-collected wording for a provider that never answered", () => {
    const providers: AwarenessProvider[] = [{ provider: "news.c", status: "never" }];
    expect(refreshStatusText("60", providers)).toBe(
      "Polling every 1 min · news.c not collected yet",
    );
  });
});

describe("useNewStoryCounter", () => {
  it("counts nothing on the first load, then the stories newer than it", () => {
    const first = [row("a", "2026-11-29T10:00:00Z")];
    const { result, rerender } = renderHook(
      ({ rows, key }: { rows: NewsRow[]; key: string }) => useNewStoryCounter(rows, key),
      { initialProps: { rows: first, key: "k1" } },
    );
    expect(result.current.newCount).toBe(0);

    rerender({ rows: [row("b", "2026-11-29T12:00:00Z"), ...first], key: "k1" });
    expect(result.current.newCount).toBe(1);
  });

  it("does not count rows of the previous query after the query identity changes", () => {
    const old = [
      row("b", "2026-11-29T12:00:00Z"),
      row("a", "2026-11-29T10:00:00Z"),
    ];
    const { result, rerender } = renderHook(
      ({ rows, key }: { rows: NewsRow[]; key: string }) => useNewStoryCounter(rows, key),
      { initialProps: { rows: old, key: "k1" } },
    );
    // Identity changes while the previous query's rows are still on screen.
    rerender({ rows: old, key: "k2" });
    expect(result.current.newCount).toBe(0);

    // The new query's rows arrive, older than the old query's newest story: no "new" story.
    const fresh = [row("c", "2026-11-29T09:00:00Z")];
    rerender({ rows: fresh, key: "k2" });
    expect(result.current.newCount).toBe(0);

    // A genuinely newer story in the new query is counted.
    rerender({ rows: [row("d", "2026-11-29T13:00:00Z"), ...fresh], key: "k2" });
    expect(result.current.newCount).toBe(1);
  });

  it("clears the count when the seen mark is taken", () => {
    const first = [row("a", "2026-11-29T10:00:00Z")];
    const { result, rerender } = renderHook(
      ({ rows, key }: { rows: NewsRow[]; key: string }) => useNewStoryCounter(rows, key),
      { initialProps: { rows: first, key: "k1" } },
    );
    const next = [row("b", "2026-11-29T12:00:00Z"), ...first];
    rerender({ rows: next, key: "k1" });
    expect(result.current.newCount).toBe(1);
    act(() => result.current.markSeen(null));
    expect(result.current.newCount).toBe(0);
  });
});
