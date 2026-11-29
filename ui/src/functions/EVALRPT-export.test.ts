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

  it("escapes markup in every interpolated value", () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;",
    );
  });
});
