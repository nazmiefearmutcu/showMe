/**
 * QLAB pane: honest states and tool switching. useFunction is mocked, so no
 * sidecar or network is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QLABPane } from "./QLAB";

let mockPayload: Record<string, unknown> | undefined;
let lastArgs: Record<string, unknown> = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastArgs = args;
    return {
      state: "ok",
      data: mockPayload === undefined ? undefined : { data: mockPayload },
      error: undefined,
      refetch: () => undefined,
    };
  },
}));

afterEach(() => {
  cleanup();
  mockPayload = undefined;
  lastArgs = {};
});

describe("QLABPane", () => {
  it("shows the named provider state and no numbers when nothing was computed", () => {
    mockPayload = {
      mode: "labels",
      status: "provider_unavailable",
      reason: "OHLCV provider unavailable; nothing was computed.",
      labels: null,
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    expect(
      screen.getAllByText(/Provider unavailable: nothing computed/i).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("Purge (bars)")).toBeNull();
  });

  it("switches tools and sends the matching mode to the backend", () => {
    mockPayload = undefined;
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    expect(lastArgs.code).toBe("QLAB");
    expect((lastArgs.params as Record<string, unknown>).mode).toBe("labels");
    fireEvent.click(screen.getByRole("radio", { name: "Quotes" }));
    expect((lastArgs.params as Record<string, unknown>).mode).toBe("avs");
  });

  it("renders the quote model with an assumption note and null-safe values", () => {
    mockPayload = {
      mode: "avs",
      status: "ok",
      source: "user_inputs",
      as_of: "2026-11-29T00:00:00+00:00",
      quotes: {
        bid: 99.5,
        ask: 100.5,
        reservation_price: 100,
        spread_bps: 100,
        mid: 100,
        k: 1.5,
      },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Quotes" }));
    expect(screen.getByText(/arrival intensity k is an assumption/i)).toBeTruthy();
    expect(screen.getByText("99.5000")).toBeTruthy();
  });

  it("renders a book walk that exceeds displayed depth as its named state", () => {
    mockPayload = {
      mode: "book",
      status: "ok",
      source: "binance L2 depth (keyless)",
      walk: {
        status: "exceeds_displayed_depth",
        avg_fill: 101.5,
        slippage_bps: 49.5,
        filled: 5,
        unfilled: 95,
        levels_used: 2,
        best_price: 101,
      },
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Book walk" }));
    expect(screen.getByText("49.5 bps")).toBeTruthy();
  });

  it("renders each trend model as its own table with the slope and p-value", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "trend",
      source: "yfinance",
      as_of: "2026-11-29T00:00:00+00:00",
      result: {
        linear: { model: "linear", slope: 0.00123, t_stat: 3.2, p_value: 0.0021, n: 120, dof: 118 },
        quadratic: { model: "quadratic", quadratic_coef: -0.00001, p_value: 0.4 },
      },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    expect(screen.getByRole("table", { name: "linear trend" })).toBeTruthy();
    expect(screen.getByText("0.001230")).toBeTruthy();
    expect(screen.getByText("0.0021")).toBeTruthy();
    expect(screen.getByText("118")).toBeTruthy();
    expect(screen.getByRole("table", { name: "quadratic trend" })).toBeTruthy();
  });

  it("shows the partial fill when the book walk exceeds displayed depth", () => {
    mockPayload = {
      mode: "book",
      status: "exceeds_displayed_depth",
      source: "binance L2 depth (keyless)",
      walk: {
        status: "exceeds_displayed_depth",
        avg_fill: 100.5,
        slippage_bps: 49.5,
        filled: 2,
        unfilled: 3,
        levels_used: 1,
        best_price: 101,
      },
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Book walk" }));
    expect(screen.getByText("49.5 bps")).toBeTruthy();
    expect(screen.getAllByText(/Size exceeds displayed depth/i).length).toBeGreaterThan(0);
  });
  it("renders the toxicity estimates with sample size, formula and the model label", () => {
    mockPayload = {
      mode: "toxicity",
      status: "ok",
      source: "binance",
      as_of: "2026-11-29T00:00:00+00:00",
      sample: {
        trades: 1000,
        trade_limit: 1000,
        window_start: "2026-11-29T00:00:00+00:00",
        window_end: "2026-11-29T00:30:00+00:00",
        window_seconds: 1800,
        periods_requested: 12,
        buckets_requested: 20,
      },
      vpin: {
        value: 0.312,
        buckets_completed: 19,
        buckets_requested: 20,
        bucket_volume: 5,
        trades: 1000,
        sigma_zero: false,
        formula: "VPIN = mean over buckets of |V_buy - V_sell| / V",
      },
      pin: {
        value: 0.2,
        alpha: 0.4,
        delta: 0.5,
        epsilon: 20,
        mu: 40,
        periods: 12,
        trades: 1000,
        formula: "PIN = alpha * mu / (alpha * mu + 2 * epsilon)",
        estimator: "maximum likelihood, grid search (coarse, then refined)",
      },
      notes: [],
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Toxicity" }));
    expect(screen.getByText("0.312")).toBeTruthy();
    expect(screen.getByText("20.0%")).toBeTruthy();
    expect(screen.getByText(/19 of 20 volume buckets/)).toBeTruthy();
    expect(screen.getByText(/12 periods, 1000 trades/)).toBeTruthy();
    expect(screen.getByText("PIN = alpha * mu / (alpha * mu + 2 * epsilon)")).toBeTruthy();
    expect(screen.getByText(/not trading advice/i)).toBeTruthy();
  });

  it("names the missing estimate and the sample shortfall instead of showing zeros", () => {
    mockPayload = {
      mode: "toxicity",
      status: "insufficient_sample",
      reason: "Only 12 trades in the latest window; at least 50 are needed.",
      vpin: null,
      pin: null,
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Toxicity" }));
    expect(screen.getByText(/Only 12 trades in the latest window/)).toBeTruthy();
    expect(screen.queryByText("0.000")).toBeNull();
  });

  it("states the null hypothesis and the test for the t-test analysis", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "t_test",
      source: "yfinance",
      result: { mean: 0.001, t_stat: 2.1, p_value: 0.036, n: 250, dof: 249 },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    expect(screen.getByText(/H0: the mean daily return is zero/)).toBeTruthy();
    expect(screen.getByText(/Two-sided one-sample t-test/)).toBeTruthy();
    expect(screen.getByText(/p below 0.05 rejects a zero mean return/)).toBeTruthy();
  });

  it("shows the data validation warnings as a list, not as a raw field", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "data_validation",
      source: "yfinance",
      result: {
        n_total: 100,
        n_finite: 98,
        n_missing: 2,
        n_non_finite: 0,
        n_duplicate_dates: 0,
        dates_sorted: true,
        min_n: 30,
        short_sample: false,
        passed: false,
        warnings: ["2 missing value(s) are excluded from every statistic."],
      },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    const list = screen.getByRole("list", { name: "Data warnings" });
    expect(list.textContent).toContain("2 missing value(s) are excluded from every statistic.");
    expect(screen.getByText("98")).toBeTruthy();
  });

  it("labels the resampled statistic of a median bootstrap", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "bootstrap",
      source: "yfinance",
      result: { estimate: 0.0004, lower: -0.001, upper: 0.002, confidence: 0.95, n: 250, n_boot: 2000, method: "percentile bootstrap", statistic: "median" },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    expect(screen.getByText("Resampled statistic: median")).toBeTruthy();
    expect(screen.getByText(/resample the returns with replacement/)).toBeTruthy();
  });
});
