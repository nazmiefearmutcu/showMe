import { describe, expect, it } from "vitest";
import {
  EM_DASH,
  fmtPct,
  fmtRatio,
  kpiCards,
  ledgerColumns,
  monthMatrix,
  normalizeReport,
  nullSummary,
  parseTs,
  toChartPoints,
} from "./report-model";

const STRA_OK = {
  status: "ok",
  spec_id: "s1",
  symbol: "AAPL",
  interval: "1d",
  source: "yahoo",
  as_of: "2026-06-01T00:00:00+00:00",
  bars: 260,
  first_bar: "2025-01-01 00:00:00+00:00",
  last_bar: "2025-12-31 00:00:00+00:00",
  assumptions: { fee_bps_per_side: 8, slippage_bps: 0, fill_model: "next bar open" },
  metrics: {
    observations: 200,
    sample_sufficient: true,
    total_return: 0.12,
    cagr: 0.11,
    volatility: 0.18,
    sharpe: 0.9,
    sortino: null,
    calmar: 1.2,
    max_drawdown: -0.09,
    ulcer_index: 2.5,
    omega: 1.3,
    var95: -0.02,
    var99: -0.03,
    cvar95: -0.025,
    cvar99: -0.035,
    skewness: -0.1,
    kurtosis: 0.4,
    win_rate: 0.6,
    profit_factor: null,
    expectancy: 0.01,
    tail_ratio: 1.1,
    trade_count: 5,
    exposure: 0.4,
    turnover: 2.2,
    final_equity: 11200,
    trade_basis: "closed trades, net of fees and funding",
  },
  equity_curve: [
    { ts: "2025-01-01 00:00:00+00:00", equity: 10000 },
    { ts: "2025-01-02 00:00:00+00:00", equity: 10100 },
    { ts: "not-a-date", equity: 10200 },
  ],
  drawdown_curve: [{ ts: "2025-01-02 00:00:00+00:00", drawdown: -0.01 }],
  drawdown_episodes: [
    {
      peak: "2025-01-02",
      trough: "2025-01-05",
      recovery: null,
      depth: -0.05,
      bars_to_trough: 3,
      bars_to_recovery: null,
      bars_total: 9,
      recovered: false,
    },
  ],
  monthly_returns: {
    status: "ok",
    reason: null,
    period_total: 0.12,
    rows: [
      {
        year: 2025,
        months: [0.01, null, 0.03, null, null, null, null, null, null, null, null, null],
        year_total: 0.04,
      },
    ],
  },
  rolling: {
    status: "ok",
    window: 63,
    reason: null,
    points: [{ t: "2025-03-05", sharpe: 1.1, volatility: 0.2, drawdown: -0.01 }],
  },
  benchmark: {
    symbol: "SPY",
    status: "unavailable",
    reason: "SPY fetch failed: RuntimeError",
  },
  null_baseline: {
    status: "ok",
    runs: 200,
    seed: 20260101,
    samples: 200,
    percentile: 91.5,
    p_value: 0.0548,
    strategy_sharpe: 0.9,
    random_sharpes: [0.1, -0.2, 0.4],
  },
  trades: [
    {
      entry_time: "a",
      exit_time: "b",
      side: "long",
      net_pnl: 12.5,
      gross_pnl: 13,
      commission_paid: 0.5,
      funding_paid: 0,
      qty: 1,
      entry_price: 100,
      exit_price: 112.5,
    },
  ],
  trade_ledger: { total: 5, truncated: false, cap: 5000 },
  provenance: {
    source: "OHLCV provider",
    interval: "1d",
    bars: 260,
    costs: { fee_bps: 8, allow_short: true },
  },
  methodology_analytics: "Metrics use the stitched curve.",
};

describe("normalizeReport", () => {
  it("reads the STRA backtest shape", () => {
    const r = normalizeReport(STRA_OK);
    expect(r.status).toBe("ok");
    expect(r.metrics?.sharpe).toBe(0.9);
    // The unparsable timestamp is kept in the model and dropped by the chart mapper.
    expect(r.equity).toHaveLength(3);
    expect(toChartPoints(r.equity)).toHaveLength(2);
    expect(r.trades).toHaveLength(1);
    expect(r.tradesTotal).toBe(5);
    expect(r.costs).toContain("8 bps");
  });

  it("reads the BTFW shape, using the stitched OOS curve", () => {
    const btfw = {
      status: "ok",
      symbol: "AAPL",
      oos_equity_curve: [
        { ts: "2025-01-01", equity: 10000 },
        { ts: "2025-01-02", equity: 10050 },
      ],
      metrics: { observations: 1, sample_sufficient: false, sharpe: null },
      trade_ledger: { total: 2000, truncated: true, cap: 5000 },
      trades: [
        { ts: "2025-01-02", fold: 0, from: 0, to: 1, price: 100, notional: 1000, fee: 0.8 },
      ],
    };
    const r = normalizeReport(btfw);
    expect(r.equity.map((p) => p.value)).toEqual([10000, 10050]);
    expect(r.tradesTruncated).toBe(true);
    expect(r.tradesTotal).toBe(2000);
    expect(r.metrics?.sample_sufficient).toBe(false);
  });

  it("carries no metrics or curve for a non-ok status and keeps the reason", () => {
    const r = normalizeReport({
      status: "no_data",
      reason: "yahoo fetch failed: offline",
      metrics: { sharpe: 3 },
      equity_curve: [{ ts: "2025-01-01", equity: 1 }],
    });
    expect(r.metrics).toBeNull();
    expect(r.equity).toEqual([]);
    expect(r.reason).toBe("yahoo fetch failed: offline");
  });

  it("turns non-finite numbers into gaps, never zero", () => {
    const r = normalizeReport({
      ...STRA_OK,
      metrics: { ...STRA_OK.metrics, sharpe: "NaN", cagr: Number.POSITIVE_INFINITY },
    });
    expect(r.metrics?.sharpe).toBeNull();
    expect(r.metrics?.cagr).toBeNull();
  });

  it("tolerates a missing object gracefully", () => {
    const r = normalizeReport(null);
    expect(r.status).toBe("unknown");
    expect(r.trades).toEqual([]);
    expect(r.monthly.rows).toEqual([]);
    expect(r.nullBaseline.samples).toBe(0);
  });
});

describe("parseTs and chart points", () => {
  it("parses backend timestamps with a space separator", () => {
    expect(parseTs("2025-01-02 00:00:00+00:00")).toBe(
      Date.parse("2025-01-02T00:00:00+00:00"),
    );
    expect(parseTs("2025-01-02")).toBe(Date.parse("2025-01-02"));
    expect(parseTs("nope")).toBeNull();
  });

  it("drops points whose time cannot be parsed instead of plotting them at zero", () => {
    const pts = toChartPoints([
      { ts: "2025-01-01 00:00:00+00:00", value: 1 },
      { ts: "not-a-date", value: 2 },
    ]);
    expect(pts).toHaveLength(1);
    expect(pts[0].t).toBe(Date.parse("2025-01-01T00:00:00+00:00"));
  });
});

describe("formatting gaps", () => {
  it("renders null as an em dash, never 0", () => {
    expect(fmtPct(null)).toBe(EM_DASH);
    expect(fmtRatio(null)).toBe(EM_DASH);
    expect(fmtPct(0.1234)).toBe("+12.34%");
    expect(fmtPct(-0.05, 1)).toBe("-5.0%");
    expect(fmtRatio(1.236)).toBe("1.24");
  });

  it("KPI cards keep a withheld value as a dash with a caption", () => {
    const r = normalizeReport({
      ...STRA_OK,
      metrics: { ...STRA_OK.metrics, sample_sufficient: false, sharpe: null },
    });
    const sharpe = kpiCards(r.metrics).find((c) => c.key === "sharpe");
    expect(sharpe?.value).toBe(EM_DASH);
    expect(sharpe?.caption).toBe("sample below 30 bars");
    const pf = kpiCards(normalizeReport(STRA_OK).metrics).find(
      (c) => c.key === "profit_factor",
    );
    expect(pf?.value).toBe(EM_DASH);
    expect(pf?.caption).toMatch(/no losing trade/);
  });

  it("shows skewness and excess kurtosis on the risk group", () => {
    const keys = kpiCards(normalizeReport(STRA_OK).metrics)
      .filter((c) => c.group === "Risk")
      .map((c) => c.key);
    expect(keys).toContain("skewness");
    expect(keys).toContain("kurtosis");
  });

  it("returns no cards without metrics", () => {
    expect(kpiCards(null)).toEqual([]);
  });
});

describe("layout helpers", () => {
  it("builds a year by month matrix with blank months and a Year column", () => {
    const r = normalizeReport(STRA_OK);
    const m = monthMatrix(r.monthly);
    expect(m.rows).toEqual(["2025"]);
    expect(m.cols).toHaveLength(13);
    expect(m.cols[12]).toBe("Year");
    expect(m.values[0][1]).toBeNull();
    expect(m.values[0][12]).toBe(0.04);
  });

  it("chooses ledger columns by the row the backend produced", () => {
    expect(ledgerColumns([{ net_pnl: 1 }]).some((c) => c.key === "net_pnl")).toBe(true);
    expect(ledgerColumns([{ ts: "x", fold: 0 }]).some((c) => c.key === "fold")).toBe(true);
  });

  it("summarises the null baseline in words with the percentile", () => {
    const r = normalizeReport(STRA_OK);
    expect(nullSummary(r.nullBaseline)).toBe(
      "Strategy Sharpe beats 91.5% of 200 random runs, empirical p 0.055",
    );
    expect(
      nullSummary(
        normalizeReport({
          null_baseline: { status: "insufficient", reason: "too few bars" },
        }).nullBaseline,
      ),
    ).toBe("too few bars");
  });
});

describe("KPI tone and monthly matrix guards", () => {
  it("colours a drawdown or VaR loss negative, never positive", () => {
    const r = normalizeReport(STRA_OK);
    const cards = kpiCards(r.metrics);
    const dd = cards.find((c) => c.key === "max_drawdown");
    const var95 = cards.find((c) => c.key === "var95");
    const sharpe = cards.find((c) => c.key === "sharpe");
    expect(dd?.tone).toBe("negative");
    expect(var95?.tone).toBe("negative");
    expect(sharpe?.tone).toBe("positive");
  });

  it("keeps a missing drawdown neutral rather than negative", () => {
    const r = normalizeReport({
      ...STRA_OK,
      metrics: { ...STRA_OK.metrics, max_drawdown: null },
    });
    expect(kpiCards(r.metrics).find((c) => c.key === "max_drawdown")?.tone).toBe(
      "neutral",
    );
  });

  it("drops a monthly row that has no year instead of placing it in year 0", () => {
    const r = normalizeReport({
      ...STRA_OK,
      monthly_returns: {
        status: "ok",
        rows: [
          { months: [0.1, null, null, null, null, null, null, null, null, null, null, null], year_total: 0.1 },
          { year: 2024, months: [0.02, null, null, null, null, null, null, null, null, null, null, null], year_total: 0.02 },
        ],
        period_total: 0.12,
      },
    });
    expect(r.monthly.rows.map((row) => row.year)).toEqual([2024]);
  });
});
