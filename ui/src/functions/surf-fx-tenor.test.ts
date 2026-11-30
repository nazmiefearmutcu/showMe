import { describe, expect, it } from "vitest";
import { FX_GRID_IDS, fxRateSourceLines, SURF_AXES, surfaceParams } from "./surf-catalogue";

const controls = {
  root: "CL",
  spread: "crack321",
  method: "historical",
  symbols: "SPY",
  positions: "",
  csvText: "",
};

describe("FX forward points request and labels", () => {
  it("asks for the pair x tenor grid by default and the 3M date grid when chosen", () => {
    expect(surfaceParams("fx_forward_points", { ...controls, fxGrid: "tenor" })).toEqual({
      surface: "fx_forward_points",
      grid: "tenor",
    });
    expect(surfaceParams("fx_forward_points", { ...controls, fxGrid: "date" })).toEqual({
      surface: "fx_forward_points",
      grid: "date",
    });
    expect(surfaceParams("fx_forward_points", controls)).toEqual({
      surface: "fx_forward_points",
      grid: "tenor",
    });
  });

  it("labels the tenor axis as tenor, not date", () => {
    expect(SURF_AXES.fx_forward_points_tenor.xLabel).toBe("Tenor");
    expect(SURF_AXES.fx_forward_points_tenor.yLabel).toBe("Pair");
    expect(SURF_AXES.fx_forward_points.xLabel).toBe("Date");
  });

  it("offers the two grid ids", () => {
    expect([...FX_GRID_IDS]).toEqual(["tenor", "date"]);
  });

  it("names the rate series for each leg and marks a leg with no tenor series as none", () => {
    const lines = fxRateSourceLines({
      USD: {
        "1M": { series: "DGS1MO" },
        "3M": { series: "DGS3MO" },
      },
      EUR: {
        "1M": { series: null },
        "3M": { series: "IR3TIB01EZM156N" },
      },
    });
    expect(lines).toEqual([
      "USD: 1M DGS1MO, 3M DGS3MO",
      "EUR: 1M none, 3M IR3TIB01EZM156N",
    ]);
  });

  it("returns no lines when the payload carries no leg rates", () => {
    expect(fxRateSourceLines(undefined)).toEqual([]);
  });
});
