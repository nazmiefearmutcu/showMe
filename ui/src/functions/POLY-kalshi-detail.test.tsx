/**
 * Kalshi market drawer: book and prints from POLYD (exchange=kalshi), dollar
 * prices shown in cents, gaps as dashes, and the honest combo-market state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  fmtKalshiCents,
  isKalshiTicker,
  KalshiMarketDetail,
  toKalshiTapeTrades,
  type KalshiTrade,
} from "./POLY-kalshi-detail";

const { detailState, useFunctionSpy } = vi.hoisted(() => ({
  detailState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
    error: null as Error | null,
  },
  useFunctionSpy: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    useFunctionSpy(args);
    return {
      state: detailState.state,
      data: detailState.data,
      error: detailState.error,
      refetch: vi.fn(),
    };
  },
}));

function lastParams(): Record<string, unknown> {
  const last = useFunctionSpy.mock.calls.at(-1)?.[0] as {
    params: Record<string, unknown>;
    enabled?: boolean;
  };
  return last.params;
}

function lastArgs(): { params: Record<string, unknown>; enabled?: boolean } {
  return useFunctionSpy.mock.calls.at(-1)?.[0] as {
    params: Record<string, unknown>;
    enabled?: boolean;
  };
}

function bookPayload(extra: Record<string, unknown> = {}) {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      exchange: "kalshi",
      section: "book",
      slug: "KXLIGUE1-OLM5",
      as_of: "2026-11-29T10:00:00+00:00",
      book: {
        bids: [{ price: 0.37, size: 10, total: 10 }],
        asks: [{ price: 0.4, size: 5, total: 5 }],
        best_bid: 0.37,
        best_ask: 0.4,
        mid: 0.385,
        spread: 0.03,
        tick: null,
        unit: "contracts",
        source: "kalshi_trade_api",
      },
      ...extra,
    },
    sources: ["kalshi"],
    warnings: [],
  };
}

beforeEach(() => {
  detailState.state = "ok";
  detailState.data = bookPayload();
  detailState.error = null;
  useFunctionSpy.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("Kalshi ticker and price helpers", () => {
  it("accepts Kalshi tickers and refuses anything that could alter a request path", () => {
    expect(isKalshiTicker("KXLIGUE1TEAMTOTAL-26NOV29AUXOLM-OLM5")).toBe(true);
    expect(isKalshiTicker("")).toBe(false);
    expect(isKalshiTicker(null)).toBe(false);
    expect(isKalshiTicker("../admin")).toBe(false);
    expect(isKalshiTicker("A/B")).toBe(false);
  });

  it("shows dollar quotes in cents and a gap as a dash, never zero", () => {
    expect(fmtKalshiCents(0.375)).toBe("37.5¢");
    expect(fmtKalshiCents(0)).toBe("0.0¢");
    expect(fmtKalshiCents(null)).toBe("—");
    expect(fmtKalshiCents(Number.NaN)).toBe("—");
  });

  it("maps prints to tape rows: taker YES is a buy, taker NO a sell, and gaps are dropped", () => {
    const trades: KalshiTrade[] = [
      {
        time: "2026-11-29T10:00:00Z",
        price: 0.4,
        size: 12,
        taker_side: "yes",
        trade_id: "t1",
      },
      {
        time: "2026-11-29T10:00:01Z",
        price: 0.6,
        size: 3,
        taker_side: "no",
        trade_id: "t2",
      },
      { time: null, price: 0.5, size: 1, taker_side: "yes" },
      { time: "2026-11-29T10:00:02Z", price: null, size: 1, taker_side: "yes" },
      { time: "2026-11-29T10:00:03Z", price: 0.5, size: null, taker_side: "yes" },
    ];
    const tape = toKalshiTapeTrades(trades);
    expect(tape).toHaveLength(2);
    expect(tape[0]).toMatchObject({ price: 0.4, size: 12, side: "buy", id: "t1" });
    expect(tape[0].t).toBe(Date.parse("2026-11-29T10:00:00Z"));
    expect(tape[1]).toMatchObject({ side: "sell" });
  });
});

describe("KalshiMarketDetail", () => {
  it("asks POLYD for the Kalshi book of the ticker and shows the best bid, ask and mid in cents", () => {
    render(<KalshiMarketDetail ticker="KXLIGUE1-OLM5" question="Will OLM win?" />);
    expect(lastParams()).toEqual({
      exchange: "kalshi",
      section: "book",
      slug: "KXLIGUE1-OLM5",
    });
    expect(screen.getByTestId("kalshi-detail")).toBeTruthy();
    expect(screen.getByText("37.0¢")).toBeTruthy();
    expect(screen.getByText("40.0¢")).toBeTruthy();
    expect(screen.getByText("38.5¢")).toBeTruthy();
    expect(screen.getAllByText(/Source: Kalshi trade API/).length).toBeGreaterThan(0);
  });

  it("names a combo market with an empty book instead of showing a broken feed", () => {
    detailState.data = bookPayload({
      slug: "KXMVECROSSCATEGORY-S2026",
      status: "empty",
      reason: "The Kalshi order book is empty right now.",
      book: { bids: [], asks: [], best_bid: null, best_ask: null, mid: null, spread: null },
    });
    render(<KalshiMarketDetail ticker="KXMVECROSSCATEGORY-S2026" />);
    expect(
      screen.getByText(/Kalshi combo markets \(KXMVE\) publish no resting order book/),
    ).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });

  it("shows an empty non-combo book with the backend reason", () => {
    detailState.data = bookPayload({
      status: "empty",
      reason: "The Kalshi order book is empty right now.",
      book: { bids: [], asks: [], best_bid: null, best_ask: null, mid: null, spread: null },
    });
    render(<KalshiMarketDetail ticker="KXLIGUE1-OLM5" />);
    expect(screen.getByText("The Kalshi order book is empty right now.")).toBeTruthy();
  });

  it("names the feed when the Kalshi API is unreachable and shows no quotes", () => {
    detailState.data = {
      data: {
        status: "provider_unavailable",
        data_mode: "not_configured",
        exchange: "kalshi",
        reason: "Kalshi book feed unavailable: timeout",
      },
      sources: [],
      warnings: [],
    };
    render(<KalshiMarketDetail ticker="KXLIGUE1-OLM5" />);
    expect(screen.getByText("Kalshi feed unavailable")).toBeTruthy();
    expect(screen.getByText("Kalshi book feed unavailable: timeout")).toBeTruthy();
    expect(screen.queryByText("37.0¢")).toBeNull();
  });

  it("requests the prints section when the Trades tab is chosen and renders them on the tape", () => {
    detailState.data = {
      data: {
        status: "ok",
        exchange: "kalshi",
        section: "trades",
        as_of: "2026-11-29T10:00:00+00:00",
        trades: [
          {
            time: "2026-11-29T10:00:00Z",
            price: 0.41,
            size: 7,
            taker_side: "yes",
            trade_id: "x",
          },
        ],
      },
      sources: ["kalshi"],
      warnings: [],
    };
    render(<KalshiMarketDetail ticker="KXLIGUE1-OLM5" />);
    fireEvent.click(screen.getByRole("tab", { name: "Trades" }));
    expect(lastParams()).toEqual({
      exchange: "kalshi",
      section: "trades",
      slug: "KXLIGUE1-OLM5",
    });
    expect(screen.getByText("Recent prints")).toBeTruthy();
  });

  it("does not fetch anything for a ticker that is not a valid Kalshi ticker", () => {
    render(<KalshiMarketDetail ticker="../admin" />);
    expect(lastArgs().enabled).toBe(false);
    expect(screen.getByText("No Kalshi ticker")).toBeTruthy();
  });
});
