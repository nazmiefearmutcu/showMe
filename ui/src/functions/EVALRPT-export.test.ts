import { describe, expect, it } from "vitest";
import { evalCsv, evalCsvRows, evalHtml, escapeHtml } from "./EVALRPT-export";
import type { EvalPayload } from "./EVALRPT-model";

const payload: EvalPayload = {
  status: "ok",
  as_of: "2026-11-29T00:00:00+00:00",
  source: "yfinance",
  cover: {
    data_source: "yfinance daily OHLCV (keyless)",
    date_range: { start: "2025-01-02", end: "2026-11-28", bars: 480 },
    costs: { cost_bps: 10, model: "flat" },
    sample_size: { symbols: 6, symbols_missing: [], scored_pairs: 1200, method: "pairs" },
    parameters: {
      expression: "close / delay(close, 20) - 1",
      forward_bars: 5,
      quantiles: 5,
      oos_fraction: 0.3,
      interval: "1d",
    },
  },
  sections: [
    {
      id: "ic",
      title: "Rank IC",
      status: "ok",
      metrics: [
        {
          name: "mean_ic",
          label: "Mean rank IC",
          value: 0.042,
          n: 120,
          method: "Spearman per date",
          ci95: [0.01, 0.07],
        },
        { name: "ic_ir", label: "IC IR", value: null, n: 120, method: "mean over sd" },
      ],
    },
  ],
  skipped: [{ id: "oos", title: "Holdout IC", reason: "Needs <5 dates & more." }],
};

describe("EVALRPT export", () => {
  it("writes one CSV row per metric with method and n, and one per skipped section", () => {
    const rows = evalCsvRows(payload);
    expect(rows[0]).toEqual([
      "Rank IC",
      "Mean rank IC",
      0.042,
      120,
      "Spearman per date",
      0.01,
      0.07,
    ]);
    expect(rows[1][2]).toBeNull();
    expect(rows[2]).toEqual([
      "Holdout IC",
      "skipped",
      null,
      null,
      "Needs <5 dates & more.",
      null,
      null,
    ]);
  });

  it("carries the source, as-of and cover in the CSV provenance lines", () => {
    const csv = evalCsv(payload);
    expect(csv).toContain("# source: yfinance");
    expect(csv).toContain("# as_of: 2026-11-29T00:00:00+00:00");
    expect(csv).toContain("10 bps per unit of notional traded");
    expect(csv).toContain("section,metric,value,n,method,ci95_low,ci95_high");
  });

  it("writes the HTML cover, every computed section and the skipped reasons, escaped", () => {
    const html = evalHtml(payload);
    expect(html).toContain("<title>Evaluation report</title>");
    expect(html).toContain("yfinance daily OHLCV (keyless)");
    expect(html).toContain("Mean rank IC");
    expect(html).toContain("Spearman per date");
    expect(html).toContain("Skipped sections");
    expect(html).toContain("Needs &lt;5 dates &amp; more.");
    expect(html).not.toContain("Needs <5 dates");
  });

  it("writes the top-minus-bottom t-statistic as its own CSV row", () => {
    const withSpread: EvalPayload = {
      ...payload,
      sections: [
        {
          id: "quantiles",
          title: "Factor quantiles",
          status: "ok",
          metrics: [
            {
              name: "quantile_spread",
              label: "Top minus bottom Q5",
              value: 0.012,
              n: 80,
              method: "Per date spread, averaged.",
              ci95: [0.004, 0.02],
              t_stat: 2.7,
            },
            {
              name: "monotonicity",
              label: "Bucket monotonicity (Spearman)",
              value: null,
              n: 5,
              method: "Spearman over bucket means.",
            },
          ],
        },
      ],
      skipped: [],
    };
    const rows = evalCsvRows(withSpread);
    expect(rows).toContainEqual([
      "Factor quantiles",
      "Top minus bottom Q5, t-statistic",
      2.7,
      80,
      expect.stringContaining("t-statistic of the mean"),
      null,
      null,
    ]);
    // A null t-statistic adds no row and is never written as zero.
    expect(rows.filter((r) => String(r[1]).includes("t-statistic"))).toHaveLength(1);
    expect(rows.find((r) => r[1] === "Bucket monotonicity (Spearman)")?.[2]).toBeNull();
  });

  it("states the OOS measure and that it is not the walk-forward backtest, in CSV and HTML", () => {
    const withOos: EvalPayload = {
      ...payload,
      sections: [
        {
          id: "oos",
          title: "Holdout IC",
          status: "ok",
          measure:
            "Factor rank-IC stability: the per-date IC series split at the holdout boundary.",
          note: "This is not the walk-forward out-of-sample backtest (backtest_framework.WalkForwardBacktest).",
          split_date: "2026-01-02",
          metrics: [
            {
              name: "holdout_mean_ic",
              label: "Mean rank IC, holdout",
              value: 0.03,
              n: 40,
              method: "Mean.",
            },
          ],
        },
      ],
      skipped: [],
    };
    const csv = evalCsv(withOos);
    expect(csv).toContain("Holdout IC,note,");
    expect(csv).toContain("not the walk-forward out-of-sample backtest");
    const html = evalHtml(withOos);
    expect(html).toContain("Measure: Factor rank-IC stability");
    expect(html).toContain("This is not the walk-forward out-of-sample backtest");
  });

  it("escapes markup in every interpolated value", () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;",
    );
  });
});

describe("EVALRPT export: quantile bucket means", () => {
  const withBuckets: EvalPayload = {
    ...payload,
    sections: [
      {
        id: "quantiles",
        title: "Quantile returns",
        status: "ok",
        metrics: [
          {
            name: "quantile_spread",
            label: "Top minus bottom Q5",
            value: 0.004,
            n: 100,
            method: "per date top minus bottom",
          },
        ],
        series: [
          {
            bucket: 1,
            label: "Q1 (lowest score)",
            value: -0.002,
            n: 100,
            method: "bucket 1 mean",
          },
          { bucket: 5, label: "Q5 (highest score)", value: 0.003, n: 98 },
        ],
      },
    ],
  };

  it("writes every bucket mean with its n and method to the CSV", () => {
    const rows = evalCsvRows(withBuckets);
    const q1 = rows.find((r) => r[1] === "Q1 (lowest score) mean forward return");
    expect(q1).toEqual([
      "Quantile returns",
      "Q1 (lowest score) mean forward return",
      -0.002,
      100,
      "bucket 1 mean",
      null,
      null,
    ]);
    const q5 = rows.find((r) => r[1] === "Q5 (highest score) mean forward return");
    expect(q5?.[3]).toBe(98);
    expect(String(q5?.[4])).toContain("score bucket 5");
  });

  it("shows the bucket means as percentages in the HTML table", () => {
    const html = evalHtml(withBuckets);
    expect(html).toContain("Q1 (lowest score) mean forward return");
    expect(html).toContain("-0.20%");
    expect(html).toContain("0.30%");
  });
});
