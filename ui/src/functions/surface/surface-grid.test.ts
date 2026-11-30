import { describe, expect, it } from "vitest";
import {
  buildSurface,
  dteBandsFromBounds,
  dteFromExpiry,
  filterGrid,
  gridKeyFor,
  ivGridFromCells,
  parseSurfaceAnalytics,
  type SurfaceAnalytics,
} from "./surface-grid";

// Fixed "today": 2026-11-29 00:00 UTC.
const NOW = Date.UTC(2026, 10, 29);
// The IVOL seed's expiry presets (dte_max options 30, 90, 365): ids "30" = 1-30 days, "90" = 31-90, "365" = 91-365.
const BANDS = dteBandsFromBounds([30, 90, 365]);
const EXP_30 = "2026-12-29"; // 30 days
const EXP_60 = "2027-01-28"; // 60 days
const EXP_200 = "2027-06-17"; // 200 days

function analyticsFixture(overrides: Record<string, unknown> = {}): unknown {
  return {
    status: "ok",
    spot: 100,
    risk_free: 0.045,
    dividend_yield_input: 0.015,
    axes: {
      strikes: [90, 100, 110],
      expiries: [
        { expiry: EXP_30, dte: 30, t: 30 / 365 },
        { expiry: EXP_60, dte: 60, t: 60 / 365 },
      ],
    },
    grids: {
      iv: [
        [0.27, 0.25, null],
        [0.26, 0.24, 0.25],
      ],
      delta: [
        [-0.2, 0.5, 0.1],
        [-0.25, 0.52, 0.12],
      ],
      liquidity_volume: [
        [10, 0, null],
        [5, 6, 7],
      ],
    },
    skew: [
      {
        expiry: EXP_30,
        dte: 30,
        buckets: { "10P": 0.3, "25P": 0.28, ATM: 0.25, "25C": 0.24, "10C": null },
        risk_reversal_25d: -0.04,
        butterfly_25d: 0.015,
        put_points: 4,
        call_points: 3,
      },
    ],
    implied_dividend: [
      { expiry: EXP_30, dte: 30, q: 0.02, q_stdev: 0.001, strikes_used: 4 },
      { expiry: EXP_60, dte: 60, q: null, q_stdev: null, strikes_used: 0 },
    ],
    methods: { iv: "IV method note", skew: "Skew note", implied_dividend: "Parity note" },
    ...overrides,
  };
}

describe("dteFromExpiry", () => {
  it("counts whole calendar days from today to a YYYY-MM-DD expiry", () => {
    expect(dteFromExpiry(EXP_30, NOW)).toBe(30);
    expect(dteFromExpiry("2026-11-29", NOW)).toBe(0);
    expect(dteFromExpiry("2026-11-20", NOW)).toBe(-9);
  });

  it("returns null for a label that is not a date (a gap, not a guess)", () => {
    expect(dteFromExpiry("30d", NOW)).toBeNull();
    expect(dteFromExpiry("", NOW)).toBeNull();
  });
});

describe("parseSurfaceAnalytics", () => {
  it("rejects anything that is not an object", () => {
    expect(parseSurfaceAnalytics(null)).toBeNull();
    expect(parseSurfaceAnalytics("ok")).toBeNull();
    expect(parseSurfaceAnalytics(42)).toBeNull();
  });

  it("keeps null cells as null and drops non-finite values to null", () => {
    const parsed = parseSurfaceAnalytics(analyticsFixture()) as SurfaceAnalytics;
    expect(parsed.grids.iv?.[0][2]).toBeNull();
    const withNan = parseSurfaceAnalytics(
      analyticsFixture({
        grids: {
          iv: [
            [Number.NaN, 0.25, "x"],
            [0.26, 0.24, 0.25],
          ],
        },
      }),
    ) as SurfaceAnalytics;
    expect(withNan.grids.iv?.[0]).toEqual([null, 0.25, null]);
  });

  it("drops a grid whose shape does not match the axes instead of placing it", () => {
    const parsed = parseSurfaceAnalytics(
      analyticsFixture({
        grids: {
          iv: [[0.27, 0.25]],
          delta: [
            [-0.2, 0.5, 0.1],
            [-0.25, 0.52, 0.12],
          ],
        },
      }),
    ) as SurfaceAnalytics;
    expect(parsed.grids.iv).toBeUndefined();
    expect(parsed.grids.delta).toBeDefined();
  });

  it("keeps skew and dividend rows with their gaps", () => {
    const parsed = parseSurfaceAnalytics(analyticsFixture()) as SurfaceAnalytics;
    expect(parsed.skew[0].buckets["10C"]).toBeNull();
    expect(parsed.implied_dividend[1].q).toBeNull();
    expect(parsed.implied_dividend[1].strikes_used).toBe(0);
  });
});

describe("ivGridFromCells (fallback when no analytics block came back)", () => {
  const cells = [
    { expiry: EXP_30, strike: 90, side: "PUT" as const, vol: 0.27 },
    { expiry: EXP_30, strike: 90, side: "CALL" as const, vol: 0.31 }, // ITM side: ignored
    { expiry: EXP_30, strike: 110, side: "CALL" as const, vol: 0.25 },
    { expiry: EXP_60, strike: 100, side: "CALL" as const, vol: 0.24 },
    { expiry: EXP_60, strike: 100, side: "PUT" as const, vol: 0.0 }, // no vol: a gap
  ];

  it("takes the out-of-the-money side for each strike and leaves gaps as null", () => {
    const model = ivGridFromCells(cells, 100, NOW);
    expect(model).not.toBeNull();
    expect(model!.strikes).toEqual([90, 100, 110]);
    expect(model!.expiries.map((e) => e.expiry)).toEqual([EXP_30, EXP_60]);
    expect(model!.z[0]).toEqual([0.27, null, 0.25]);
    expect(model!.z[1]).toEqual([null, 0.24, null]);
  });

  it("returns null when no cell is usable", () => {
    expect(ivGridFromCells([{ expiry: EXP_30, vol: 0.3 }], 100, NOW)).toBeNull();
  });
});

describe("filterGrid", () => {
  const model = {
    strikes: [80, 95, 100, 105, 120],
    expiries: [
      { expiry: EXP_30, dte: 30 as number | null },
      { expiry: EXP_200, dte: 200 as number | null },
      { expiry: "30d", dte: null as number | null },
    ],
    z: [
      [1, 2, 3, 4, 5],
      [6, 7, 8, 9, 10],
      [11, 12, 13, 14, 15],
    ],
  };

  it("keeps expiries in the DTE range and strikes inside the window", () => {
    const out = filterGrid(model, { dte: "30", windowPct: 10, spot: 100, bands: BANDS });
    expect(out.expiries.map((e) => e.expiry)).toEqual([EXP_30]);
    expect(out.strikes).toEqual([95, 100, 105]);
    expect(out.z).toEqual([[2, 3, 4]]);
  });

  it("drops expiries with an unknown DTE unless every expiry is wanted", () => {
    expect(filterGrid(model, { dte: "90", windowPct: 0, spot: 100, bands: BANDS }).expiries).toEqual([]);
    expect(
      filterGrid(model, { dte: "all", windowPct: 0, spot: 100 }).expiries,
    ).toHaveLength(3);
  });

  it("applies no strike window when windowPct is 0 or spot is unknown", () => {
    expect(filterGrid(model, { dte: "all", windowPct: 0, spot: 100 }).strikes).toHaveLength(
      5,
    );
    expect(
      filterGrid(model, { dte: "all", windowPct: 5, spot: null }).strikes,
    ).toHaveLength(5);
  });
});

describe("gridKeyFor", () => {
  it("maps the liquidity metric to its grid key and returns null for derived surfaces", () => {
    expect(gridKeyFor("liquidity", "volume")).toBe("liquidity_volume");
    expect(gridKeyFor("liquidity", "open_interest")).toBe("liquidity_open_interest");
    expect(gridKeyFor("liquidity", "spread_pct")).toBe("liquidity_spread_pct");
    expect(gridKeyFor("skew", "volume")).toBeNull();
    expect(gridKeyFor("dividend", "volume")).toBeNull();
    expect(gridKeyFor("delta", "volume")).toBe("delta");
  });
});

describe("buildSurface", () => {
  const analytics = parseSurfaceAnalytics(analyticsFixture()) as SurfaceAnalytics;
  const base = {
    analytics,
    cells: [],
    spot: 100,
    liquidity: "volume" as const,
    xAxis: "strike" as const,
    dte: "all" as const,
    windowPct: 0,
    nowMs: NOW,
  };

  it("builds the IV grid from the analytics block with percent formatting and expiry labels", () => {
    const out = buildSurface({ ...base, kind: "iv" });
    expect(out.reason).toBeNull();
    expect(out.data?.x).toEqual([90, 100, 110]);
    expect(out.data?.z[0]).toEqual([0.27, 0.25, null]);
    expect(out.data?.zFormat).toEqual({ multiplier: 100, suffix: "%", decimals: 1 });
    expect(out.data?.yTickLabels).toEqual([`${EXP_30} (30d)`, `${EXP_60} (60d)`]);
    expect(out.method).toBe("IV method note");
  });

  it("switches the x axis to moneyness K / S when asked", () => {
    const out = buildSurface({ ...base, kind: "iv", xAxis: "moneyness" });
    expect(out.data?.x).toEqual([0.9, 1, 1.1]);
    expect(out.data?.xLabel).toBe("K / S");
  });

  it("serves the delta grid and says so when the analytics block has no greeks", () => {
    expect(buildSurface({ ...base, kind: "delta" }).data?.z[1]).toEqual([
      -0.25, 0.52, 0.12,
    ]);
    const noGreeks = buildSurface({ ...base, analytics: null, kind: "delta" });
    expect(noGreeks.data).toBeNull();
    expect(noGreeks.reason).toMatch(/nothing to grid|did not return/);
  });

  it("falls back to the chain cells for IV only and reports a gap for other surfaces", () => {
    const cells = [{ expiry: EXP_30, strike: 110, side: "CALL" as const, vol: 0.22 }];
    const iv = buildSurface({ ...base, analytics: null, cells, kind: "iv" });
    expect(iv.data?.z).toEqual([[0.22]]);
    expect(iv.method).toMatch(/fallback/);
    expect(
      buildSurface({ ...base, analytics: null, cells, kind: "gamma" }).data,
    ).toBeNull();
  });

  it("draws the liquidity metric chosen by the user and keeps zero volume as a real zero", () => {
    const out = buildSurface({ ...base, kind: "liquidity", liquidity: "volume" });
    expect(out.data?.zLabel).toBe("Volume");
    expect(out.data?.z[0]).toEqual([10, 0, null]);
  });

  it("states the reason when the window and DTE filters leave nothing", () => {
    const out = buildSurface({ ...base, kind: "iv", dte: "365", bands: BANDS, windowPct: 5 });
    expect(out.data).toBeNull();
    expect(out.reason).toMatch(/Widen the range/);
  });

  it("builds the skew surface from delta buckets by tenor with the RR and BF in the method note", () => {
    const out = buildSurface({ ...base, kind: "skew" });
    expect(out.data?.x).toEqual([0, 1, 2, 3, 4]);
    expect(out.data?.xTickLabels).toEqual(["10P", "25P", "ATM", "25C", "10C"]);
    expect(out.data?.z[0]).toEqual([0.3, 0.28, 0.25, 0.24, null]);
    expect(out.method).toMatch(/RR -4\.00%, BF 1\.50%/);
  });

  it("builds the implied dividend strip and states the strikes used per expiry", () => {
    const out = buildSurface({ ...base, kind: "dividend" });
    expect(out.data?.z).toEqual([[0.02], [null]]);
    expect(out.data?.yTickLabels?.[0]).toContain("4 strikes");
    expect(out.data?.zFormat?.multiplier).toBe(100);
  });

  it("reports why the dividend strip is empty when no parity pair was priced", () => {
    const none = parseSurfaceAnalytics(
      analyticsFixture({
        implied_dividend: [
          { expiry: EXP_30, dte: 30, q: null, q_stdev: null, strikes_used: 0 },
        ],
      }),
    ) as SurfaceAnalytics;
    const out = buildSurface({ ...base, analytics: none, kind: "dividend" });
    expect(out.data).toBeNull();
    expect(out.reason).toMatch(/call and put priced/);
  });

  it("uses only the expiries inside the chosen DTE range for skew rows", () => {
    const out = buildSurface({ ...base, kind: "skew", dte: "365", bands: BANDS });
    expect(out.data).toBeNull();
    expect(out.reason).toMatch(/No expiry in the selected range/);
  });
});

describe("sabr_local_vol surface (Dupire recomputed on the SABR grid)", () => {
  it("maps the kind to its backend grid", () => {
    expect(gridKeyFor("sabr_local_vol", "volume")).toBe("sabr_local_vol");
  });

  it("draws the backend grid, keeps its gaps as null and labels it as an approximation", () => {
    const withGrid = parseSurfaceAnalytics(
      analyticsFixture({
        grids: {
          sabr_local_vol: [
            [null, 0.21, null],
            [0.22, null, 0.2],
          ],
        },
      }),
    ) as SurfaceAnalytics;
    const out = buildSurface({
      analytics: withGrid,
      cells: [],
      spot: 100,
      kind: "sabr_local_vol",
      liquidity: "volume",
      xAxis: "strike",
      dte: "all",
      windowPct: 0,
      nowMs: NOW,
    });
    expect(out.reason).toBeNull();
    expect(out.data?.z).toEqual([
      [null, 0.21, null],
      [0.22, null, 0.2],
    ]);
    expect(out.data?.zLabel).toMatch(/approx/);
    expect(out.data?.zFormat).toEqual({ multiplier: 100, suffix: "%", decimals: 1 });
  });

  it("says the grid is missing rather than drawing anything when the backend did not return it", () => {
    const out = buildSurface({
      analytics: parseSurfaceAnalytics(analyticsFixture()) as SurfaceAnalytics,
      cells: [],
      spot: 100,
      kind: "sabr_local_vol",
      liquidity: "volume",
      xAxis: "strike",
      dte: "all",
      windowPct: 0,
      nowMs: NOW,
    });
    expect(out.data).toBeNull();
    expect(out.reason).toMatch(/did not return/);
  });
});
