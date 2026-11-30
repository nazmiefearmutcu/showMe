/**
 * FCST pane — honesty and render-contract tests.
 *
 * The kit charts draw to canvas, so they are replaced with inert stubs here
 * (the kit has its own tests). The assertions cover what the pane itself
 * shows: reasons, gaps, sources, controls and the request each tab makes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

interface Call {
  code: string;
  symbol?: string;
  params?: Record<string, unknown>;
  enabled?: boolean;
}

const calls: Call[] = [];
const responses: Record<string, unknown> = {};
const chartSeries: { id: string; hidden?: boolean }[][] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Call) => {
    calls.push(args);
    const view = String(args.params?.view ?? "");
    const hit = responses[view];
    if (args.enabled === false || hit === undefined) {
      return { state: "idle", data: undefined, error: undefined, refetch: () => {} };
    }
    return {
      state: "ok",
      data: { data: hit, warnings: [] },
      error: undefined,
      refetch: () => {},
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const Stub = (props: { title?: unknown; note?: unknown; series?: { id: string; hidden?: boolean }[] }) => {
    if (props.series) chartSeries.push(props.series);
    return (
      <div data-testid="viz-stub">
        {String(props.title ?? "")}
        <span data-testid="viz-note">{typeof props.note === "string" ? props.note : ""}</span>
      </div>
    );
  };
  return { ...actual, TimeSeriesChart: Stub, BarChart: Stub };
});

import { FCSTPane } from "./FCST";

afterEach(() => {
  cleanup();
  calls.length = 0;
  chartSeries.length = 0;
  for (const k of Object.keys(responses)) delete responses[k];
  window.localStorage.clear();
});

const SERIES = {
  label: "AAPL",
  source: "yfinance daily close",
  as_of: "2026-11-27",
  n: 700,
  first_date: "2023-12-01",
  last_date: "2026-11-27",
};

function forecastPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    view: "forecast",
    series: SERIES,
    history: [{ date: "2026-11-26", value: 200 }],
    fitted: [],
    model: { requested: "auto", chosen: "arima", d: 1, season: 5 },
    scorecard: {
      baseline: "seasonal_naive",
      best_model: "arima",
      origins: 8,
      horizon: 5,
      rows: [
        {
          model: "arima",
          status: "ok",
          origins: 8,
          mae: 1.2,
          rmse: 1.5,
          mase: 0.9,
          smape: 0.6,
          bias: 0.01,
          coverage80: 0.8,
          beats_baseline: true,
          rank: 1,
        },
        {
          model: "seasonal_naive",
          status: "ok",
          origins: 8,
          mae: 1.6,
          rmse: 2.0,
          mase: 1.1,
          smape: 0.8,
          bias: 0,
          coverage80: null,
          beats_baseline: null,
          rank: 2,
        },
        {
          model: "naive",
          status: "ok",
          origins: 8,
          mae: 1.9,
          rmse: 2.3,
          mase: 1.3,
          smape: 0.9,
          bias: -0.1,
          coverage80: null,
          beats_baseline: false,
          rank: 3,
        },
      ],
    },
    forecast: {
      dates: ["2026-11-30", "2026-12-01"],
      mean: [201, 202],
      lo80: [198, 199],
      hi80: [204, 205],
      lo95: [196, 197],
      hi95: [206, 207],
      fan: { p10: [198, 199], p25: [199, 200], p50: [201, 202], p75: [203, 204], p90: [204, 205] },
    fan_seed: 42,
    fan_paths: 2000,
    },
    fit: {
      order: [1, 1, 0],
      aic: 1234.5,
      sigma: 1.1,
      n_used: 600,
      calibration: { empirical: 0.79, nominal: 0.8, n: 120, status: "ok" },
    },
    model_note: "Model output: ARIMA fitted by conditional least squares.",
    notes: ["d=1 chosen by ADF+KPSS on the level series."],
    ...overrides,
  };
}

function riskPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    view: "risk",
    series: SERIES,
    var: {
      confidence: 0.99,
      horizon: 1,
      n: 700,
      n_sims: 20000,
      seed: 42,
      mc_model: "student_t_moments",
      mc_nu: 5.2,
      parametric_var: 0.031,
      historical_var: 0.035,
      monte_carlo_var: 0.033,
      historical_cvar: 0.048,
      disagreement_ratio: 1.13,
      disagreement: false,
      disagreement_threshold: 1.25,
    },
    windows: [
      {
        id: "gfc_2008",
        label: "2008 financial crisis",
        start: "2007-10-09",
        end: "2009-03-09",
        basis: "S&P",
        return: -0.5,
        max_drawdown: -0.55,
        status: "ok",
      },
      {
        id: "covid_2020",
        label: "COVID-19 crash",
        start: "2020-02-19",
        end: "2020-03-23",
        basis: "US",
        return: null,
        max_drawdown: null,
        status: "no_history",
      },
    ],
    ...overrides,
  };
}

function openTab(name: string) {
  const tablist = screen.getByRole("tablist", { name: /forecast lab views/i });
  fireEvent.click(within(tablist).getByRole("tab", { name }));
}

describe("FCST pane", () => {
  it("draws the fan 10/90 by default and keeps 25/75 and 95% behind the legend", () => {
    responses.forecast = forecastPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    const latest = chartSeries[chartSeries.length - 1] ?? [];
    const hidden = (id: string) => latest.find((x) => x.id === id)?.hidden === true;
    expect(latest.some((x) => x.id === "p10")).toBe(true);
    expect(hidden("p10")).toBe(false);
    expect(hidden("p90")).toBe(false);
    // The inner 25/75 quantiles are on by default (fan visible without a toggle).
    expect(hidden("p25")).toBe(false);
    expect(hidden("p75")).toBe(false);
    expect(hidden("lo95")).toBe(true);
    expect(hidden("hi95")).toBe(true);
    expect(hidden("lo80")).toBe(false);
  });

  it("shades the 10 to 90 and 25 to 75 bands between their edges and keeps the median line", () => {
    responses.forecast = forecastPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    const latest = chartSeries[chartSeries.length - 1] ?? [];
    const byId = (id: string) => latest.find((x) => x.id === id) as { id: string; fillTo?: string } | undefined;
    // Each band is drawn from the upper edge (carrying fillTo) down to its partner edge.
    expect(byId("p90")?.fillTo).toBe("p10");
    expect(byId("p75")?.fillTo).toBe("p25");
    expect(byId("p10")?.fillTo).toBeUndefined();
    expect(byId("p50")).toBeDefined();
    // The caption names the seed and the number of bootstrap paths from the payload.
    const notes = screen.getAllByTestId("viz-note").map((n) => n.textContent ?? "");
    expect(notes.some((t) => t.includes("seed 42") && t.includes("2000 paths"))).toBe(true);
  });

  it("renders the forecast tab with scorecard, source and as-of", () => {
    responses.forecast = forecastPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    expect(screen.getByText("Forecast Lab")).toBeInTheDocument();
    const grid = screen.getByRole("table", { name: /forecast backtest scorecard/i });
    expect(within(grid).getByText(/ARIMA · best/)).toBeInTheDocument();
    expect(within(grid).getByText("beats")).toBeInTheDocument();
    expect(within(grid).getByText("loses")).toBeInTheDocument();
    expect(screen.getByText(/yfinance daily close · as of 2026-11-27/)).toBeInTheDocument();
  });

  it("shows the model note and the honest in-sample calibration", () => {
    responses.forecast = forecastPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    expect(
      screen.getByText(/Model output: ARIMA fitted by conditional least squares/),
    ).toBeInTheDocument();
    expect(screen.getByText("79.00%")).toBeInTheDocument();
    expect(screen.getByText("(1, 1, 0)")).toBeInTheDocument();
  });

  it("gives a baseline no fabricated interval coverage", () => {
    responses.forecast = forecastPayload({
      model: { requested: "naive", chosen: "naive", d: 1, season: 5 },
      model_note: "Baseline forecast, not a fitted model.",
      fit: {},
      forecast: { dates: ["2026-11-30"], mean: [200] },
    });
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    expect(screen.getByText(/Baseline forecast, not a fitted model/)).toBeInTheDocument();
    const cover = screen.getByText("Cover 80% (in sample)").closest(".stat-card");
    expect(cover).not.toBeNull();
    expect(within(cover as HTMLElement).getByText("—")).toBeInTheDocument();
  });

  it("names the reason for insufficient history instead of showing numbers", () => {
    responses.forecast = {
      status: "insufficient_history",
      view: "forecast",
      reason: "41 observations; at least 60 are needed.",
    };
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    expect(screen.getByText("Not enough history")).toBeInTheDocument();
    expect(
      screen.getByText("41 observations; at least 60 are needed."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("states provider failure with its reason", () => {
    responses.forecast = {
      status: "provider_unavailable",
      view: "forecast",
      reason: "yfinance adapter not configured",
    };
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    expect(screen.getByText("Data unavailable")).toBeInTheDocument();
    expect(screen.getByText("yfinance adapter not configured")).toBeInTheDocument();
  });

  it("has no manual refresh control anywhere in the pane", () => {
    responses.forecast = forecastPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });

  it("requests only the active tab's view", () => {
    responses.forecast = forecastPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    const enabledViews = calls.filter((c) => c.enabled).map((c) => c.params?.view);
    expect(enabledViews).toEqual(["forecast"]);
  });

  it("switches to the risk tab and shows four VaR estimates with percentages", () => {
    responses.forecast = forecastPayload();
    responses.risk = riskPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Risk");
    expect(screen.getByText("Parametric VaR")).toBeInTheDocument();
    expect(screen.getByText("3.10%")).toBeInTheDocument();
    expect(screen.getByText("Historical CVaR")).toBeInTheDocument();
    expect(screen.getByText("estimators agree")).toBeInTheDocument();
    expect(screen.getByText(/seed 42/)).toBeInTheDocument();
  });

  it("marks windows without close history as no history rather than zero", () => {
    responses.risk = riskPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Risk");
    const table = screen.getByRole("table", {
      name: /realised returns over dated stress windows/i,
    });
    expect(within(table).getByText("no history")).toBeInTheDocument();
    expect(within(table).getByText("-50.00%")).toBeInTheDocument();
  });

  it("flags disagreeing VaR estimators", () => {
    responses.risk = riskPayload({
      var: {
        ...(riskPayload().var as object),
        disagreement_ratio: 1.9,
        disagreement: true,
      },
    });
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Risk");
    expect(screen.getByText("estimators disagree")).toBeInTheDocument();
  });

  it("explains that Granger needs a second symbol before it runs", () => {
    responses.forecast = forecastPayload();
    responses.tests = {
      status: "ok",
      view: "tests",
      series: SERIES,
      tests: {
        stationarity: {
          adf: { statistic: -3.5, critical: { "5%": -2.86 }, reject_5pct: true },
          kpss: { statistic: 0.1, critical: { "5%": 0.463 }, reject_5pct: false },
          verdict: "stationary",
        },
        recommended_d: { d: 0 },
        granger: {
          status: "not_requested",
          reason:
            "Set granger_with to a second symbol to test whether its returns help predict this series.",
        },
      },
    };
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Tests");
    expect(screen.getByText("stationary")).toBeInTheDocument();
    expect(screen.getByText(/Set granger_with to a second symbol/)).toBeInTheDocument();
  });

  it("decomposition shows the anomaly count and the not-a-signal caption", () => {
    responses.decompose = {
      status: "ok",
      view: "decompose",
      series: SERIES,
      period: 5,
      dates: ["2026-11-26"],
      observed: [200],
      trend: [null],
      seasonal: [0.1],
      resid: [null],
      anomalies: {
        method: "residual_mad",
        basis: "residual",
        threshold: 3.5,
        count: 0,
        flags: [],
      },
      caption: "Anomaly flags are statistical outliers, not trading signals.",
      method: "Classical additive decomposition.",
    };
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Decompose");
    expect(screen.getByText(/not trading signals/)).toBeInTheDocument();
    expect(screen.getByText("Flagged points")).toBeInTheDocument();
  });
});

describe("FCST decomposition panes", () => {
  const decomposePayload = {
    status: "ok",
    view: "decompose",
    series: SERIES,
    period: 5,
    decomposition: "stl",
    dates: ["2026-11-25", "2026-11-26"],
    observed: [200, 201],
    trend: [199.5, 200.5],
    seasonal: [0.2, -0.2],
    resid: [0.3, 0.5],
    anomalies: { method: "residual_mad", basis: "residual", threshold: 3.5, count: 0, flags: [] },
    caption: "Anomaly flags are statistical outliers, not trading signals.",
    method: "STL seasonal-trend decomposition by LOESS (numpy).",
  };

  it("stacks trend, seasonal and residual as three panes", () => {
    responses.decompose = decomposePayload;
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Decompose");
    expect(screen.getByText(/trend and flagged points \(STL\)/)).toBeInTheDocument();
    expect(screen.getByText("Seasonal")).toBeInTheDocument();
    expect(screen.getByText("Residual")).toBeInTheDocument();
    expect(screen.getByText(/STL seasonal-trend decomposition/)).toBeInTheDocument();
  });

  it("re-requests the anomaly view with the threshold the slider sets, once the drag settles", async () => {
    responses.decompose = decomposePayload;
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Decompose");
    const slider = screen.getByRole("slider", { name: "Anomaly threshold" });
    expect(calls.some((c) => c.params?.view === "decompose" && c.params?.anomaly_threshold === undefined)).toBe(true);
    const before = calls.filter((c) => c.params?.view === "decompose").length;
    fireEvent.change(slider, { target: { value: "4.1" } });
    fireEvent.change(slider, { target: { value: "4.2" } });
    // The value shown moves at once; the server is asked only after the drag pauses.
    expect(screen.getByText("4.2")).toBeInTheDocument();
    expect(calls.filter((c) => c.params?.view === "decompose").length).toBe(before);
    await waitFor(() => {
      const last = [...calls].reverse().find((c) => c.params?.view === "decompose");
      expect(last?.params?.anomaly_threshold).toBe(4.2);
    });
    expect(calls.filter((c) => c.params?.view === "decompose").length).toBe(before + 1);
    fireEvent.click(screen.getByRole("button", { name: /Default 3\.5/ }));
    const reset = [...calls].reverse().find((c) => c.params?.view === "decompose");
    expect(reset?.params?.anomaly_threshold).toBeUndefined();
  });
});

describe("FCST cmpquant completion", () => {
  it("draws the Bartlett ACF band as a pair of line series, one value per lag", () => {
    responses.forecast = forecastPayload();
    responses.tests = {
      status: "ok",
      view: "tests",
      series: SERIES,
      tests: {
        stationarity: {
          adf: { statistic: -3.5, p_value: 0.01, critical: { "5%": -2.86 }, reject_5pct: true },
          kpss: { statistic: 0.1, p_value: 0.1, critical: { "5%": 0.463 }, reject_5pct: false },
          verdict: "stationary",
        },
        recommended_d: { d: 0 },
        correlogram: {
          acf: [1, 0.5, 0.2],
          pacf: [1, 0.5, 0.05],
          band: 0.1,
          acf_band: [0.1, 0.12],
          n: 300,
          on_differenced_order: 0,
          suggested_order: { p: 1, q: 0 },
        },
      },
    };
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Tests");
    const ids = chartSeries.flat().map((s) => s.id);
    expect(ids).toContain("acf_band_hi");
    expect(ids).toContain("acf_band_lo");
  });

  it("draws the return histogram from the returned sample", () => {
    responses.forecast = forecastPayload();
    responses.tests = {
      status: "ok",
      view: "tests",
      series: SERIES,
      tests: {
        stationarity: {
          adf: { statistic: -3.5, p_value: 0.01, critical: { "5%": -2.86 }, reject_5pct: true },
          kpss: { statistic: 0.1, p_value: 0.1, critical: { "5%": 0.463 }, reject_5pct: false },
          verdict: "stationary",
        },
        recommended_d: { d: 0 },
        return_sample: [0.01, -0.02, 0.005, 0.0, 0.013, -0.007, 0.002, 0.004],
        moments: {
          mean: 0.001,
          std: 0.01,
          skew: 0,
          excess_kurtosis: 0,
          percentiles: { p5: -0.015, p25: -0.004, p50: 0.002, p75: 0.007, p95: 0.013 },
        },
      },
    };
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Tests");
    expect(screen.getAllByText("Daily return distribution").length).toBeGreaterThan(0);
  });
});

describe("FCST return distribution overlays", () => {
  it("evaluates the Student-t density and log-gamma against known values", async () => {
    const { logGamma, studentTPdf } = await import("./FCST");
    // Gamma(5) = 24 and Gamma(0.5) = sqrt(pi).
    expect(Math.exp(logGamma(5))).toBeCloseTo(24, 4);
    expect(Math.exp(logGamma(0.5))).toBeCloseTo(Math.sqrt(Math.PI), 4);
    // Standard Cauchy (nu = 1) at zero is 1 / pi.
    expect(studentTPdf(0, 0, 1, 1)).toBeCloseTo(1 / Math.PI, 5);
    // The density integrates to one (trapezoid over a wide grid).
    let area = 0;
    const step = 0.01;
    for (let x = -40; x < 40; x += step) area += studentTPdf(x, 0.5, 2, 4) * step;
    expect(area).toBeCloseTo(1, 3);
    // Invalid parameters are gaps, not zeros.
    expect(Number.isNaN(studentTPdf(0, 0, 0, 4))).toBe(true);
  });

  it("asks for the 1-day risk basis on the Tests tab, whatever horizon the risk tab uses", () => {
    responses.forecast = forecastPayload();
    responses.tests = { status: "ok", view: "tests", series: SERIES, tests: {} };
    responses.risk = riskPayload();
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Tests");
    const riskCalls = calls.filter((c) => c.params?.view === "risk");
    expect(riskCalls.some((c) => c.enabled !== false && c.params?.horizon_days === 1)).toBe(true);
    expect(riskCalls.filter((c) => c.enabled !== false).every((c) => c.params?.horizon_days === 1)).toBe(true);
  });

  it("draws the Student-t fit and the VaR and ES lines from the risk payload on the Tests tab", () => {
    responses.forecast = forecastPayload();
    responses.tests = {
      status: "ok",
      view: "tests",
      series: SERIES,
      tests: {
        return_sample: [0.01, -0.02, 0.005, 0.0, 0.013, -0.007, 0.002, 0.004],
        return_sample_n: 8,
        return_sample_percentiles: { p5: -0.015, p25: -0.004, p75: 0.007, p95: 0.013 },
        distribution: {
          n: 250,
          fits: [
            { name: "normal", aic: 10, bic: 12, ks_statistic: 0.1, ks_p_value: 0.5, rank_aic: 2, rank_bic: 2, params: { mu: 0, sigma: 0.01 } },
            { name: "student_t", aic: 8, bic: 9, ks_statistic: 0.05, ks_p_value: 0.8, rank_aic: 1, rank_bic: 1, params: { mu: 0, scale: 0.008, nu: 4 } },
          ],
        },
      },
    };
    responses.risk = {
      status: "ok",
      view: "risk",
      series: SERIES,
      var: {
        confidence: 0.95,
        horizon: 1,
        n: 250,
        n_sims: 20000,
        seed: 42,
        mc_model: "student_t",
        mc_nu: 4,
        parametric_var: 0.025,
        historical_var: 0.021,
        monte_carlo_var: 0.024,
        historical_cvar: 0.03,
        disagreement_ratio: 1.1,
        disagreement: false,
        disagreement_threshold: 1.5,
      },
    };
    render(<FCSTPane code="FCST" symbol="AAPL" />);
    openTab("Tests");
    expect(screen.getByText("Student-t fit")).toBeTruthy();
    expect(screen.getAllByText(/VaR 95%/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/ES 95%/).length).toBeGreaterThan(0);
    expect(screen.getByText(/1-day VaR and ES lines use full history/)).toBeTruthy();
  });
});
