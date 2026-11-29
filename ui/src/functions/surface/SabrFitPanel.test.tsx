import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SabrFitPanel, maxResidualVolPts } from "./SabrFitPanel";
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
  beta: 0.5,
  rho: -0.3512,
  nu: 0.5501,
  rmse: 0.0004,
  max_abs_error: 0.0009,
  residuals: [
    { strike: 90, residual: 0.0002 },
    { strike: 110, residual: -0.0009 },
  ],
};

const failed: SabrFit = {
  expiry: "2027-01-28",
  dte: 60,
  status: "insufficient_points",
  n_points: 2,
  alpha: null,
  beta: 0.5,
  rho: null,
  nu: null,
  rmse: null,
  max_abs_error: null,
  residuals: [],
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
    expect(screen.getByText(/fewer than 4 usable strikes/)).toBeTruthy();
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
