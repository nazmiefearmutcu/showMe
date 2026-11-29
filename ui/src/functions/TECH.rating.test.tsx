/**
 * TECH pane — aggregate technical rating panel.
 *
 * The rating, its buy/neutral/sell tally and the per-indicator rule table come from
 * the backend (tech_rating.py). These tests pin that the panel renders the tally the
 * backend sent, and that an insufficient vote count is stated rather than rated.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { TECHPane } from "./TECH";

interface MockFnState {
  state: "ok" | "loading";
  data?: { data?: unknown; sources?: string[]; warnings?: string[] };
}

const mockFn: MockFnState = { state: "ok", data: undefined };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

vi.mock("@/shell/SymbolBar", () => ({
  SymbolBar: () => null,
}));

vi.mock("@/chart/Chart", () => ({
  Chart: () => <div data-testid="chart-engine" />,
}));

const bar = (close: number) => ({
  date: "2026-09-01T13:30:00+00:00",
  open: close - 1,
  high: close + 1,
  low: close - 2,
  close,
  volume: 1000,
});

function rating(overrides: Record<string, unknown> = {}) {
  return {
    rating: "STRONG BUY",
    score: 0.9,
    buy: 9,
    neutral: 1,
    sell: 0,
    counted: 10,
    total: 10,
    min_votes: 5,
    missing_inputs: [],
    scale: "score = (buy - sell) / counted",
    indicators: [
      {
        key: "rsi",
        indicator: "RSI",
        rule: "buy below 30 (oversold)",
        signal: "buy",
      },
      {
        key: "bb_percent",
        indicator: "Bollinger %B",
        rule: "buy below 0.2 (near lower band)",
        signal: "neutral",
      },
    ],
    ...overrides,
  };
}

function okPayload(technical_rating: unknown) {
  return {
    data: {
      status: "ok",
      model: "builtin",
      ohlcv: [bar(100), bar(101), bar(102)],
      bars: [bar(100), bar(101), bar(102)],
      rows: [],
      indicators: {},
      summary: { last_price: 102, rsi: 55 },
      technical_rating,
    },
    sources: ["yfinance"],
    warnings: [],
  };
}

afterEach(() => {
  cleanup();
});

describe("TECH technical rating panel", () => {
  it("shows the rating, the tally meter and each indicator's rule", () => {
    mockFn.state = "ok";
    mockFn.data = okPayload(rating());
    render(<TECHPane code="TECH" symbol="AAPL" />);

    const panel = screen.getByLabelText("Technical rating");
    expect(panel.textContent).toContain("STRONG BUY");
    expect(panel.textContent).toContain("SCORE 0.90");
    expect(panel.textContent).toContain("9 buy");
    expect(panel.textContent).toContain("1 neutral");
    expect(panel.textContent).toContain("buy below 30 (oversold)");

    const meter = screen.getByRole("meter");
    expect(meter.getAttribute("aria-label")).toBe("Votes: 9 buy, 1 neutral, 0 sell");
    expect(meter.getAttribute("aria-valuenow")).toBe("9");
  });

  it("states the missing votes instead of showing a rating below the minimum", () => {
    mockFn.state = "ok";
    mockFn.data = okPayload(
      rating({
        rating: null,
        score: null,
        buy: 1,
        neutral: 0,
        sell: 0,
        counted: 1,
        missing_inputs: ["RSI", "MACD"],
      }),
    );
    render(<TECHPane code="TECH" symbol="AAPL" />);

    const panel = screen.getByLabelText("Technical rating");
    expect(panel.textContent).toContain("NEEDS 5 VOTES, HAVE 1");
    expect(panel.textContent).toContain("Not counted (missing inputs): RSI, MACD");
  });

  it("renders no rating panel when the backend sent none", () => {
    mockFn.state = "ok";
    mockFn.data = okPayload(undefined);
    render(<TECHPane code="TECH" symbol="AAPL" />);
    expect(screen.queryByLabelText("Technical rating")).toBeNull();
  });
});
