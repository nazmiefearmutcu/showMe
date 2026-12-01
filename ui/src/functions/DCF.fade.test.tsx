/**
 * DCF pane — growth fade toggle and the reverse-DCF / terminal-share tiles.
 *
 * The toggle sends `growth_fade` with the request (off by default, so the two-stage
 * result is unchanged). The tiles show the backend's reverse-DCF state, and an
 * out-of-bounds price is stated rather than shown as a number.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DCFPane } from "./DCF";

interface MockFnState {
  state: "ok" | "loading";
  data?: { data?: unknown; sources?: string[]; warnings?: string[] };
}

const mockFn: MockFnState = { state: "ok", data: undefined };
let lastParams: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    lastParams = args.params;
    return { state: mockFn.state, data: mockFn.data, error: null, refetch: vi.fn() };
  },
}));

vi.mock("@/shell/SymbolBar", () => ({
  SymbolBar: () => null,
}));

function payload(reverse: Record<string, unknown>) {
  return {
    status: "ok",
    wacc: 0.1,
    discount_rate: 0.1,
    cost_of_equity: null,
    wacc_source: "input",
    g_high: 0.08,
    g_terminal: 0.025,
    years: 10,
    starting_fcfe: 1e10,
    pv_explicit: 6e10,
    terminal_value: 2e11,
    pv_terminal: 4e10,
    terminal_value_share: 0.4,
    equity_value: 1e11,
    fair_value_per_share: 100,
    shares_outstanding: 1e9,
    fcfe_source: "yfinance",
    shares_source: "yfinance",
    rows: [{ year: 1, growth: 0.08, fcfe: 1.08e10, pv: 1e10, discount_factor: 0.9 }],
    bridge: [{ component: "Equity value", value: 1e11 }],
    reverse_dcf: reverse,
    growth_fade: false,
    methodology: "Two-stage FCFE DCF",
  };
}

beforeEach(() => {
  mockFn.state = "ok";
  lastParams = undefined;
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("DCF growth fade toggle", () => {
  it("sends growth_fade false by default and true once Fade is chosen", () => {
    mockFn.data = { data: payload({ status: "no_price" }) };
    render(<DCFPane code="DCF" symbol="AAPL" />);
    expect(lastParams?.growth_fade).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Fade" }));
    expect(lastParams?.growth_fade).toBe(true);
  });
});

describe("DCF reverse DCF tiles", () => {
  it("shows the market-implied growth and the terminal share", () => {
    mockFn.data = {
      data: payload({
        status: "ok",
        market_price: 100,
        implied_growth_high: 0.1234,
        terminal_value_share: 0.4,
      }),
    };
    render(<DCFPane code="DCF" symbol="AAPL" />);
    expect(screen.getByText("12.34%")).toBeTruthy();
    // No currency sign: the quote currency is the provider's, not always USD.
    expect(screen.getByText("STAGE-1 GROWTH AT MARK 100.00")).toBeTruthy();
    expect(screen.getByText("40.00%")).toBeTruthy();
  });

  it("names the out-of-bounds price instead of showing a clamped growth", () => {
    mockFn.data = {
      data: payload({
        status: "outside_bounds",
        market_price: 1e9,
        implied_growth_high: null,
        reason: "outside",
      }),
    };
    render(<DCFPane code="DCF" symbol="AAPL" />);
    expect(screen.getByText("PRICE OUTSIDE -20% TO 60% GROWTH")).toBeTruthy();
  });
});
