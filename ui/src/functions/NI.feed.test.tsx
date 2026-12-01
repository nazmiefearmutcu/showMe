/**
 * NI feed chrome: sort reorders the visible rows without refetching, the auto-refresh
 * selector states its status, and incremental loading reports a short page honestly.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const useFunctionMock = vi.fn();
vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));
vi.mock("@/lib/useVisibilityTick", () => ({ useVisibilityTick: () => 0 }));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));
vi.mock("@/lib/portfolio-store", () => {
  const state = {
    groups: [],
    lastFetchedAt: "2026-11-29T09:00:00Z",
    loading: false,
    loadPortfolio: async () => undefined,
  };
  const store = Object.assign(() => state, {
    getState: () => state,
    subscribe: () => () => undefined,
  });
  return { usePortfolioStore: store };
});
vi.mock("@/lib/watchlist", () => ({
  ensureWatchlistLoaded: async () => [],
  subscribeWatchlist: () => () => undefined,
  // The ticker action menu reads the store and the watched state.
  useWatchlistStore: () => null,
  isWatched: () => false,
  addSymbol: async () => undefined,
}));
vi.mock("@/viz", async () => {
  const React = await import("react");
  return { BarChart: () => React.createElement("div", { "data-testid": "bar-chart" }) };
});

import { NIPane } from "./NI";

const ROWS = [
  {
    id: "old-top-tier",
    title: "Older tier one story",
    url: "https://news.example/a",
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-29T08:00:00Z",
    summary: null,
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 50,
    quality_label: "premium",
    quality_score: 90,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
  },
  {
    id: "newest-tier-three",
    title: "Newest tier three story",
    url: "https://news.example/b",
    publisher: "Blog",
    publisher_tier: 3,
    published_at: "2026-11-29T11:00:00Z",
    summary: null,
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 60,
    quality_label: "standard",
    quality_score: 70,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
  },
];

beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    // storage unavailable; defaults apply
  }
  useFunctionMock.mockImplementation((req: { code: string }) => {
    if (req.code === "NALRT")
      return { state: "ok", data: { data: { rows: [] } }, refetch: () => undefined };
    return {
      state: "ok",
      data: { status: "ok", data: { status: "ok", rows: ROWS, count: ROWS.length } },
      error: null,
      refetch: () => undefined,
    };
  });
});

afterEach(() => {
  cleanup();
  useFunctionMock.mockReset();
});

function headlinesInOrder(): string[] {
  const list = screen.getByRole("feed", { name: "News index stories" });
  return within(list)
    .getAllByRole("article")
    .map((a) => a.getAttribute("aria-label") ?? "");
}

describe("NI feed controls", () => {
  it("sorts the loaded rows client-side and keeps the newest first by default", () => {
    render(<NIPane code="NI" />);
    expect(headlinesInOrder()[0]).toContain("Newest tier three story");

    fireEvent.click(screen.getByRole("button", { name: "Source tier" }));
    expect(headlinesInOrder()[0]).toContain("Older tier one story");

    // Sorting never refetches: the pane request params are the same for every render.
    const paneParams = useFunctionMock.mock.calls
      .map((c) => c[0] as { code: string; params?: Record<string, unknown> })
      .filter((c) => c.code === "NI" && c.params && !("story_id" in c.params))
      .map((c) => JSON.stringify(c.params));
    expect(new Set(paneParams).size).toBe(1);
  });

  it("states the auto-refresh status and turns polling off from the selector", () => {
    render(<NIPane code="NI" />);
    expect(screen.getByText("Polling every 1 min")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Off" }));
    // "Paused" is said only when the user turned polling off (copy updated in the completion pass).
    expect(screen.getByText("Paused · auto-refresh off")).toBeTruthy();
  });

  it("does not offer the held filter when no positions or watchlist symbols exist", () => {
    render(<NIPane code="NI" />);
    expect(screen.queryByRole("button", { name: /Held/ })).toBeNull();
  });

  it("says all stories are loaded when the page is short of the limit", () => {
    render(<NIPane code="NI" />);
    expect(screen.getByText("All 2 stories for this window loaded.")).toBeTruthy();
  });

  it("keeps the banner in the pane and says the critical check is unavailable when the provider is down", () => {
    useFunctionMock.mockImplementation((req: { code: string }) => {
      if (req.code === "NALRT")
        return { state: "ok", data: { data: { rows: [] } }, refetch: () => undefined };
      return {
        state: "ok",
        data: { status: "provider_unavailable", data: { status: "provider_unavailable", rows: [] } },
        error: null,
        refetch: () => undefined,
      };
    });
    render(<NIPane code="NI" />);
    expect(screen.getByText(/Critical-story check unavailable: the news provider is not answering/)).toBeTruthy();
  });

  it("sends the incremental limit with the request", () => {
    render(<NIPane code="NI" />);
    const niCall = useFunctionMock.mock.calls.find(
      (c) => (c[0] as { code: string }).code === "NI",
    );
    expect((niCall?.[0] as { params: { limit: number } }).params.limit).toBe(50);
  });
});
