/**
 * FORM4 — 10b5-1 plan-share summary line. Pure function, no DOM.
 *
 * The share is shown only when every counted sale carries a known flag; an unknown
 * flag is reported as "not computed", never as discretionary.
 */
import { describe, expect, it } from "vitest";
import { planSummary } from "./FORM4";

describe("planSummary", () => {
  it("states the plan share of sold value when every sale is flagged", () => {
    const text = planSummary({
      sales_count: 2,
      sales_value: 250500,
      sales_value_10b5_1: 200500,
      flag_unknown_count: 0,
      plan_share_pct: 80,
    });
    expect(text).toContain("80.0% of sold value");
    expect(text).toContain("Rule 10b5-1 plan");
  });

  it("says the share is not computed when a sale has no flag", () => {
    const text = planSummary({
      sales_count: 2,
      sales_value: 250500,
      sales_value_10b5_1: 200500,
      flag_unknown_count: 1,
      plan_share_pct: null,
    });
    expect(text).toContain("not computed");
    expect(text).toContain("1 of 2 sale(s)");
    expect(text).not.toContain("%");
  });

  it("says the share is not computed when a sale has no price", () => {
    const text = planSummary({
      sales_count: 1,
      sales_value: 1000,
      sales_value_10b5_1: 1000,
      flag_unknown_count: 0,
      unpriced_sales_count: 1,
      plan_share_pct: null,
    });
    expect(text).toContain("not computed");
    expect(text).toContain("1 sale(s) have no price");
    expect(text).not.toContain("carry no 10b5-1 flag");
  });

  it("reports the absence of sales without a percentage", () => {
    expect(planSummary({ sales_count: 0, plan_share_pct: null })).toBe(
      "no open-market sales among the parsed trades",
    );
  });
});
