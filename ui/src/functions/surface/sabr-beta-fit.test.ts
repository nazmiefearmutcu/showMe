/**
 * Fitted SABR beta: the value the backend returns is shown, a bound is marked, a
 * fixed value is labelled as fixed, and a failed fit shows a gap rather than 0.5.
 */
import { describe, expect, it } from "vitest";
import { betaCell } from "./SabrFitPanel";
import { parseSurfaceAnalytics, type SabrFit } from "./surface-grid";

const base: SabrFit = {
  expiry: "2026-12-29",
  dte: 30,
  status: "ok",
  n_points: 9,
  alpha: 0.2,
  beta: 0.3,
  beta_fitted: true,
  beta_at_bound: false,
  rho: -0.3,
  nu: 0.5,
  rmse: 0.0004,
  max_abs_error: 0.0009,
  residuals: [],
  quality: "good",
  n_observed: 9,
  min_open_interest: 10,
  max_rmse: 0.02,
  excluded_low_oi: [],
};

describe("betaCell", () => {
  it("shows the fitted beta to three decimals", () => {
    expect(betaCell(base)).toBe("0.300");
  });

  it("marks a beta pinned to a bound so it is not read as a conclusion", () => {
    expect(betaCell({ ...base, beta: 1, beta_at_bound: true })).toBe("1.000 (at bound)");
  });

  it("labels a held value as fixed", () => {
    expect(betaCell({ ...base, beta: 0.5, beta_fitted: false })).toBe("0.500 (fixed)");
  });

  it("shows a dash when no fit ran", () => {
    expect(
      betaCell({ ...base, status: "insufficient_points", beta: null, beta_at_bound: null }),
    ).toBe("—");
  });
});

describe("parseSurfaceAnalytics beta", () => {
  const block = (sabr: Record<string, unknown>[]) => ({
    status: "ok",
    spot: 100,
    risk_free: 0.04,
    dividend_yield_input: 0.01,
    axes: { strikes: [100], expiries: [{ expiry: "2026-12-29", dte: 30, t: 0.08 }] },
    grids: {},
    sabr,
    skew: [],
    implied_dividend: [],
    methods: {},
  });

  it("keeps the fitted beta and its bound flag from the backend block", () => {
    const parsed = parseSurfaceAnalytics({
      ...block([
        {
          expiry: "2026-12-29",
          dte: 30,
          status: "ok",
          beta: 0.41,
          beta_fitted: true,
          beta_at_bound: false,
        },
      ]),
    });
    expect(parsed?.sabr[0]?.beta).toBe(0.41);
    expect(parsed?.sabr[0]?.beta_fitted).toBe(true);
  });

  it("reports a failed fit's beta as a gap, not the old 0.5 default", () => {
    const parsed = parseSurfaceAnalytics({
      ...block([
        { expiry: "2026-12-29", dte: 30, status: "insufficient_points", beta: null },
      ]),
    });
    expect(parsed?.sabr[0]?.beta).toBeNull();
    expect(parsed?.sabr[0]?.beta_at_bound).toBeNull();
  });
});
