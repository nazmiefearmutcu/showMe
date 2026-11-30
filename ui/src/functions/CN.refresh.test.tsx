/**
 * CN company news: the same live controls as NI and TOP. An auto-refresh interval selector (Off, 1, 5,
 * 10, 30 minutes; persisted per pane), a status line that says polling or paused, and an "N new" chip
 * for stories newer than the last look. There is no manual refresh button.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const useFunctionMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));

import { NIPane } from "./NI";

const NOW_MS = Date.now();
const NOW_ISO = new Date(NOW_MS).toISOString();

function story(id: string, title: string, publishedMs: number) {
  return {
    id,
    title,
    url: `https://news.example/${id}`,
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: new Date(publishedMs).toISOString(),
    summary: "",
    symbols: ["AAPL"],
    countries: [],
    topics: ["earnings"],
    asset_classes: ["equity"],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    sentiment_confidence: 0.5,
    sentiment_model: "ProsusAI/finbert",
    importance: 40,
    quality_label: "standard",
    quality_score: 60,
    quality_reasons: [],
    story_id: null,
    story_size: 1,
    is_paywalled: false,
  };
}

function ok(rows: unknown[], providers: unknown[] = []) {
  return {
    state: "ok",
    refetch: vi.fn(),
    error: undefined,
    data: {
      code: "CN",
      instrument: null,
      data: { status: "ok", rows, meta: { providers } },
      metadata: {},
      fetched_at: NOW_ISO,
      sources: [],
      warnings: [],
      elapsed_ms: 1,
    },
  };
}

beforeEach(() => {
  useFunctionMock.mockReset();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("CN live controls", () => {
  it("defaults to a one-minute poll and says so in the status line", () => {
    useFunctionMock.mockReturnValue(ok([story("c1", "Apple beats", NOW_MS - 60_000)]));
    render(<NIPane code="CN" symbol="AAPL" />);
    expect(screen.getByLabelText("Auto-refresh")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1 min" })).toBeInTheDocument();
    expect(screen.getByText("Polling every 1 min")).toBeInTheDocument();
  });

  it("offers Off, 1, 5, 10 and 30 minutes and no manual refresh button", () => {
    useFunctionMock.mockReturnValue(ok([story("c1", "Apple beats", NOW_MS - 60_000)]));
    render(<NIPane code="CN" symbol="AAPL" />);
    for (const label of ["Off", "1 min", "5 min", "10 min", "30 min"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: /^refresh$/i })).toBeNull();
  });

  it("persists the chosen interval under the CN key and reports the change", () => {
    useFunctionMock.mockReturnValue(ok([story("c1", "Apple beats", NOW_MS - 60_000)]));
    render(<NIPane code="CN" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("button", { name: "5 min" }));
    expect(window.localStorage.getItem("aw.cn.refresh")).toBe("300");
    expect(screen.getByText("Polling every 5 min")).toBeInTheDocument();
    expect(window.localStorage.getItem("aw.ni.refresh")).toBeNull();
  });

  it("Off pauses polling and the status line says it is paused", () => {
    useFunctionMock.mockReturnValue(ok([story("c1", "Apple beats", NOW_MS - 60_000)]));
    render(<NIPane code="CN" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("button", { name: "Off" }));
    expect(window.localStorage.getItem("aw.cn.refresh")).toBe("0");
    expect(screen.getByText("Paused · auto-refresh off")).toBeInTheDocument();
  });

  it("names a failing provider in the status line, from the same provider list", () => {
    useFunctionMock.mockReturnValue(
      ok(
        [story("c1", "Apple beats", NOW_MS - 60_000)],
        [{ provider: "gdelt", status: "down" }],
      ),
    );
    render(<NIPane code="CN" symbol="AAPL" />);
    expect(screen.getByText(/Polling every 1 min · gdelt failing/)).toBeInTheDocument();
  });

  it("shows no new-story chip on the first load of a window", () => {
    useFunctionMock.mockReturnValue(ok([story("c1", "Apple beats", NOW_MS - 60_000)]));
    render(<NIPane code="CN" symbol="AAPL" />);
    expect(screen.queryByRole("button", { name: /new$/ })).toBeNull();
  });

  it("counts stories newer than the last look after a refresh", () => {
    useFunctionMock.mockReturnValue(ok([story("c1", "Apple beats", NOW_MS - 60_000)]));
    const { rerender } = render(<NIPane code="CN" symbol="AAPL" />);
    // A poll brings one story newer than the first load.
    useFunctionMock.mockReturnValue(
      ok([
        story("c2", "Apple recalls chargers", NOW_MS + 5_000),
        story("c1", "Apple beats", NOW_MS - 60_000),
      ]),
    );
    rerender(<NIPane code="CN" symbol="AAPL" />);
    expect(screen.getByRole("button", { name: "1 new" })).toBeInTheDocument();
  });

  it("clicking the new chip marks the stories seen and removes the chip", () => {
    useFunctionMock.mockReturnValue(ok([story("c1", "Apple beats", NOW_MS - 60_000)]));
    const { rerender } = render(<NIPane code="CN" symbol="AAPL" />);
    useFunctionMock.mockReturnValue(
      ok([
        story("c2", "Apple recalls chargers", NOW_MS + 5_000),
        story("c3", "Apple opens store", NOW_MS + 6_000),
        story("c1", "Apple beats", NOW_MS - 60_000),
      ]),
    );
    rerender(<NIPane code="CN" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("button", { name: "2 new" }));
    expect(screen.queryByRole("button", { name: /new$/ })).toBeNull();
  });
});
