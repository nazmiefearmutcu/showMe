/**
 * FACT — Factor Lab pane tests.
 *
 * Pins the render states the backend can return, the honest gaps (em dash,
 * never zero) for value / size / quality, the factor and horizon controls
 * mapped to request params, the tab views, and the absence of a manual
 * Refresh control.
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

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    TimeSeriesChart: (props: { series: Array<{ id: string }> }) => (
      <div data-testid="ts-chart">{props.series.map((s) => s.id).join(",")}</div>
    ),
    BarChart: (props: {
      categories: string[];
      series: Array<{ id: string; interval?: { low: unknown[]; high: unknown[] } }>;
    }) => (
      <div
        data-testid="bar-chart"
        data-intervals={JSON.stringify(props.series.map((s) => s.interval ?? null))}
      >
        {props.categories.join("|")}
      </div>
    ),
  };
});

import { FactorLabPane, IC_ROLLING_WINDOW, fmtCoef, rollingMean } from "./FACT";

function ok(payload: Record<string, unknown>, warnings: string[] = []) {
  mockReturn.current = {
    state: "ok",
    data: {
      code: "FACT",
      instrument: null,
      data: payload,
      metadata: { days: 1460, horizon: 21 },
      fetched_at: "2026-11-29T00:00:00Z",
      sources: ["yfinance"],
      warnings,
      elapsed_ms: 410,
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
    /* localStorage may be absent in some configs */
  }
});

const STAT = {
  n: 12,
  mean: 0.0412,
  std: 0.11,
  icir: 0.375,
  t_stat: 1.3,
  p_value: 0.22,
  positive_rate: 0.58,
};

const OK_PAYLOAD = {
  status: "ok",
  as_of: "2026-11-27",
  symbols: ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL"],
  factor: "momentum",
  factor_label: "Momentum (12-1 month)",
  horizon_days: 21,
  factors: [
    {
      key: "momentum",
      label: "Momentum (12-1 month)",
      available: true,
      reason: null,
      static: false,
      ic: STAT,
      rank_ic: { ...STAT, mean: 0.05 },
      names_median: 5,
    },
    {
      key: "low_vol",
      label: "Low volatility (252d)",
      available: true,
      reason: null,
      static: false,
      ic: { ...STAT, mean: -0.01 },
      rank_ic: null,
      names_median: 5,
    },
    {
      key: "value",
      label: "Value (book-to-market, snapshot)",
      available: false,
      reason: "Fundamentals batch quote unavailable from yfinance.",
      static: true,
      ic: null,
      rank_ic: null,
      names_median: null,
    },
    {
      key: "size",
      label: "Size (small minus large, snapshot)",
      available: false,
      reason: "Fundamentals batch quote unavailable from yfinance.",
      static: true,
      ic: null,
      rank_ic: null,
      names_median: null,
    },
    {
      key: "quality",
      label: "Quality (ROE)",
      available: false,
      reason: "Return-on-equity history is not returned by the wired free providers.",
      static: true,
      ic: null,
      rank_ic: null,
      names_median: null,
    },
  ],
  ic_series: [
    { date: "2026-01-02", ic: 0.1, rank_ic: 0.12, n: 5 },
    { date: "2026-02-02", ic: -0.05, rank_ic: -0.02, n: 5 },
  ],
  quantiles: {
    buckets: 5,
    periods: 12,
    bucket_rows: [
      {
        bucket: "Q1",
        label: "lowest signal",
        mean_return: 0.001,
        periods: 12,
        avg_names: 1,
      },
      { bucket: "Q2", label: "bucket 2", mean_return: 0.002, periods: 12, avg_names: 1 },
      { bucket: "Q3", label: "bucket 3", mean_return: 0.003, periods: 12, avg_names: 1 },
      { bucket: "Q4", label: "bucket 4", mean_return: 0.004, periods: 12, avg_names: 1 },
      {
        bucket: "Q5",
        label: "highest signal",
        mean_return: 0.006,
        periods: 12,
        avg_names: 1,
      },
    ],
    spread: { ...STAT, mean: 0.005 },
    monotonicity: 1,
  },
  exposure: {
    status: "ok",
    target: "AAPL",
    n: 900,
    dof: 892,
    cov_type: "newey_west",
    hac_lags: 5,
    r2: 0.812,
    adj_r2: 0.81,
    coefficients: [
      {
        name: "const",
        coef: 0.0001,
        se: 0.0002,
        t_stat: 0.5,
        p_value: 0.62,
        ci_low: -0.0003,
        ci_high: 0.0005,
      },
      {
        name: "SPY",
        coef: 1.08,
        se: 0.04,
        t_stat: 27,
        p_value: 0.0,
        ci_low: 1.0,
        ci_high: 1.16,
      },
    ],
    residuals: [],
  },
  snapshot: [
    { symbol: "AAPL", momentum: 0.21, low_vol: -0.18, value: null, size: null },
    { symbol: "MSFT", momentum: 0.12, low_vol: -0.2, value: null, size: null },
  ],
};

describe("FactorLabPane render states", () => {
  it("shows a computing line while the first request is in flight", () => {
    mockReturn.current = {
      state: "loading",
      data: undefined,
      error: undefined,
      refetch: vi.fn(),
    };
    render(<FactorLabPane code="FACT" />);
    expect(screen.getByRole("status").textContent).toMatch(/Computing factor metrics/);
  });

  it("names the missing input when the backend rejects the request", () => {
    ok({
      status: "input_error",
      reason: "FACT needs at least 5 symbols for a cross-sectional IC; got 2.",
    });
    render(<FactorLabPane code="FACT" />);
    expect(screen.getByText("Check the inputs")).toBeTruthy();
    expect(screen.getByText(/needs at least 5 symbols/)).toBeTruthy();
  });

  it("names the provider gap instead of showing zeros", () => {
    ok({
      status: "provider_unavailable",
      reason:
        "Only 0 of 20 symbols have 300+ daily closes from yfinance; FACT needs 5. No factor values were computed.",
    });
    render(<FactorLabPane code="FACT" />);
    expect(screen.getByText("Price data unavailable")).toBeTruthy();
    expect(screen.getByText(/No factor values were computed/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: /information coefficients/i })).toBeNull();
  });

  it("offers Retry on a hard error and calls refetch", () => {
    const refetch = vi.fn();
    mockReturn.current = {
      state: "error",
      data: undefined,
      error: new Error("boom"),
      refetch,
    };
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("renders the backend warnings as a list", () => {
    ok(OK_PAYLOAD, ["Symbols without enough price history were dropped: FFF."]);
    render(<FactorLabPane code="FACT" />);
    const list = screen.getByRole("list", { name: "Warnings" });
    expect(within(list).getByText(/dropped: FFF/)).toBeTruthy();
  });
});

describe("FactorLabPane results", () => {
  it("shows IC statistics and keeps unavailable factors as gaps, not zeros", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    const grid = screen.getByRole("table", { name: /information coefficients/i });
    const valueRow = within(grid)
      .getByText("Value (book-to-market, snapshot)")
      .closest("tr");
    expect(valueRow).not.toBeNull();
    expect(within(valueRow as HTMLElement).queryByText("0.000")).toBeNull();
    expect(within(valueRow as HTMLElement).getAllByText("—").length).toBeGreaterThan(0);
    const momentumRow = within(grid)
      .getByText("Momentum (12-1 month)")
      .closest("tr") as HTMLElement;
    expect(within(momentumRow).getByText("0.041")).toBeTruthy();
    expect(within(momentumRow).getByText("0.375")).toBeTruthy();
    expect(within(momentumRow).getByText("0.220")).toBeTruthy();
    expect(
      within(valueRow as HTMLElement).getByText(/Fundamentals batch quote unavailable/),
    ).toBeTruthy();
  });

  it("states quality as unavailable with the reason", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    expect(screen.getByText(/Return-on-equity history is not returned/)).toBeTruthy();
  });

  it("sends the parsed universe, factor and horizon as request params", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    expect(lastFnArgs?.code).toBe("FACT");
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.symbols).toEqual(expect.arrayContaining(["AAPL", "MSFT", "ORCL"]));
    expect(params.factor).toBe("momentum");
    expect(params.horizon).toBe(21);
  });

  it("changes the factor control and persists the choice", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    const factorGroup = screen.getByLabelText("Factor");
    fireEvent.click(within(factorGroup).getByRole("button", { name: "low vol" }));
    expect((lastFnArgs?.params as Record<string, unknown>).factor).toBe("low_vol");
    expect(localStorage.getItem("showme.fact.factor")).toBe("low_vol");
  });

  it("changes the universe text and re-parses symbols", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    fireEvent.change(screen.getByLabelText("Universe symbols"), {
      target: { value: "xom, cvx ; sls" },
    });
    expect((lastFnArgs?.params as Record<string, unknown>).symbols).toEqual([
      "XOM",
      "CVX",
      "SLS",
    ]);
  });

  it("switches to the quantile tab and shows bucket chart and spread", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Quantiles" }));
    expect(screen.getByTestId("bar-chart").textContent).toBe("Q1|Q2|Q3|Q4|Q5");
    expect(screen.getByText(/Spread p-value 0\.220 over 12 dates/)).toBeTruthy();
  });

  it("switches to the exposure tab and lists regressors without the intercept in the chart", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Exposure" }));
    expect(screen.getByTestId("bar-chart").textContent).toBe("SPY");
    const table = screen.getByRole("table", { name: "OLS coefficient table" });
    expect(within(table).getByText("SPY")).toBeTruthy();
    expect(within(table).getByText("1.080")).toBeTruthy();
    expect(screen.getByText(/Newey-West, 5 lags/)).toBeTruthy();
  });

  it("passes the coefficient confidence limits to the bar chart as whiskers", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Exposure" }));
    const intervals = JSON.parse(screen.getByTestId("bar-chart").getAttribute("data-intervals") ?? "[]") as Array<{
      low: unknown[];
      high: unknown[];
    } | null>;
    // The intercept is not charted, so the single SPY whisker runs from its ci_low to its ci_high.
    expect(intervals).toHaveLength(1);
    expect(intervals[0]).toEqual({ low: [1.0], high: [1.16] });
  });

  it("shows the IC chart on the IC tab with the Pearson and rank series", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "IC" }));
    expect(screen.getByTestId("ts-chart").textContent).toBe("ic,rank_ic,ic_rolling");
  });

  it("draws the exposure residuals as their own chart on the exposure tab", () => {
    ok({
      ...OK_PAYLOAD,
      exposure: {
        ...OK_PAYLOAD.exposure,
        residuals: [
          { date: "2026-01-02", value: 0.01 },
          { date: "2026-01-05", value: null },
          { date: "2026-01-06", value: -0.004 },
        ],
      },
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Exposure" }));
    expect(screen.getAllByTestId("ts-chart").map((n) => n.textContent)).toEqual([
      "residual",
    ]);
  });
});

describe("rollingMean", () => {
  it("averages the trailing window and leaves the first positions as gaps", () => {
    expect(rollingMean([1, 2, 3, 4, 5, 6], 4)).toEqual([null, 1.5, 2, 2.5, 3.5, 4.5]);
  });

  it("skips missing values rather than counting them as zero", () => {
    // Position 1 sees only one observed value (below the minimum of two), so it is a gap.
    expect(rollingMean([1, null, 3, null], 4)).toEqual([null, null, 2, 2]);
  });

  it("uses the pane window for the IC overlay", () => {
    expect(IC_ROLLING_WINDOW).toBe(12);
    const values = Array.from({ length: 20 }, () => 0.1);
    const out = rollingMean(values, IC_ROLLING_WINDOW);
    expect(out.slice(0, 5).every((v) => v === null)).toBe(true);
    expect(out[19]).toBeCloseTo(0.1, 12);
  });

  it("has no manual Refresh control; updates arrive automatically", () => {
    ok(OK_PAYLOAD);
    render(<FactorLabPane code="FACT" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});

describe("fmtCoef", () => {
  it("keeps a small daily intercept visible instead of printing zero", () => {
    expect(fmtCoef(0.0001)).toBe("1.00e-4");
    expect(fmtCoef(-0.0003)).toBe("-3.00e-4");
  });

  it("uses three decimals for ordinary betas and a dash for a gap", () => {
    expect(fmtCoef(1.08)).toBe("1.080");
    expect(fmtCoef(0)).toBe("0.000");
    expect(fmtCoef(null)).toBe("—");
  });
});
