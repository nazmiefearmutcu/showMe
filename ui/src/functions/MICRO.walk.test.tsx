/**
 * MICRO — Slippage view (pre-trade walk of the crypto L2 snapshot).
 *
 * Pins: the walk request is sent only while the Slippage view is open and a size
 * is typed (debounced); the fill, slippage bps and depth used come from the
 * backend walk block; a size beyond the displayed depth says so; a refused size
 * names the reason; equities get an honest crypto-only state, never a fill.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MICROPane } from "./MICRO";

interface FnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[] };
  error?: Error | null;
  refetch: ReturnType<typeof vi.fn>;
}

const fn: FnState = { state: "idle", data: undefined, error: null, refetch: vi.fn() };
const seenParams: Record<string, unknown>[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    seenParams.push(args.params ?? {});
    return { state: fn.state, data: fn.data, error: fn.error, refetch: fn.refetch };
  },
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

const NOW = "2026-11-29T12:00:00.000Z";

function bookPayload(walk: unknown = null, extra: Record<string, unknown> = {}) {
  return {
    data: {
      status: "ok",
      data_mode: "live_exchange",
      as_of: NOW,
      symbol: "BTCUSDT",
      asset_class: "CRYPTO",
      best_bid: 99,
      best_ask: 100,
      mid: 99.5,
      spread: 1,
      spread_bps: 100.5,
      microprice: 99.5,
      imbalance: 0.1,
      bids: [
        { price: 99, size: 1.5 },
        { price: 98, size: 2 },
      ],
      asks: [
        { price: 100, size: 1 },
        { price: 101, size: 2 },
        { price: 103, size: 2 },
      ],
      rows: [
        { side: "bid", price: 99, size: 1.5, cum_size: 1.5, notional: 148.5 },
        { side: "ask", price: 100, size: 1, cum_size: 1, notional: 100 },
      ],
      walk,
      ...extra,
    },
    sources: ["binance"],
    warnings: [],
  };
}

const FULL_WALK = {
  status: "full",
  side: "buy",
  size: 2.5,
  best_price: 100,
  avg_fill: 100.6,
  filled: 2.5,
  unfilled: 0,
  levels_used: 2,
  slippage_bps: 60,
  depth_total: 5,
  levels_per_side: 5,
  touch_basis: "best ask at snapshot",
  source: "binance spot L2 snapshot (keyless)",
  curve: [
    { level: 1, price: 100, cum_size: 1, avg_fill: 100, slippage_bps: 0 },
    { level: 2, price: 101, cum_size: 3, avg_fill: 100.67, slippage_bps: 66.7 },
    { level: 3, price: 103, cum_size: 5, avg_fill: 101.6, slippage_bps: 160 },
  ],
};

beforeEach(() => {
  localStorage.clear();
  seenParams.length = 0;
  fn.state = "ok";
  fn.data = bookPayload();
  fn.error = null;
  fn.refetch = vi.fn();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function openSlippage() {
  const group = screen.getByRole("radiogroup", { name: "MICRO view" });
  fireEvent.click(within(group).getByRole("radio", { name: "Slippage" }));
}

describe("MICRO Slippage view", () => {
  it("asks for an order size and sends no walk request until one is typed", () => {
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openSlippage();
    expect(screen.getByText(/Enter an order size to walk the book/)).toBeInTheDocument();
    expect(seenParams.some((p) => "walk_size" in p)).toBe(false);
  });

  it("sends the typed size and side with the book request, debounced", async () => {
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openSlippage();
    fireEvent.change(screen.getByLabelText("Order size in base units"), {
      target: { value: "2.5" },
    });
    await waitFor(() => expect(seenParams.some((p) => p.walk_size === "2.5")).toBe(true));
    const last = seenParams[seenParams.length - 1];
    expect(last).toMatchObject({ depth_levels: 20, walk_size: "2.5", walk_side: "buy" });
  });

  it("shows the fill, slippage in bps and depth used from the walk block", () => {
    fn.data = bookPayload(FULL_WALK);
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openSlippage();
    const result = screen.getByRole("region", { name: "Walk result" });
    expect(within(result).getByText("100.60")).toBeInTheDocument();
    expect(within(result).getByText("60.00 bps")).toBeInTheDocument();
    expect(within(result).getByText("2 of 5 levels")).toBeInTheDocument();
    expect(screen.queryByText(/could not be filled/)).toBeNull();
  });

  it("draws the size-to-depth chart from the walk curve", () => {
    fn.data = bookPayload(FULL_WALK);
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openSlippage();
    expect(screen.getByText("Size to depth")).toBeInTheDocument();
    expect(screen.getByTestId("micro-walk-curve")).toBeInTheDocument();
  });

  it("says when the size exceeds the displayed depth instead of extrapolating", () => {
    fn.data = bookPayload({
      ...FULL_WALK,
      status: "exceeds_displayed_depth",
      size: 50,
      filled: 5,
      unfilled: 45,
    });
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openSlippage();
    expect(screen.getByText(/exceeds the 5 levels per side fetched/)).toBeInTheDocument();
    expect(screen.getByText(/45 base units could not be filled/)).toBeInTheDocument();
  });

  it("names the reason when the walk size is refused", () => {
    fn.data = bookPayload({
      status: "invalid_input",
      side: "buy",
      size: null,
      reason: "walk_size must be a positive number of base units",
    });
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openSlippage();
    expect(screen.getByRole("alert").textContent).toContain(
      "walk_size must be a positive number",
    );
    expect(screen.queryByRole("region", { name: "Walk result" })).toBeNull();
  });

  it("shows the crypto-only state for an equity quote and never a fill", () => {
    fn.data = {
      data: {
        status: "ok",
        data_mode: "l1_quote_only",
        symbol: "AAPL",
        asset_class: "EQUITY",
        best_bid: 190,
        best_ask: 190.1,
        mid: 190.05,
        spread: 0.1,
        spread_bps: 5.3,
        retrieved_at: NOW,
        bids: [],
        asks: [],
        rows: [],
      },
      sources: ["quote"],
      warnings: [],
    };
    render(<MICROPane code="MICRO" symbol="AAPL" />);
    openSlippage();
    expect(screen.getByText("Slippage walk is crypto only")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Pre-trade slippage walk" })).toBeNull();
  });
});
