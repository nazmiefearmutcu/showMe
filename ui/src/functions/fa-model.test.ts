/**
 * FA view model — readers, windowing, CSV rows and formatters.
 * Covers the honesty rules: gaps stay null, unknown tests are not fails, and
 * CSV exports carry the rows shown with currency in the header.
 */
import { describe, expect, it } from "vitest";
import {
  buildStatementCsv,
  formatFraction,
  formatMultiple,
  formatScore,
  hasAnyValue,
  metricLabel,
  piotroskiUnitFormat,
  readAnalytics,
  statusNote,
  testTone,
  trendWindow,
  zoneTone,
  type FATrendRows,
} from "./fa-model";

const trends: FATrendRows = {
  periods: ["2021-12-31", "2022-12-31", "2023-12-31", "2024-12-31", "2025-12-31"],
  rows: {
    revenue: [1, 2, 3, 4, 5],
    net_income: [null, 1, null, 2, 3],
    cfo: [null, null, null, null, null],
  },
  not_reported: ["cfo"],
};

describe("readAnalytics", () => {
  it("returns an empty view for a missing payload", () => {
    expect(readAnalytics(undefined)).toEqual({});
  });

  it("keeps non-finite trend values as gaps, never zeros", () => {
    const out = readAnalytics({
      trends: {
        periods: ["2024-12-31", "2025-12-31"],
        rows: { revenue: [Number.NaN, 5] },
        not_reported: [],
      },
    });
    expect(out.trends?.rows.revenue).toEqual([null, 5]);
  });

  it("ignores scores that are not objects", () => {
    const out = readAnalytics({ scores: { altman: "n/a", piotroski: { status: "ok" } } });
    expect(out.scores?.altman).toBeUndefined();
    expect(out.scores?.piotroski?.status).toBe("ok");
  });

  it("reads period ends and the market snapshot", () => {
    const out = readAnalytics({
      latest_period_end: "2025-12-31",
      prior_period_end: "2024-12-31",
      market_snapshot: {
        source: "yfinance refdata snapshot",
        as_of: "2026-11-29T00:00:00Z",
      },
    });
    expect(out.latest_period_end).toBe("2025-12-31");
    expect(out.market_snapshot?.source).toBe("yfinance refdata snapshot");
  });
});

describe("trendWindow", () => {
  it("keeps the last N periods in every series", () => {
    const three = trendWindow(trends, 3);
    expect(three.periods).toEqual(["2023-12-31", "2024-12-31", "2025-12-31"]);
    expect(three.rows.revenue).toEqual([3, 4, 5]);
    expect(three.rows.net_income).toEqual([null, 2, 3]);
  });

  it("returns the full window when fewer periods exist", () => {
    expect(trendWindow(trends, 5).periods).toHaveLength(5);
    expect(trendWindow(trends, 9).periods).toHaveLength(5);
  });
});

describe("hasAnyValue", () => {
  it("is false for an all-gap or missing series", () => {
    expect(hasAnyValue(trends.rows.cfo)).toBe(false);
    expect(hasAnyValue(undefined)).toBe(false);
    expect(hasAnyValue([null, 0])).toBe(true);
  });
});

describe("buildStatementCsv", () => {
  const rows = [
    { line_item: "revenue", latest: 120, "2024-12-31": 120, "2023-12-31": 100 },
    {
      line_item: "net income, adjusted",
      latest: null,
      "2024-12-31": Number.NaN,
      "2023-12-31": -5,
    },
  ];

  it("puts currency and period labels in the header row", () => {
    const [header] = buildStatementCsv(rows, "USD").split("\n");
    expect(header).toBe("Line item (USD),Latest (USD),2024-12-31 (USD),2023-12-31 (USD)");
  });

  it("writes numbers raw and leaves gaps empty, quoting commas", () => {
    const lines = buildStatementCsv(rows, "USD").split("\n");
    expect(lines[1]).toBe("revenue,120,120,100");
    expect(lines[2]).toBe('"net income, adjusted",,,-5');
  });
});

describe("formatters", () => {
  it("prints missing values as a dash, never zero", () => {
    expect(formatScore(null)).toBe("—");
    expect(formatFraction(undefined)).toBe("—");
    expect(formatMultiple(Number.NaN)).toBe("—");
  });

  it("formats fractions as percents and multiples with x", () => {
    expect(formatFraction(0.1234)).toBe("12.3%");
    expect(formatMultiple(5.5)).toBe("5.50x");
    expect(formatScore(3.14159)).toBe("3.14");
  });

  it("formats Piotroski inputs by their unit", () => {
    expect(piotroskiUnitFormat("roa_positive")(0.05)).toBe("5.0%");
    expect(piotroskiUnitFormat("liquidity_up")(1.6)).toBe("1.60x");
    expect(piotroskiUnitFormat("cfo_positive")(null)).toBe("—");
  });
});

describe("labels and tones", () => {
  it("names missing inputs in plain language", () => {
    expect(metricLabel("sga")).toBe("SG&A");
    expect(metricLabel("long_term_debt")).toBe("Long-term debt");
    expect(metricLabel("some_unknown_key")).toBe("Some Unknown Key");
  });

  it("maps zones and test results to tones", () => {
    expect(zoneTone("safe")).toBe("positive");
    expect(zoneTone("grey")).toBe("warn");
    expect(zoneTone("distress")).toBe("negative");
    expect(zoneTone(null)).toBe("muted");
    expect(testTone("unknown")).toBe("muted");
  });

  it("explains non-ok states and says nothing for ok", () => {
    expect(statusNote("ok", null)).toBeNull();
    expect(statusNote("not_applicable", "Financial sector.")).toBe("Financial sector.");
    expect(statusNote("unavailable", undefined)).toMatch(/Not enough reported inputs/);
  });
});
