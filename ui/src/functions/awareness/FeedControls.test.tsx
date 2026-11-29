import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FeedToolbarRow, refreshStatusText, useNewStoryCounter } from "./FeedControls";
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

describe("FeedToolbarRow refresh controls", () => {
  function toolbar(over: Partial<Parameters<typeof FeedToolbarRow>[0]> = {}) {
    const props = {
      sort: "newest" as const,
      onSort: vi.fn(),
      refresh: "60",
      onRefresh: vi.fn(),
      heldAvailable: false,
      heldOn: false,
      onHeldToggle: vi.fn(),
      heldStoryCount: 0,
      heldSourceNote: "",
      newCount: 0,
      onShowNew: vi.fn(),
      entityKey: null,
      entityName: null,
      onClearEntity: vi.fn(),
      savedCount: 0,
      providers: [],
      ...over,
    };
    render(<FeedToolbarRow {...props} />);
    return props;
  }

  it("offers the interval choices and no manual refresh button", () => {
    toolbar();
    for (const label of ["Off", "1 min", "5 min", "10 min", "30 min"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: /^refresh$/i })).toBeNull();
  });

  it("shows the new-story count and hands the anchor to onShowNew on click", () => {
    const props = toolbar({ newCount: 3 });
    fireEvent.click(screen.getByRole("button", { name: "3 new" }));
    expect(props.onShowNew).toHaveBeenCalledTimes(1);
  });

  it("hides the new-story chip when nothing is new", () => {
    toolbar({ newCount: 0 });
    expect(screen.queryByRole("button", { name: /new$/ })).toBeNull();
  });

  it("states the paused status with the failing provider", () => {
    toolbar({
      refresh: "0",
      providers: [{ provider: "news.b", status: "down" }] as AwarenessProvider[],
    });
    expect(screen.getByText("Paused · auto-refresh off · news.b failing")).toBeTruthy();
  });
});
