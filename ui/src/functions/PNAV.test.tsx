/**
 * PNAV pane and view-model pins.
 *
 *  - Model: period windows, gap-preserving rebasing, NAV / TWR / benchmark series,
 *    rolling volatility in percent, business-day fan axis, VaR / CVaR reference lines.
 *  - Pane: explicit empty / provider / history states, the tabbed sections, gaps
 *    surfaced as gaps, and the Monte Carlo labelled as a simulation.
 *
 * The chart engine draws on canvas, so the viz components are stubbed to
 * testid placeholders; useFunction is mocked to drive each state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  addBusinessDays,
  fanSeries,
  isoToMs,
  overviewSeries,
  periodStart,
  rebase100,
  riskRefLines,
  rollingSeries,
  windowPoints,
  type PnavPoint,
  type PnavReport,
} from "./pnav-model";

const mockFn = vi.hoisted(() => ({
  state: "ok" as "idle" | "loading" | "ok" | "error" | "refreshing",
  data: undefined as { data: unknown } | undefined,
  error: null as Error | null,
  refetch: () => {},
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: mockFn.refetch,
  }),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    TimeSeriesChart: (p: { testId?: string; series: { id: string }[]; note?: string }) => (
      <div
        data-testid={p.testId ?? "ts-chart"}
        data-series={p.series.map((s) => s.id).join(",")}
      >
        {p.note}
      </div>
    ),
    Heatmap: (p: { testId?: string; rows: string[] }) => (
      <div data-testid={p.testId ?? "heatmap"} data-rows={p.rows.length} />
    ),
    Histogram: (p: { testId?: string; values: number[] }) => (
      <div data-testid={p.testId ?? "histogram"} data-n={p.values.length} />
    ),
  };
});

import { PNAVPane } from "./PNAV";

function point(d: string, over: Partial<PnavPoint> = {}): PnavPoint {
  return { d, nav: 1000, twr: 100, bench: 100, cost: 800, dd: 0, ...over };
}

function okReport(over: Partial<PnavReport> = {}): PnavReport {
  const points = [
    point("2024-01-02", { nav: 1000, twr: 100, bench: 100, cost: 800 }),
    point("2024-01-03", { nav: 1050, twr: 105, bench: 102, cost: 800 }),
    point("2024-01-04", { nav: null, twr: null, bench: 101, cost: 800, dd: null }),
    point("2024-01-05", { nav: 1020, twr: 102, bench: 103, cost: 800, dd: -0.03 }),
  ];
  return {
    status: "ok",
    as_of: "2024-01-05",
    benchmark: "SPY",
    first_trade: "2024-01-02",
    ledger: { trades: 2, buys: 2, sells: 0, symbols: ["AAA"], accounts: ["main"] },
    method: "Daily time-weighted return.",
    gaps: { dates: ["2024-01-04"], gap_days: 1, missing_symbols: [], unreturned_days: 0 },
    warnings: ["1 day(s) with a held symbol but no price; NAV and returns are null there."],
    series: { points, basis: "NAV at market value" },
    kpis: {
      nav_last: 1020,
      cost_basis_last: 800,
      unrealized_vs_cost: 220,
      twr_total: 0.02,
      cagr: null,
      vol_annual: 0.12,
      sharpe: 0.9,
      max_drawdown: -0.03,
      current_drawdown: -0.03,
    },
    drawdowns: {
      current: -0.03,
      max: -0.03,
      periods: [
        {
          peak: "2024-01-03",
          trough: "2024-01-05",
          recovery: null,
          depth: -0.03,
          days_to_trough: 2,
          days_to_recover: null,
          length_days: 2,
          open: true,
        },
      ],
    },
    periods: [
      {
        label: "Since first trade",
        start: "2024-01-02",
        end: "2024-01-05",
        portfolio: 0.02,
        benchmark: 0.03,
        excess: -0.01,
        note: null,
      },
      {
        label: "1M",
        start: "2023-12-06",
        end: "2024-01-05",
        portfolio: null,
        benchmark: null,
        excess: null,
        note: "ledger starts 2024-01-02",
      },
    ],
    returns: {
      monthly: [{ month: "2024-01", return: 0.02 }],
      annual: [{ year: 2024, return: 0.02 }],
    },
    stats: { n: 3, insufficient: true },
    ratios: { n: 3, insufficient: true },
    distribution: {
      n: 30,
      insufficient: false,
      values: Array.from({ length: 30 }, (_, i) => (i - 15) / 1000),
      var95_historical: 0.012,
      cvar95_historical: 0.015,
    },
    rolling: {
      windows: [63, 126, 252],
      points: [{ d: "2024-01-03", vol_63: 0.11, sharpe_63: 0.5, beta_63: 1.1 }],
    },
    relative: { n_aligned: 3, insufficient: true },
    monte_carlo: {
      is_simulation: true,
      paths: 1000,
      horizon: 3,
      seed: 42,
      method: "Bootstrap",
      fan: [
        { step: 1, p5: 0.99, p50: 1.001, p95: 1.01 },
        { step: 2, p5: 0.98, p50: 1.002, p95: 1.02 },
        { step: 3, p5: 0.97, p50: 1.003, p95: 1.03 },
      ],
      prob_loss: 0.4,
      terminal_p5: 0.97,
      terminal_p50: 1.003,
      terminal_p95: 1.03,
      median_max_drawdown: -0.02,
    },
    correlation: {
      symbols: ["AAA", "BBB"],
      matrix: [
        [1, 0.4],
        [0.4, 1],
      ],
      weighted_avg: 0.4,
      most: { a: "AAA", b: "BBB", r: 0.4 },
      least: { a: "AAA", b: "BBB", r: 0.4 },
      n_obs: 80,
      min_obs: 60,
    },
    ...over,
  };
}

function setPayload(report: PnavReport | undefined, state: typeof mockFn.state = "ok") {
  mockFn.state = state;
  mockFn.data = report === undefined ? undefined : { data: report };
  mockFn.error = null;
}

beforeEach(() => {
  localStorage.clear();
  mockFn.refetch = () => {};
});

afterEach(() => {
  cleanup();
});

describe("pnav-model", () => {
  it("converts ISO dates to UTC epoch ms", () => {
    expect(isoToMs("2024-01-02")).toBe(Date.UTC(2024, 0, 2));
  });

  it("computes period windows from the last point, and YTD from Jan 1", () => {
    expect(periodStart("MAX", "2024-06-10")).toBeNull();
    expect(periodStart("YTD", "2024-06-10")).toBe("2024-01-01");
    expect(periodStart("1M", "2024-03-31")).toBe("2024-03-01");
  });

  it("keeps gap rows inside a window so breaks stay visible", () => {
    // 1M ending 2024-03-01 starts 2024-01-31, so the January point is outside the window.
    const pts = [
      point("2024-01-02"),
      point("2024-02-22", { nav: null, twr: null }),
      point("2024-03-01"),
    ];
    const win = windowPoints(pts, "1M");
    expect(win.map((p) => p.d)).toEqual(["2024-02-22", "2024-03-01"]);
    expect(win[0].twr).toBeNull();
  });

  it("anchors the benchmark to the portfolio's TWR at the window start in TWR view", () => {
    const pts = [
      point("2024-02-01", { twr: 143, bench: 100 }),
      point("2024-02-02", { twr: 150, bench: 110 }),
    ];
    const twr = overviewSeries(pts, {
      view: "twr",
      showBenchmark: true,
      benchmarkLabel: "SPY",
    });
    const bench = twr.find((s) => s.id === "bench")!;
    expect(bench.points[0].v).toBeCloseTo(143, 10);
    expect(bench.points[1].v).toBeCloseTo(143 * 1.1, 10);
    const rebased = overviewSeries(pts, {
      view: "rebased",
      showBenchmark: true,
      benchmarkLabel: "SPY",
    });
    expect(rebased.find((s) => s.id === "bench")!.points[0].v).toBeCloseTo(100, 10);
  });

  it("rebases to 100 at the first finite value and leaves gaps null", () => {
    expect(rebase100([null, 50, 60, null, 75])).toEqual([null, 100, 120, null, 150]);
    expect(rebase100([null, null])).toEqual([null, null]);
  });

  it("builds a cost-basis dashed line in NAV view and a benchmark overlay in TWR view", () => {
    const pts = okReport().series!.points;
    const nav = overviewSeries(pts, {
      view: "nav",
      showBenchmark: true,
      benchmarkLabel: "SPY",
    });
    expect(nav.map((s) => s.id)).toEqual(["nav", "cost"]);
    expect(nav[1].dashed).toBe(true);
    const twr = overviewSeries(pts, {
      view: "twr",
      showBenchmark: true,
      benchmarkLabel: "SPY",
    });
    expect(twr.map((s) => s.id)).toEqual(["twr", "bench"]);
    expect(twr[0].points[2].v).toBeNull();
  });

  it("plots rolling volatility in percent points and leaves Sharpe unscaled", () => {
    const rows = [{ d: "2024-01-03", vol_63: 0.11, sharpe_63: 0.5 }];
    const vol = rollingSeries(rows, "vol", [63]);
    expect(vol[0].points[0].v).toBeCloseTo(11, 10);
    const sharpe = rollingSeries(rows, "sharpe", [63]);
    expect(sharpe[0].points[0].v).toBe(0.5);
  });

  it("steps a fan axis over business days only", () => {
    expect(addBusinessDays("2024-01-05", 1)).toBe("2024-01-08");
    expect(addBusinessDays("2024-01-05", 5)).toBe("2024-01-12");
    const fan = fanSeries(
      [
        { step: 1, p5: 0.9, p50: 1, p95: 1.1 },
        { step: 2, p5: 0.8, p50: 1, p95: 1.2 },
      ],
      "2024-01-05",
    );
    expect(fan.map((s) => s.id)).toEqual(["p95", "p50", "p5"]);
    expect(fan[1].points[0].t).toBe(Date.UTC(2024, 0, 8));
  });

  it("draws VaR and CVaR as negative reference returns, and drops missing ones", () => {
    const lines = riskRefLines(0.012, 0.015);
    expect(lines.map((l) => l.value)).toEqual([-0.012, -0.015]);
    expect(riskRefLines(null, undefined)).toEqual([]);
  });
});

describe("PNAVPane", () => {
  it("shows the loading skeleton and no tabs while the request is in flight", () => {
    setPayload(undefined, "loading");
    render(<PNAVPane code="PNAV" />);
    expect(screen.queryByRole("tablist", { name: "PNAV sections" })).toBeNull();
  });

  it("announces a request error with a retry", () => {
    setPayload(undefined, "error");
    mockFn.error = new Error("sidecar down");
    render(<PNAVPane code="PNAV" />);
    expect(screen.getByText("sidecar down")).toBeTruthy();
  });

  it("names the empty ledger instead of drawing a flat line", () => {
    setPayload({
      status: "empty_ledger",
      as_of: "2024-01-05",
      benchmark: "SPY",
      reason: "The tax-lot ledger has no buys or sells, so no NAV can be built.",
      gaps: { dates: [], gap_days: 0, missing_symbols: [], unreturned_days: 0 },
    });
    render(<PNAVPane code="PNAV" />);
    expect(screen.getByText("No ledger yet")).toBeTruthy();
    expect(screen.getByText(/no buys or sells/)).toBeTruthy();
    expect(screen.queryByTestId("pnav-overview-chart")).toBeNull();
  });

  it("names the unavailable price provider", () => {
    setPayload({
      status: "provider_unavailable",
      as_of: "2024-01-05",
      benchmark: "SPY",
      reason: "yfinance adapter is not configured; PNAV cannot price the ledger.",
    });
    render(<PNAVPane code="PNAV" />);
    expect(screen.getByText("Prices unavailable")).toBeTruthy();
    expect(screen.getByText(/yfinance adapter/)).toBeTruthy();
  });

  it("renders the six sections and the overview chart with a gap warning", () => {
    setPayload(okReport());
    render(<PNAVPane code="PNAV" />);
    const tabs = screen.getByRole("tablist", { name: "PNAV sections" });
    for (const label of [
      "Overview",
      "Drawdowns",
      "Returns",
      "Risk",
      "Correlation",
      "Monte Carlo",
    ]) {
      expect(within(tabs).getByRole("tab", { name: label })).toBeTruthy();
    }
    expect(screen.getByTestId("pnav-overview-chart")).toBeTruthy();
    expect(screen.getByText(/1 gap day/)).toBeTruthy();
    expect(screen.getAllByText(/Local tax-lot ledger/).length).toBeGreaterThan(0);
  });

  it("switches to Drawdowns and lists the worst periods with an open episode", () => {
    setPayload(okReport());
    render(<PNAVPane code="PNAV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Drawdowns" }));
    expect(screen.getByTestId("pnav-drawdown-chart")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Worst drawdown periods" });
    expect(within(table).getByText("open")).toBeTruthy();
  });

  it("shows the benchmark period comparison with no invented number for an uncovered window", () => {
    setPayload(okReport());
    render(<PNAVPane code="PNAV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Returns" }));
    expect(screen.getByTestId("pnav-monthly-heatmap")).toBeTruthy();
    const table = screen.getByRole("table", {
      name: "Portfolio against benchmark over standard periods",
    });
    expect(within(table).getByText("ledger starts 2024-01-02")).toBeTruthy();
  });

  it("labels the Monte Carlo as a simulation and shows its seed", () => {
    setPayload(okReport());
    render(<PNAVPane code="PNAV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Monte Carlo" }));
    expect(screen.getByRole("note").textContent).toMatch(
      /Simulation of future outcomes, not history/,
    );
    expect(screen.getByRole("note").textContent).toMatch(/Seed 42/);
    expect(screen.getByTestId("pnav-montecarlo-chart")).toBeTruthy();
  });

  it("says why correlation is unavailable with fewer than two holdings", () => {
    setPayload(
      okReport({
        correlation: {
          symbols: ["AAA"],
          matrix: [[1]],
          weighted_avg: null,
          most: null,
          least: null,
          n_obs: 0,
          min_obs: 60,
        },
      }),
    );
    render(<PNAVPane code="PNAV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Correlation" }));
    expect(screen.getByText("Not enough holdings")).toBeTruthy();
  });

  it("keeps the Risk tab's histogram and ratio table on the payload", () => {
    setPayload(okReport());
    render(<PNAVPane code="PNAV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Risk" }));
    expect(screen.getByTestId("pnav-return-histogram").getAttribute("data-n")).toBe("30");
    expect(
      screen.getByRole("table", { name: "Ratios, distribution and relative risk" }),
    ).toBeTruthy();
  });
});
