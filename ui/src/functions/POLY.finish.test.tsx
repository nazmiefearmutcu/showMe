/**
 * POLY pane: a Kalshi row opens the Kalshi book (POLYD exchange=kalshi), an
 * invalid ticker opens nothing, and an event's NO cell is a dash rather than a
 * count of the listed outcome rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { POLYPane } from "./POLY";

const { mockState, detailState, useFunctionSpy } = vi.hoisted(() => ({
  mockState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
  },
  detailState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
  },
  useFunctionSpy: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params: Record<string, unknown> }) => {
    useFunctionSpy(args);
    const detail = args.code === "POLYD";
    return {
      state: detail ? detailState.state : mockState.state,
      data: detail ? detailState.data : mockState.data,
      error: null,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

function kalshiPayload(ticker: string, extra: Record<string, unknown> = {}) {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      exchange: "kalshi",
      mode: "markets",
      sort: "liquidity",
      offset: 0,
      limit: 20,
      total: 1,
      total_is_lower_bound: false,
      has_more: false,
      liquidity_floor_removed: 0,
      liquidity_unknown: 1,
      min_liquidity_usd: 10000,
      tags: [],
      rows: [
        {
          market_id: ticker,
          question: "Will OLM win?",
          outcome: "YES",
          price: 0.37,
          implied_prob: 37,
          liquidity_usd: null,
          end_date: "2099-06-01T00:00:00Z",
          url: "https://kalshi.com/markets/x",
          source: "kalshi_trade_api",
          price_basis: "mid",
        },
        {
          market_id: ticker,
          question: "Will OLM win?",
          outcome: "NO",
          price: 0.63,
          implied_prob: 63,
          liquidity_usd: null,
          end_date: "2099-06-01T00:00:00Z",
          url: "https://kalshi.com/markets/x",
          source: "kalshi_trade_api",
          price_basis: "derived_from_yes",
        },
      ],
      markets: [
        {
          slug: ticker,
          question: "Will OLM win?",
          kind: "market",
          url: "https://kalshi.com/markets/x",
        },
      ],
      as_of: "2026-11-29T10:00:00+00:00",
      ...extra,
    },
    sources: ["kalshi"],
    warnings: [],
  };
}

function eventPayload() {
  const outcome = (label: string, price: number) => ({
    market_id: "race",
    question: "Who wins the race?",
    outcome: label,
    price,
    implied_prob: price * 100,
    liquidity_usd: 90000,
    end_date: "2099-06-01T00:00:00Z",
    source: "polymarket_gamma",
    kind: "event",
    sub_market_count: 5,
  });
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      exchange: "polymarket",
      mode: "events",
      sort: "volume",
      offset: 0,
      limit: 20,
      total: 1,
      total_is_lower_bound: false,
      has_more: false,
      liquidity_floor_removed: 0,
      min_liquidity_usd: 10000,
      tags: [],
      rows: [outcome("Alice", 0.55), outcome("Bob", 0.3), outcome("Cara", 0.1)],
      markets: [
        {
          slug: "race",
          question: "Who wins the race?",
          kind: "event",
          sub_market_count: 5,
        },
      ],
      as_of: "2026-11-29T10:00:00+00:00",
    },
    sources: ["polymarket"],
    warnings: [],
  };
}

beforeEach(() => {
  window.localStorage.clear();
  mockState.state = "ok";
  mockState.data = kalshiPayload("KXLIGUE1-OLM5");
  detailState.state = "ok";
  detailState.data = undefined;
  useFunctionSpy.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("POLY Kalshi rows open the Kalshi book", () => {
  it("opens the Kalshi detail for a Kalshi row and asks POLYD for its book", () => {
    detailState.data = {
      data: {
        status: "ok",
        exchange: "kalshi",
        section: "book",
        slug: "KXLIGUE1-OLM5",
        book: {
          bids: [],
          asks: [],
          best_bid: null,
          best_ask: null,
          mid: null,
          spread: null,
        },
        reason: "The Kalshi order book is empty right now.",
      },
      sources: ["kalshi"],
      warnings: [],
    };
    render(<POLYPane code="POLY" />);
    fireEvent.click(screen.getByRole("tab", { name: "Kalshi" }));
    fireEvent.click(screen.getAllByTitle("Show market detail")[0]);
    expect(screen.getByTestId("kalshi-detail")).toBeTruthy();
    const polyd = useFunctionSpy.mock.calls
      .map((c) => c[0] as { code: string; params: Record<string, unknown> })
      .filter((c) => c.code === "POLYD")
      .at(-1);
    expect(polyd?.params).toEqual({
      exchange: "kalshi",
      section: "book",
      slug: "KXLIGUE1-OLM5",
    });
  });

  it("offers no detail control for a row whose ticker is not a valid Kalshi ticker", () => {
    mockState.data = kalshiPayload("../admin");
    render(<POLYPane code="POLY" />);
    fireEvent.click(screen.getByRole("tab", { name: "Kalshi" }));
    expect(screen.queryByTitle("Show market detail")).toBeNull();
  });
});

describe("POLY events show a dash, not a count, in the NO column", () => {
  it("renders the event's sub-market count and a dash for NO in table view", () => {
    mockState.data = eventPayload();
    render(<POLYPane code="POLY" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table" }));
    expect(screen.getByText("5 sub")).toBeTruthy();
    expect(screen.queryByText(/ out$/)).toBeNull();
  });
});

describe("POLY open-orders blotter follows the venue", () => {
  it("shows the Polymarket blotter on Polymarket and hides it on Kalshi", () => {
    mockState.data = eventPayload();
    render(<POLYPane code="POLY" />);
    expect(screen.getByTestId("poly-blotter")).toBeTruthy();
    mockState.data = kalshiPayload("KXLIGUE1-OLM5");
    fireEvent.click(screen.getByRole("tab", { name: "Kalshi" }));
    expect(screen.queryByTestId("poly-blotter")).toBeNull();
  });
});
