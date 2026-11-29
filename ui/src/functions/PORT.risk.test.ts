import { describe, expect, it } from "vitest";
import {
  incomeSummary,
  riskChips,
  sparkTitle,
  sparkTone,
  type PortRisk,
} from "./PORT.risk";

const risk: PortRisk = {
  window_days: 365,
  benchmark: "SPY",
  source: "yfinance daily closes; current weights applied to the past year (back-cast)",
  coverage_pct: 87.4,
  from: "2025-11-28",
  to: "2026-11-27",
  missing_symbols: ["NEWCO"],
  metrics: {
    sharpe: { value: 1.2345, n: 240 },
    beta: { value: 0.9, n: 240, benchmark: "SPY" },
    max_drawdown: { value: -0.2346, n: 240 },
    vol_30d: { value: 0.1834, n: 30 },
    var_1d_95: { value: 0.0187, n: 240, value_amount: 1870 },
    hhi: { value: 2500, n: 4 },
    effective_n: { value: 4, n: 4 },
  },
};

describe("riskChips", () => {
  it("formats every chip from the backend figures", () => {
    const byKey = Object.fromEntries(riskChips(risk).map((c) => [c.key, c]));
    expect(byKey.sharpe.text).toBe("1.23");
    expect(byKey.beta.text).toBe("0.90");
    expect(byKey.max_drawdown.text).toBe("-23.5%");
    expect(byKey.vol_30d.text).toBe("18.3%");
    expect(byKey.var_1d_95.text).toBe("1.87% (1870)");
    expect(byKey.concentration.text).toBe("4.0");
    expect(byKey.sharpe.tone).toBe("positive");
    expect(byKey.max_drawdown.tone).toBe("negative");
  });

  it("shows a null figure as n/a with its reason in the tooltip, never as zero", () => {
    const chips = riskChips({
      ...risk,
      metrics: {
        ...risk.metrics,
        sharpe: {
          value: null,
          n: 12,
          reason: "needs at least 60 common trading days (have 12)",
        },
      },
    });
    const sharpe = chips.find((c) => c.key === "sharpe");
    expect(sharpe?.text).toBe("n/a");
    expect(sharpe?.title).toContain("needs at least 60");
    expect(sharpe?.tone).toBe("neutral");
  });

  it("names the window and sample size in the tooltip of a known figure", () => {
    const vol = riskChips(risk).find((c) => c.key === "vol_30d");
    expect(vol?.title).toContain("2025-11-28 to 2026-11-27");
    expect(vol?.title).toContain("n=30");
  });

  it("returns n/a chips when the risk block is absent", () => {
    const chips = riskChips(undefined);
    expect(chips).toHaveLength(6);
    expect(chips.every((c) => c.text === "n/a")).toBe(true);
    expect(chips[0].title).toContain("not returned");
  });

  it("labels beta with the benchmark", () => {
    expect(riskChips(risk).find((c) => c.key === "beta")?.label).toBe("Beta (SPY)");
  });
});

describe("sparkline helpers", () => {
  it("colours by the one-year move and stays neutral without a series", () => {
    expect(sparkTone({ values: [1, 2, 3] })).toBe("positive");
    expect(sparkTone({ values: [3, 2, 1] })).toBe("negative");
    expect(sparkTone({ values: [2, 2] })).toBe("neutral");
    expect(sparkTone({ values: null, reason: "no closes" })).toBe("neutral");
    expect(sparkTone(undefined)).toBe("neutral");
  });

  it("explains an empty cell with the reason", () => {
    expect(
      sparkTitle({ values: null, reason: "no daily closes returned for this symbol" }),
    ).toBe("no daily closes returned for this symbol");
    expect(
      sparkTitle({ values: [1, 2], from: "2026-01-02", to: "2026-01-05", n: 2 }),
    ).toContain("2026-01-02 to 2026-01-05");
  });
});

describe("incomeSummary", () => {
  it("reads a missing total as n/a with the reason", () => {
    const s = incomeSummary({
      income_ttm: null,
      reason: "no dividend history for ZZZ",
      monthly: [],
    });
    expect(s.headline).toBe("n/a");
    expect(s.yoc).toBe("n/a");
    expect(s.note).toBe("no dividend history for ZZZ");
  });

  it("formats a known total and drops malformed monthly rows", () => {
    const s = incomeSummary({
      income_ttm: 12.5,
      yield_on_cost_pct: 2.5,
      yield_on_market_pct: 1.8,
      monthly: [
        { month: "2026-01", income: 5 },
        { month: "2026-02", income: Number.NaN },
      ],
    });
    expect(s.headline).toBe("12.50");
    expect(s.yoc).toBe("2.50%");
    expect(s.ymv).toBe("1.80%");
    expect(s.note).toBeNull();
    expect(s.monthly).toEqual([{ month: "2026-01", income: 5 }]);
  });
});
