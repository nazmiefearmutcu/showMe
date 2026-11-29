import { describe, expect, it } from "vitest";
import {
  constituentCsvRows,
  finiteOrNull,
  hasLevel,
  parseSymbols,
  toTsPoints,
  type CidxReport,
} from "./CIDX-model";

describe("CIDX-model", () => {
  it("parses a free-text symbol list upper-cased and de-duplicated", () => {
    expect(parseSymbols("aapl, msft;  aapl\tjnj")).toEqual(["AAPL", "MSFT", "JNJ"]);
    expect(parseSymbols("   ")).toEqual([]);
  });

  it("keeps a missing index value as a gap, never as zero", () => {
    const points = toTsPoints([
      { date: "2024-01-02", value: 100 },
      { date: "2024-01-03", value: Number.NaN },
    ]);
    expect(points[0].v).toBe(100);
    expect(points[1].v).toBeNull();
    expect(points[0].t).toBe(Date.parse("2024-01-02T00:00:00Z"));
  });

  it("returns no chart points for an absent benchmark", () => {
    expect(toTsPoints(null)).toEqual([]);
  });

  it("finiteOrNull rejects non-numbers and non-finite values", () => {
    expect(finiteOrNull(3)).toBe(3);
    expect(finiteOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(finiteOrNull("3")).toBeNull();
  });

  it("writes missing market caps as empty CSV cells", () => {
    const rows = constituentCsvRows([
      {
        symbol: "AAA",
        weight: 0.5,
        price: 10,
        shares: 2,
        market_cap: null,
        shares_float: 1e6,
      },
    ]);
    expect(rows).toEqual([["AAA", 0.5, 10, 2, "", 1e6]]);
  });

  it("hasLevel is false unless the status is ok and a level exists", () => {
    const base = {
      as_of: "2026-01-01",
      level: [],
      benchmark_level: null,
      constituents: [],
      rebalances: [],
      metrics: {} as CidxReport["metrics"],
      gaps: { dropped_dates: [], dropped_count: 0 },
      warnings: [],
    };
    expect(hasLevel({ ...base, status: "method_unavailable", reason: "x" })).toBe(false);
    expect(hasLevel({ ...base, status: "ok", reason: null })).toBe(false);
    expect(
      hasLevel({
        ...base,
        status: "ok",
        reason: null,
        level: [{ date: "2024-01-02", value: 100 }],
      }),
    ).toBe(true);
  });
});
