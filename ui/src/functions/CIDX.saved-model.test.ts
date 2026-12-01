import { describe, expect, it } from "vitest";
import type { CidxReport } from "./CIDX-model";
import {
  formBody,
  formForSaved,
  latestAsOf,
  paramsForSaved,
  pendingTracking,
  trackingFromReport,
  type SavedIndex,
} from "./CIDX.saved-model";

const SAVED: SavedIndex = {
  id: "d1",
  name: "Quality tilt",
  symbols: ["AAPL", "MSFT"],
  method: "fundamental",
  rebalance: "annual",
  benchmark: "QQQ",
  cap: 0.25,
  fundamentals: { AAPL: 1000, MSFT: 800 },
  created: 1,
  updated: 2,
};

function report(overrides: Partial<CidxReport> = {}): CidxReport {
  return {
    status: "ok",
    reason: null,
    as_of: "2026-11-02",
    level: [
      { date: "2026-01-02", value: 100 },
      { date: "2026-11-02", value: 118.4 },
    ],
    benchmark_level: null,
    constituents: [],
    rebalances: [],
    metrics: {
      total_return: 0.184,
      cagr: null,
      volatility: null,
      max_drawdown: null,
      benchmark_total_return: 0.1,
      excess_cagr: null,
      tracking_error: null,
      beta: null,
      correlation: null,
    },
    gaps: { dropped_dates: [], dropped_count: 0 },
    warnings: [],
    ...overrides,
  };
}

describe("saved CIDX definitions", () => {
  it("sends the fundamentals only for the fundamental method when saving", () => {
    const form = {
      symbols: "AAPL, MSFT",
      method: "equal" as const,
      rebalance: "quarterly" as const,
      benchmark: "SPY",
      cap: "0.1",
      fundamentals: '{"AAPL": 1}',
    };
    expect(formBody("  Equal  ", form)).toMatchObject({
      name: "Equal",
      symbols: "AAPL, MSFT",
      method: "equal",
      cap: 0.1,
      fundamentals: null,
    });
    expect(formBody("F", { ...form, method: "fundamental" }).fundamentals).toBe(
      '{"AAPL": 1}',
    );
  });

  it("rebuilds CIDX params from a saved definition", () => {
    expect(paramsForSaved(SAVED)).toEqual({
      symbols: "AAPL,MSFT",
      method: "fundamental",
      rebalance: "annual",
      benchmark: "QQQ",
      years: 3,
      cap: 0.25,
      fundamentals: '{"AAPL":1000,"MSFT":800}',
    });
    expect(
      paramsForSaved({ ...SAVED, method: "equal", fundamentals: null }).fundamentals,
    ).toBe("");
  });

  it("loads a saved definition back into form values", () => {
    expect(formForSaved(SAVED)).toEqual({
      symbols: "AAPL, MSFT",
      method: "fundamental",
      rebalance: "annual",
      benchmark: "QQQ",
      cap: "0.25",
      fundamentals: '{"AAPL":1000,"MSFT":800}',
    });
  });

  it("tracks an index against its benchmark with the excess return", () => {
    const row = trackingFromReport(report());
    expect(row.status).toBe("ok");
    expect(row.lastLevel).toBe(118.4);
    expect(row.indexReturn).toBeCloseTo(0.184);
    expect(row.benchmarkReturn).toBeCloseTo(0.1);
    expect(row.excessReturn).toBeCloseTo(0.084);
    expect(row.asOf).toBe("2026-11-02");
  });

  it("prefers the excess on overlapping dates when the backend supplies it", () => {
    const row = trackingFromReport(
      report({
        metrics: {
          ...report().metrics,
          total_return: 0.4,
          benchmark_total_return: 0.5,
          excess_total_return: -0.2273,
        },
      }),
    );
    expect(row.excessReturn).toBeCloseTo(-0.2273);
  });

  it("keeps a missing benchmark return null instead of zero", () => {
    const row = trackingFromReport(
      report({ metrics: { ...report().metrics, benchmark_total_return: null } }),
    );
    expect(row.benchmarkReturn).toBeNull();
    expect(row.excessReturn).toBeNull();
    expect(row.indexReturn).toBeCloseTo(0.184);
  });

  it("reports why a row cannot be computed", () => {
    const row = trackingFromReport(
      report({ status: "provider_unavailable", reason: "No closes for XYZ." }),
    );
    expect(row.status).toBe("unavailable");
    expect(row.reason).toBe("No closes for XYZ.");
    expect(row.lastLevel).toBeNull();
    expect(trackingFromReport(undefined, "network down").reason).toBe("network down");
    expect(pendingTracking().status).toBe("pending");
  });

  it("picks the latest as-of date across rows", () => {
    expect(
      latestAsOf([
        trackingFromReport(report({ as_of: "2026-10-01" })),
        trackingFromReport(report()),
      ]),
    ).toBe("2026-11-02");
    expect(latestAsOf([pendingTracking()])).toBeNull();
  });
});
