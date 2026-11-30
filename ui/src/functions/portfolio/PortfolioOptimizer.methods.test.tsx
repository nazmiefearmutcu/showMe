/**
 * PORT_OPT METHODS mode: the request carries backtest and allocation, the weight
 * matrix shows only the methods a run returned, and the backtest and whole-share
 * allocation panels render their statistics with honest gaps.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
let lastFnArgs: Record<string, unknown> | undefined;
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastFnArgs = args;
    return mockReturn.current;
  },
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    TimeSeriesChart: (props: { series: Array<{ id: string }> }) => (
      <div data-testid="backtest-chart">{props.series.map((s) => s.id).join(",")}</div>
    ),
  };
});

import { PortfolioOptimizerPane } from "./PortfolioOptimizer";

function ok(payload: Record<string, unknown>) {
  mockReturn.current = {
    state: "ok",
    data: {
      code: "PORT_OPT",
      instrument: null,
      data: payload,
      metadata: { mode: "methods" },
      fetched_at: "2026-11-29T00:00:00Z",
      sources: ["yfinance"],
      warnings: [],
      elapsed_ms: 500,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
  lastFnArgs = undefined;
  try {
    localStorage.clear();
  } catch {
    /* localStorage may be absent */
  }
});

const METHODS_PAYLOAD = {
  status: "ok",
  symbols: ["SPY", "QQQ", "IWM"],
  samples: 500,
  covariance_model: "ledoit_wolf",
  hrp: { weights: { SPY: 0.5, QQQ: 0.3, IWM: 0.2 }, return: 0.08, vol: 0.12, sharpe: 0.5 },
  equal_weight: {
    weights: { SPY: 1 / 3, QQQ: 1 / 3, IWM: 1 / 3 },
    return: 0.07,
    vol: 0.14,
    sharpe: 0.35,
  },
  cvar: {
    weights: { SPY: 0.4, QQQ: 0.3, IWM: 0.3 },
    return: 0.07,
    vol: 0.11,
    sharpe: 0.3,
    cvar_1d: 0.018,
  },
  backtest: {
    status: "ok",
    method: "buy-and-hold from the first common date; no rebalancing; equity starts at 100",
    current_source: "equal-weight default; pass current_weights to use your book",
    curves: [
      {
        id: "current",
        label: "Current (equal-weight default)",
        values: [
          { date: "2026-01-02", value: 100 },
          { date: "2026-02-02", value: 103 },
        ],
      },
      {
        id: "hrp",
        label: "hrp",
        values: [
          { date: "2026-01-02", value: 100 },
          { date: "2026-02-02", value: 104 },
        ],
      },
    ],
    stats: [
      {
        id: "current",
        label: "Current (equal-weight default)",
        total_return: 0.03,
        cagr: 0.2,
        volatility: 0.14,
        sharpe: 0.6,
        max_drawdown: -0.021,
        initial_turnover: null,
      },
      {
        id: "hrp",
        label: "hrp",
        total_return: 0.04,
        cagr: 0.25,
        volatility: 0.12,
        sharpe: 0.9,
        max_drawdown: -0.015,
        initial_turnover: 0.18,
      },
    ],
  },
  allocation: {
    status: "ok",
    section: "hrp",
    capital: 10000,
    leftover_cash: 120.5,
    price_source: "yfinance latest daily close",
    rows: [
      {
        symbol: "SPY",
        shares: 9,
        price: 500,
        allocated_value: 4500,
        target_value: 5000,
        rounding_error: -500,
      },
    ],
    missing_price: ["IWM"],
  },
  summary: { as_of: "2026-11-27" },
};

describe("PORT_OPT METHODS request", () => {
  it("switching to METHODS sends backtest, allocation and the Ledoit-Wolf covariance", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.mode).toBe("methods");
    expect(params.backtest).toBe(true);
    expect(params.risk_model).toBe("ledoit_wolf");
    expect(params.allocation).toEqual({ capital: 10000, section: "hrp" });
  });

  it("does not send backtest or allocation in the default ALL mode", () => {
    ok({
      status: "ok",
      symbols: ["SPY", "QQQ"],
      max_sharpe: { weights: { SPY: 0.5, QQQ: 0.5 }, return: 0.1, vol: 0.2, sharpe: 0.4 },
    });
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.mode).toBe("all");
    expect(params.backtest).toBeUndefined();
    expect(params.allocation).toBeUndefined();
  });

  it("sends the CVaR tail level as a fraction, default 5 percent, and follows the CVaR % control", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    let params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.cvar_alpha).toBeCloseTo(0.05, 10);
    fireEvent.change(screen.getByLabelText("CVaR %"), { target: { value: "10" } });
    params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.cvar_alpha).toBeCloseTo(0.1, 10);
    expect(localStorage.getItem("showme.port_opt.cvar_pct")).toBe("10");
  });

  it("does not send cvar_alpha outside METHODS mode", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.mode).toBe("all");
    expect(params.cvar_alpha).toBeUndefined();
  });

  it("persists the capital and the allocation section choice", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    fireEvent.change(screen.getByLabelText("Capital"), { target: { value: "25000" } });
    const allocGroup = screen.getByLabelText("ALLOC");
    fireEvent.click(within(allocGroup).getByRole("button", { name: "Min CVaR" }));
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.allocation).toEqual({ capital: 25000, section: "cvar" });
    expect(localStorage.getItem("showme.port_opt.capital")).toBe("25000");
  });
});

describe("PORT_OPT METHODS results", () => {
  it("shows a weight column only for methods the run returned", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const matrix = screen.getByRole("table", { name: "PORT_OPT optimizer weight matrix" });
    expect(within(matrix).getByText("HRP Wt")).toBeTruthy();
    expect(within(matrix).getByText("Equal Wt")).toBeTruthy();
    expect(within(matrix).getByText("Min CVaR Wt")).toBeTruthy();
    expect(within(matrix).queryByText("Inv Vol Wt")).toBeNull();
    expect(within(matrix).queryByText("Max Sharpe Wt")).toBeNull();
  });

  it("renders the backtest chart, its statistics and the entry turnover", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    expect(screen.getByTestId("backtest-chart").textContent).toBe("current,hrp");
    const stats = screen.getByRole("table", { name: "Buy-and-hold backtest statistics" });
    expect(within(stats).getByText("Entry turnover")).toBeTruthy();
    expect(within(stats).getByText("18.00%")).toBeTruthy();
    // No entry turnover is reported for the current book: a dash, not 0.00%.
    expect(within(stats).getAllByText("—").length).toBeGreaterThan(0);
  });

  it("shows whole shares, leftover cash and the symbols left out for lack of a price", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const table = screen.getByRole("table", { name: "Whole-share allocation" });
    expect(within(table).getByText("SPY")).toBeTruthy();
    expect(within(table).getByText("9")).toBeTruthy();
    expect(screen.getByText(/No latest price for IWM/)).toBeTruthy();
    expect(screen.getByText(/leftover/)).toBeTruthy();
  });

  it("explains an allocation the run could not compute", () => {
    ok({
      ...METHODS_PAYLOAD,
      allocation: {
        status: "input_error",
        reason: "allocation.section 'max_sharpe' is not computed in this run.",
      },
    });
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    expect(screen.getByText(/is not computed in this run/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Whole-share allocation" })).toBeNull();
  });
});

describe("PORT_OPT METHODS frontier panel", () => {
  it("hides the empty efficient-frontier panel in METHODS mode when the run has no frontier", () => {
    ok({ ...METHODS_PAYLOAD, efficient_frontier: [] });
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    expect(screen.queryByText("Efficient frontier")).toBeNull();
    expect(
      screen.getByRole("table", { name: "PORT_OPT optimizer weight matrix" }),
    ).toBeTruthy();
  });
});

const TE_PAYLOAD = {
  ...METHODS_PAYLOAD,
  covariance_model: "exp_cov",
  min_tracking_error: {
    weights: { SPY: 0.6, QQQ: 0.2, IWM: 0.2 },
    return: 0.075,
    vol: 0.118,
    sharpe: 0.42,
    tracking_error: 0.031,
    converged: true,
  },
  summary: { as_of: "2026-11-27", lookback_calendar_days: 756, allow_short: false },
};

describe("PORT_OPT minimum tracking error and estimators", () => {
  it("sends the tracking benchmark in METHODS mode and persists it", () => {
    ok(TE_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    expect((lastFnArgs?.params as Record<string, unknown>).benchmark).toBe("SPY");
    fireEvent.change(screen.getByLabelText("TE vs"), { target: { value: "qqq" } });
    expect((lastFnArgs?.params as Record<string, unknown>).benchmark).toBe("QQQ");
    expect(localStorage.getItem("showme.port_opt.benchmark")).toBe("QQQ");
  });

  it("offers the exponentially weighted covariance and sends it as risk_model", () => {
    ok(TE_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    const covGroup = screen.getByLabelText("COV");
    fireEvent.click(within(covGroup).getByRole("button", { name: "Exp-weighted" }));
    expect((lastFnArgs?.params as Record<string, unknown>).risk_model).toBe("exp_cov");
  });

  it("adds a Min TE column and a Min TE row in the mode summary when the run returns it", () => {
    ok(TE_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const matrix = screen.getByRole("table", { name: "PORT_OPT optimizer weight matrix" });
    expect(within(matrix).getByText("Min TE Wt")).toBeTruthy();
    const summary = screen.getByRole("table", { name: "PORT_OPT mode summary" });
    expect(within(summary).getByText("Min TE")).toBeTruthy();
    expect(screen.getByText(/ex-ante, annualized · exponentially weighted covariance/)).toBeTruthy();
    expect(screen.getByText(/lookback 756 calendar days/)).toBeTruthy();
  });

  it("does not show a Min TE column when the run did not compute the method", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const matrix = screen.getByRole("table", { name: "PORT_OPT optimizer weight matrix" });
    expect(within(matrix).queryByText("Min TE Wt")).toBeNull();
  });
});
