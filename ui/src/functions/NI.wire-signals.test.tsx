/**
 * NI wire view and cross-story signals: the View control sends `view` to the function, the
 * signals list renders the backend's ranked signals with their methodology, and a signal's
 * Open story button opens the story drawer for its evidence row.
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
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(() => Promise.resolve({ items: [], count: 0 })),
}));

import { NIPane } from "./NI";

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Tariff story ${id}`,
    url: `https://news.example/${id}`,
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-29T10:00:00Z",
    summary: null,
    symbols: [],
    countries: [],
    topics: ["trade_tariffs"],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 60,
    quality_label: "premium",
    quality_score: 90,
    quality_reasons: [],
    story_id: `story-${id}`,
    story_size: 3,
    is_paywalled: false,
    language: "en",
    velocity: { trend: "rising", recent: 4, prior: 1, window_min: 60 },
    ...overrides,
  };
}

const ROWS = [row("a"), row("b", { velocity: null, story_size: 1 })];

function payload(extra: Record<string, unknown> = {}) {
  return {
    state: "ok",
    refetch: () => undefined,
    data: {
      data: {
        status: "ok",
        rows: ROWS,
        count: ROWS.length,
        signals: [
          {
            kind: "keyword_spike",
            severity: 24,
            label: "'tariff' in 3 stories in the last hour (was 1)",
            title: "tariff",
            evidence: ["b", "a"],
            story_id: null,
            published_at: "2026-11-29T10:00:00Z",
          },
        ],
        signals_meta: {
          velocity_available: true,
          velocity_reason: null,
          as_of: "2026-11-29T10:30:00Z",
          methodology: "Keyword spikes compare the last hour with the hour before.",
          wire_items: 9,
        },
        meta: { providers: [{ provider: "awareness", status: "ok" }], notes: [] },
      },
      status: "ok",
    },
    ...extra,
  };
}

beforeEach(() => {
  useFunctionMock.mockReset();
  useFunctionMock.mockReturnValue(payload());
  try {
    window.localStorage.clear();
  } catch {
    // storage unavailable: the persisted option falls back to its default
  }
});

afterEach(() => cleanup());

describe("NI wire view and signals", () => {
  it("switching the View to Wire sends view=wire to the function", () => {
    render(<NIPane code="NI" />);
    const first = useFunctionMock.mock.calls[0][0];
    expect(first.params).not.toHaveProperty("view");
    fireEvent.click(screen.getByRole("button", { name: "Wire" }));
    // Rows and the drawer also call useFunction for story detail; read the last NI list call.
    const listCalls = useFunctionMock.mock.calls
      .map((c) => c[0])
      .filter((c) => c.code === "NI" && c.params.topic !== undefined);
    expect(listCalls.at(-1)?.params.view).toBe("wire");
  });

  it("lists the ranked signals with their evidence count and the as-of time", () => {
    render(<NIPane code="NI" />);
    const section = screen.getByRole("region", { name: "Cross-story signals" });
    expect(within(section).getByText("Keyword spike")).toBeTruthy();
    expect(
      within(section).getByText("'tariff' in 3 stories in the last hour (was 1)"),
    ).toBeTruthy();
    expect(within(section).getByText("2 evidence")).toBeTruthy();
    expect(within(section).getByText(/as of 10:30 UTC/)).toBeTruthy();
  });

  it("the signal's Open story button opens the drawer for its first visible evidence row", () => {
    render(<NIPane code="NI" />);
    const section = screen.getByRole("region", { name: "Cross-story signals" });
    fireEvent.click(within(section).getByRole("button", { name: "Open story" }));
    // The drawer is a dialog labelled Story; its lead headline is the evidence row "b".
    const dialog = screen.getByRole("dialog", { name: "Story" });
    expect(within(dialog).getByText("Tariff story b")).toBeTruthy();
  });

  it("shows a velocity arrow only for rows that have wire history", () => {
    render(<NIPane code="NI" />);
    expect(screen.getAllByLabelText(/Rising velocity: 4 wire items/).length).toBe(1);
  });
});
