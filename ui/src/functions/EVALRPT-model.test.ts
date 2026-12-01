import { describe, expect, it } from "vitest";
import {
  DEFAULT_EVALRPT_FORM,
  buildEvalrptParams,
  computedSections,
  evalStatusText,
  fmtCount,
  fmtInterval95,
  fmtMetricValue,
  sectionMetricRows,
  skippedSections,
} from "./EVALRPT-model";

describe("EVALRPT-model", () => {
  it("sends only the keys the handler reads", () => {
    const params = buildEvalrptParams({ ...DEFAULT_EVALRPT_FORM, universe: "AAA,BBB" });
    expect(Object.keys(params).sort()).toEqual(
      [
        "cost_bps",
        "days",
        "expression",
        "forward_bars",
        "oos_fraction",
        "quantiles",
        "universe",
      ].sort(),
    );
    expect(params.universe).toBe("AAA,BBB");
    expect(params.forward_bars).toBe(DEFAULT_EVALRPT_FORM.forwardBars);
  });

  it("formats percentages for risk and spread metrics and four decimals for IC", () => {
    expect(fmtMetricValue({ name: "max_drawdown", value: -0.1234 })).toBe("-12.34%");
    expect(fmtMetricValue({ name: "mean_ic", value: 0.0421 })).toBe("0.0421");
  });

  it("shows a dash for a missing value and never zero", () => {
    expect(fmtMetricValue({ name: "mean_ic", value: null })).toBe("—");
    expect(fmtMetricValue({ name: "var95", value: Number.NaN })).toBe("—");
    expect(fmtCount(null)).toBe("—");
    expect(fmtInterval95(null)).toBe("—");
    expect(fmtInterval95([null, 0.2])).toBe("—");
    expect(fmtInterval95([0.1, 0.2])).toBe("[0.1000, 0.2000]");
  });

  it("lists skipped and computed sections from the payload", () => {
    const payload = {
      status: "ok",
      sections: [{ id: "ic" as const, title: "Rank IC", status: "ok", metrics: [] }],
      skipped: [{ id: "oos", title: "Holdout IC", reason: "Too few dates." }],
    };
    expect(computedSections(payload).map((s) => s.id)).toEqual(["ic"]);
    expect(skippedSections(payload)).toEqual([
      { id: "oos", title: "Holdout IC", reason: "Too few dates." },
    ]);
    expect(skippedSections(undefined)).toEqual([]);
  });

  it("shows the bucket monotonicity as a rank correlation, not a percentage", () => {
    expect(fmtMetricValue({ name: "monotonicity", value: 0.9 })).toBe("0.9000");
    expect(fmtMetricValue({ name: "monotonicity", value: null })).toBe("—");
  });

  it("names the state of an unusable run", () => {
    expect(evalStatusText("insufficient_universe")).toMatch(/two priced symbols/);
    expect(evalStatusText("weird_state")).toBe("weird state");
  });
});

describe("sectionMetricRows", () => {
  it("adds a t-statistic row only when the backend computed one", () => {
    const rows = sectionMetricRows({
      id: "quantiles",
      title: "Factor quantiles",
      status: "ok",
      metrics: [
        { name: "quantile_spread", label: "Spread", value: 0.01, n: 30, method: "m", t_stat: 1.9 },
        { name: "monotonicity", label: "Mono", value: 0.8, n: 5, method: "m", t_stat: null },
      ],
    });
    expect(rows.map((r) => r.name)).toEqual([
      "quantile_spread",
      "quantile_spread_t_stat",
      "monotonicity",
    ]);
    expect(rows[1].value).toBe(1.9);
    expect(rows[1].label).toBe("Spread, t-statistic");
    expect(rows[1].n).toBe(30);
  });
});
