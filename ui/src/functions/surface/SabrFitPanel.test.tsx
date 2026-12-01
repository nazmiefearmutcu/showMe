import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { residualPlotModel, SabrFitPanel, maxResidualVolPts } from "./SabrFitPanel";
import {
  gridKeyFor,
  parseSurfaceAnalytics,
  SURFACE_KINDS,
  type SabrFit,
} from "./surface-grid";

const ok: SabrFit = {
  expiry: "2026-12-29",
  dte: 30,
  status: "ok",
  n_points: 9,
  alpha: 0.2183,
  beta: 0.47,
  beta_fitted: true,
  beta_at_bound: false,
  rho: -0.3512,
  nu: 0.5501,
  rmse: 0.0004,
  max_abs_error: 0.0009,
  residuals: [
    { strike: 90, residual: 0.0002 },
    { strike: 110, residual: -0.0009 },
  ],
  quality: "good",
  n_observed: 9,
  min_open_interest: 10,
  max_rmse: 0.02,
  excluded_low_oi: [],
};

const failed: SabrFit = {
  expiry: "2027-01-28",
  dte: 60,
  status: "insufficient_points",
  n_points: 2,
  alpha: null,
  beta: null,
  beta_fitted: true,
  beta_at_bound: null,
  rho: null,
  nu: null,
  rmse: null,
  max_abs_error: null,
  residuals: [],
  quality: null,
  n_observed: 2,
  min_open_interest: null,
  max_rmse: null,
  excluded_low_oi: [],
};

const poor: SabrFit = {
  expiry: "2027-02-25",
  dte: 88,
  status: "poor_fit",
  n_points: 7,
  alpha: 0.31,
  beta: 0.5,
  beta_fitted: true,
  beta_at_bound: false,
  rho: -0.2,
  nu: 0.9,
  rmse: 0.0355,
  max_abs_error: 0.06,
  residuals: [
    { strike: 85, residual: 0.021 },
    { strike: 90, residual: -0.03 },
    { strike: 100, residual: 0.005 },
  ],
  quality: "poor",
  n_observed: 9,
  min_open_interest: 10,
  max_rmse: 0.02,
  excluded_low_oi: [
    { strike: 80, open_interest: 2, reason: "open interest below 10" },
    { strike: 120, open_interest: null, reason: "open interest not reported" },
  ],
};

describe("SabrFitPanel", () => {
  it("shows parameters and fit quality for fitted expiries", () => {
    render(<SabrFitPanel fits={[ok]} asOf="2026-11-27" />);
    expect(screen.getByTestId("sabr-fit-panel")).toBeTruthy();
    expect(screen.getByText("2026-12-29")).toBeTruthy();
    expect(screen.getByText("0.2183")).toBeTruthy();
    expect(screen.getByText("-0.351")).toBeTruthy();
    expect(screen.getByText("0.04")).toBeTruthy();
    expect(screen.getByText("0.09")).toBeTruthy();
    expect(screen.getByText("Fitted")).toBeTruthy();
    expect(screen.getByText(/as of 2026-11-27/)).toBeTruthy();
  });

  it("shows a gap with the reason for an expiry that was not fitted", () => {
    render(<SabrFitPanel fits={[failed]} asOf={null} />);
    expect(screen.getByText(/fewer than 5 usable strikes/)).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText("0")).toBeNull();
  });

  it("states that no calibration came back when the list is empty", () => {
    render(<SabrFitPanel fits={[]} asOf={null} />);
    expect(screen.getByTestId("sabr-fit-empty")).toBeTruthy();
  });

  it("reports the largest absolute residual in vol points", () => {
    expect(maxResidualVolPts(ok)).toBeCloseTo(0.09, 6);
    expect(maxResidualVolPts(failed)).toBeNull();
  });
});

describe("surface-grid SABR and local vol kinds", () => {
  it("maps the new kinds to their backend grids", () => {
    expect(gridKeyFor("sabr", "volume")).toBe("sabr_iv");
    expect(gridKeyFor("local_vol", "volume")).toBe("local_vol");
    expect(SURFACE_KINDS).toContain("sabr");
    expect(SURFACE_KINDS).toContain("local_vol");
  });

  it("parses the sabr fit block and drops malformed residuals", () => {
    const parsed = parseSurfaceAnalytics({
      status: "ok",
      spot: 100,
      axes: { strikes: [90, 100], expiries: [{ expiry: "2026-12-29", dte: 30, t: 0.08 }] },
      grids: {
        sabr_iv: [[0.22, null]],
        local_vol: [[null, null]],
      },
      sabr: [
        {
          ...ok,
          residuals: [
            { strike: 90, residual: 0.0002 },
            { strike: null, residual: 1 },
          ],
        },
      ],
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.grids.sabr_iv).toEqual([[0.22, null]]);
    expect(parsed!.sabr).toHaveLength(1);
    expect(parsed!.sabr[0].alpha).toBe(0.2183);
    expect(parsed!.sabr[0].residuals).toEqual([{ strike: 90, residual: 0.0002 }]);
  });
});

describe("SabrFitPanel quality flag and liquidity exclusions", () => {
  it("flags a poor fit with its RMSE threshold and says it is not drawn on the surface", () => {
    render(<SabrFitPanel fits={[poor]} asOf={null} />);
    expect(screen.getByText(/Poor fit: RMSE above the threshold/)).toBeTruthy();
    expect(screen.getByText(/A fit is poor when its RMSE exceeds 2\.0 vol points/)).toBeTruthy();
  });

  it("shows how many strikes the open-interest filter excluded, and names the floor", () => {
    render(<SabrFitPanel fits={[ok, poor]} asOf="2026-11-27" />);
    expect(screen.getByText(/leaving out strikes with open interest below 10/)).toBeTruthy();
    // The poor expiry excluded two strikes.
    expect(screen.getByText("2")).toBeTruthy();
  });

  it("marks excluded strikes on the residual plot model with no bar", () => {
    const model = residualPlotModel(poor);
    expect(model.categories).toEqual(["80 ×", "85", "90", "100", "120 ×"]);
    expect(model.values[0]).toBeNull();
    expect(model.values[4]).toBeNull();
    expect(model.values[1]).toBeCloseTo(2.1, 6);
    expect(model.values[2]).toBeCloseTo(-3, 6);
    expect(model.excluded).toBe(2);
  });

  it("plots the residuals of the chosen expiry and offers a switch between expiries", () => {
    render(<SabrFitPanel fits={[ok, poor]} asOf="2026-11-27" />);
    expect(screen.getByTestId("sabr-residual-plot")).toBeTruthy();
    const group = screen.getByRole("radiogroup", { name: "Expiry for the residual plot" });
    expect(group).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "2027-02-25" }));
    expect(screen.getByText(/2027-02-25 · model minus provider IV/)).toBeTruthy();
  });

  it("says when every strike of an expiry was excluded, instead of drawing an empty chart", () => {
    const allThin: SabrFit = {
      ...failed,
      expiry: "2027-03-25",
      status: "insufficient_points",
      min_open_interest: 10,
      excluded_low_oi: [
        { strike: 90, open_interest: 1, reason: "open interest below 10" },
        { strike: 110, open_interest: 0, reason: "open interest below 10" },
      ],
    };
    render(<SabrFitPanel fits={[allThin]} asOf={null} />);
    expect(screen.getByText(/was excluded for low open interest/)).toBeTruthy();
    expect(screen.queryByTestId("sabr-residual-chart")).toBeNull();
  });
});
