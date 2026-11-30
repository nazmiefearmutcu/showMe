/**
 * SURF pure helpers: grouping, honest view coercion, gap-aware grids and the
 * per-surface parameter sets. No DOM, no network.
 */
import { describe, expect, it } from "vitest";
import {
  gridCounts,
  groupSurfaces,
  rawJson,
  resolveView,
  sortedPnlBars,
  supportedViews,
  surfaceParams,
  toSurfaceData,
  SURF_AXES,
  SURF_COMPUTED_IDS,
  XCCY_PAIR_OPTIONS,
  type SurfCatalogueEntry,
  type SurfGrid,
} from "./surf-catalogue";

const entry = (
  over: Partial<SurfCatalogueEntry> & Pick<SurfCatalogueEntry, "id" | "category">,
): SurfCatalogueEntry => ({
  title: over.id,
  description: "",
  views: [],
  tier: "computed",
  source: null,
  function: "SURF",
  needs: null,
  ...over,
});

const controls = {
  root: "CL",
  spread: "crack321",
  method: "historical",
  symbols: "SPY,TLT",
  positions: "SPY:100",
  csvText: "x,y,z\n1,1,1",
};

describe("groupSurfaces", () => {
  it("keeps the fixed category order and drops empty groups' surfaces, not the groups", () => {
    const groups = groupSurfaces([
      entry({ id: "b", category: "Rates" }),
      entry({ id: "a", category: "Volatility" }),
      entry({ id: "c", category: "Custom" }),
    ]);
    expect(groups.map((g) => g.category)).toEqual([
      "Volatility",
      "Rates",
      "Credit",
      "Commodities",
      "FX",
      "Risk",
      "Custom",
    ]);
    expect(groups.find((g) => g.category === "Rates")?.surfaces.map((s) => s.id)).toEqual([
      "b",
    ]);
    expect(groups.find((g) => g.category === "Credit")?.surfaces).toEqual([]);
  });

  it("appends an unknown category last instead of dropping it", () => {
    const groups = groupSurfaces([entry({ id: "z", category: "Weather" })]);
    expect(groups[groups.length - 1]).toMatchObject({ category: "Weather" });
  });
});

describe("supportedViews and resolveView", () => {
  it("lists supported views in the kit order and ignores unknown ids", () => {
    expect(supportedViews({ views: ["table", "3d", "bogus", "heat"] })).toEqual([
      "3d",
      "heat",
      "table",
    ]);
  });

  it("keeps a requested view that the surface supports", () => {
    expect(resolveView("lines", ["heat", "lines"])).toBe("lines");
  });

  it("coerces an unsupported request to heat, then to the first supported view", () => {
    expect(resolveView("3d", ["heat", "table"])).toBe("heat");
    expect(resolveView("3d", ["lines", "table"])).toBe("lines");
  });

  it("returns null when a surface offers no surface view", () => {
    expect(resolveView("heat", [])).toBeNull();
  });
});

describe("gridCounts and toSurfaceData", () => {
  const grid: SurfGrid = {
    x: [0, 1],
    y: [0, 1],
    x_labels: ["d1", "d2"],
    y_labels: ["AAA", "BBB"],
    z: [
      [80, null],
      [null, null],
    ],
  };

  it("counts only finite cells and treats nulls as gaps", () => {
    expect(gridCounts(grid)).toEqual({ finite: 1, total: 4 });
    expect(gridCounts(null)).toEqual({ finite: 0, total: 0 });
  });

  it("returns null when every cell is a gap, so the pane shows an honest empty state", () => {
    const empty: SurfGrid = {
      ...grid,
      z: [
        [null, null],
        [null, null],
      ],
    };
    expect(toSurfaceData(empty, { xLabel: "x", yLabel: "y", zLabel: "z" })).toBeNull();
  });

  it("maps the backend grid to SurfaceData with tick labels and keeps gaps null", () => {
    const data = toSurfaceData(grid, {
      xLabel: "Date",
      yLabel: "Rating",
      zLabel: "OAS",
      unit: "bp",
    });
    expect(data).not.toBeNull();
    expect(data?.xTickLabels).toEqual(["d1", "d2"]);
    expect(data?.yTickLabels).toEqual(["AAA", "BBB"]);
    expect(data?.z[0]).toEqual([80, null]);
    expect(data?.zFormat?.decimals).toBe(2);
  });

  it("drops non-finite values to null instead of coercing them to zero", () => {
    const data = toSurfaceData(
      {
        ...grid,
        z: [
          [Number.NaN as unknown as number, 5],
          [null, null],
        ],
      },
      { xLabel: "x", yLabel: "y", zLabel: "z" },
    );
    expect(data?.z[0]).toEqual([null, 5]);
  });
});

describe("surfaceParams", () => {
  it("sends only the controls each surface reads", () => {
    expect(surfaceParams("forward_curve", controls)).toEqual({
      surface: "forward_curve",
      root: "CL",
    });
    expect(surfaceParams("crack_crush", controls)).toEqual({
      surface: "crack_crush",
      spread: "crack321",
    });
    expect(surfaceParams("basket_var", controls)).toEqual({
      surface: "basket_var",
      method: "historical",
      symbols: "SPY,TLT",
    });
    expect(surfaceParams("stress_pnl", controls)).toEqual({
      surface: "stress_pnl",
      positions: "SPY:100",
    });
    expect(surfaceParams("custom_csv", controls)).toEqual({
      surface: "custom_csv",
      csv_text: "x,y,z\n1,1,1",
    });
    expect(surfaceParams("oas", controls)).toEqual({ surface: "oas" });
  });

  it("covers every computed surface with axis labels", () => {
    for (const id of SURF_COMPUTED_IDS) {
      expect(SURF_AXES[id], id).toBeDefined();
    }
  });
});

describe("rawJson", () => {
  it("serialises non-finite numbers as null so the raw view never prints NaN", () => {
    const text = rawJson({ a: Number.NaN, b: 1 });
    expect(text).toContain('"a": null');
    expect(text).not.toContain("NaN");
  });
});

describe("SURF extra surfaces", () => {
  it("sends the pair and the typed forward only for the implied basis", () => {
    expect(surfaceParams("xccy_basis", { ...controls, pair: "GBPUSD", forward: "1.27" })).toEqual({
      surface: "xccy_basis",
      pair: "GBPUSD",
      forward: "1.27",
    });
    expect(surfaceParams("xccy_basis", controls)).toEqual({
      surface: "xccy_basis",
      pair: "EURUSD",
      forward: "",
    });
    expect(surfaceParams("ois_basis", controls)).toEqual({ surface: "ois_basis" });
  });

  it("registers the three computed surfaces as computed with axis labels and units", () => {
    for (const id of ["ois_basis", "country_yields", "xccy_basis"]) {
      expect(SURF_COMPUTED_IDS).toContain(id);
      expect(SURF_AXES[id]?.unit).toBeTruthy();
    }
    expect(SURF_AXES.ois_basis?.unit).toBe("bp");
    expect(SURF_AXES.country_yields?.unit).toBe("%");
  });

  it("offers exactly the FX pairs the implied basis supports", () => {
    expect([...XCCY_PAIR_OPTIONS]).toEqual(["EURUSD", "GBPUSD", "AUDUSD", "USDJPY", "USDCAD", "USDCHF"]);
  });
});

describe("realised_vol_roots", () => {
  it("is a computed surface with axis labels and sends only its surface id", () => {
    expect(SURF_COMPUTED_IDS).toContain("realised_vol_roots");
    expect(SURF_AXES.realised_vol_roots?.yLabel).toBe("Root");
    expect(SURF_AXES.realised_vol_roots?.unit).toBe("%");
    expect(surfaceParams("realised_vol_roots", controls)).toEqual({
      surface: "realised_vol_roots",
    });
  });

  it("keeps a root with no history as gap cells, never zeros", () => {
    const grid: SurfGrid = {
      x: [0, 1, 2],
      y: [0, 1],
      x_labels: ["21D", "63D", "126D"],
      y_labels: ["CL", "HO"],
      z: [
        [18.2, 17.9, 16.4],
        [null, null, null],
      ],
    };
    expect(gridCounts(grid)).toEqual({ finite: 3, total: 6 });
    const data = toSurfaceData(grid, SURF_AXES.realised_vol_roots!);
    expect(data?.yTickLabels).toEqual(["CL", "HO"]);
    expect(data?.z[1]).toEqual([null, null, null]);
  });
});

describe("sortedPnlBars", () => {
  it("sorts scenario P&L worst first and keeps gaps last as null, never zero", () => {
    const bars = sortedPnlBars({ Calm: 300, Crash: -5000, Gap: null, Rally: 1200 });
    expect(bars.categories).toEqual(["Crash", "Calm", "Rally", "Gap"]);
    expect(bars.values).toEqual([-5000, 300, 1200, null]);
  });

  it("treats a non-finite total as a gap", () => {
    const bars = sortedPnlBars({ A: Number.NaN, B: -1 });
    expect(bars.categories).toEqual(["B", "A"]);
    expect(bars.values).toEqual([-1, null]);
  });
});
