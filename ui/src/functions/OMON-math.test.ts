import { describe, expect, it } from "vitest";
import {
  applyScreener,
  atmIndex,
  barFraction,
  clockLabel,
  countIntradayGaps,
  EMPTY_FILTERS,
  filtersFromSearch,
  filtersToSearch,
  isActiveFilter,
  isItm,
  buildupCountsForSide,
  decimalToPctInput,
  lastSnapshotTs,
  rankBuildup,
  sideField,
  type BuildupRow,
  type ChainRow,
} from "./OMON-math";

const chain: ChainRow[] = [
  {
    strike: 90,
    call_oi: 100,
    put_oi: 10,
    call_volume: 5,
    put_volume: 1,
    call_iv: 0.5,
    put_iv: 0.4,
  },
  {
    strike: 100,
    call_oi: 300,
    put_oi: 300,
    call_volume: 50,
    put_volume: 60,
    call_iv: 0.25,
    put_iv: 0.26,
  },
  {
    strike: 110,
    call_oi: null,
    put_oi: 900,
    call_volume: 2,
    put_volume: 30,
    call_iv: null,
    put_iv: 0.3,
  },
];

describe("sideField", () => {
  it("reads the side-specific field and keeps nulls as null", () => {
    expect(sideField(chain[2], "call", "oi")).toBeNull();
    expect(sideField(chain[2], "put", "oi")).toBe(900);
    expect(sideField(chain[0], "call", "iv")).toBe(0.5);
  });

  it("never turns an empty wire cell into zero", () => {
    expect(
      sideField({ strike: 1, call_oi: "" as unknown as number }, "call", "oi"),
    ).toBeNull();
  });
});

describe("isItm", () => {
  it("calls are in the money below spot, puts above spot", () => {
    expect(isItm(90, 100, "call")).toBe(true);
    expect(isItm(110, 100, "call")).toBe(false);
    expect(isItm(110, 100, "put")).toBe(true);
    expect(isItm(90, 100, "put")).toBe(false);
  });

  it("is false when the spot or strike is unknown (no tint on a guess)", () => {
    expect(isItm(90, null, "call")).toBe(false);
    expect(isItm(undefined, 100, "put")).toBe(false);
  });
});

describe("barFraction", () => {
  it("scales a value against the window maximum and clamps to [0,1]", () => {
    expect(barFraction(50, 200)).toBe(0.25);
    expect(barFraction(300, 200)).toBe(1);
  });

  it("returns null for a missing value or a non-positive maximum", () => {
    expect(barFraction(null, 200)).toBeNull();
    expect(barFraction(10, 0)).toBeNull();
  });
});

describe("atmIndex", () => {
  it("picks the nearest strike and the lower one on a tie", () => {
    expect(atmIndex(chain, 101)).toBe(1);
    expect(atmIndex(chain, 105)).toBe(1); // tie between 100 and 110 -> lower strike
    expect(atmIndex(chain, null)).toBe(-1);
  });
});

describe("applyScreener", () => {
  it("returns every strike when no filter is active", () => {
    const res = applyScreener(chain, 100, "call", EMPTY_FILTERS);
    expect(res.matches).toHaveLength(3);
    expect(res.missing).toBe(0);
    expect(res.blocked).toBeNull();
  });

  it("applies an IV band on the selected side and counts missing IV as missing", () => {
    const res = applyScreener(chain, 100, "call", {
      ...EMPTY_FILTERS,
      ivMin: 0.2,
      ivMax: 0.3,
    });
    expect(res.matches.map((r) => r.strike)).toEqual([100]);
    expect(res.missing).toBe(1); // strike 110 has a null call IV
  });

  it("keeps strikes within a window of ATM", () => {
    const res = applyScreener(chain, 100, "put", { ...EMPTY_FILTERS, atmWindow: 0 });
    expect(res.matches.map((r) => r.strike)).toEqual([100]);
  });

  it("blocks the ATM window honestly when there is no spot", () => {
    const res = applyScreener(chain, null, "call", { ...EMPTY_FILTERS, atmWindow: 1 });
    expect(res.matches).toEqual([]);
    expect(res.blocked).toMatch(/spot/);
  });

  it("applies a minimum OI and minimum volume per side", () => {
    const oi = applyScreener(chain, 100, "put", { ...EMPTY_FILTERS, minOi: 200 });
    expect(oi.matches.map((r) => r.strike)).toEqual([100, 110]);
    const vol = applyScreener(chain, 100, "call", { ...EMPTY_FILTERS, minVolume: 40 });
    expect(vol.matches.map((r) => r.strike)).toEqual([100]);
  });

  it("does not inflate matches with strikes whose OI is null", () => {
    const res = applyScreener(chain, 100, "call", { ...EMPTY_FILTERS, minOi: 1 });
    expect(res.matches.map((r) => r.strike)).toEqual([90, 100]);
    expect(res.missing).toBe(1);
  });
});

describe("filters in the URL query", () => {
  it("round-trips the active filters", () => {
    const f = { ...EMPTY_FILTERS, ivMin: 0.2, atmWindow: 5, minOi: 500 };
    const search = filtersToSearch(f);
    expect(search).toContain("ivMin=0.2");
    expect(filtersFromSearch(search)).toEqual(f);
    expect(isActiveFilter(f)).toBe(true);
  });

  it("writes nothing when no filter is set and tolerates junk values", () => {
    expect(filtersToSearch(EMPTY_FILTERS)).toBe("");
    expect(isActiveFilter(EMPTY_FILTERS)).toBe(false);
    expect(filtersFromSearch("?ivMin=abc&atm=-2&minOi=")).toEqual(EMPTY_FILTERS);
  });
});

describe("countIntradayGaps", () => {
  const at = (min: number) => ({
    ts: new Date(Date.UTC(2026, 10, 27, 14, min)).toISOString(),
  });

  it("counts intervals longer than twice the expected spacing", () => {
    // interval 300s: 5 min apart is fine, 20 min apart is a gap.
    expect(countIntradayGaps([at(0), at(5), at(10)], 300)).toBe(0);
    expect(countIntradayGaps([at(0), at(5), at(25)], 300)).toBe(1);
  });

  it("returns zero for an unknown interval or unparseable timestamps", () => {
    expect(countIntradayGaps([at(0), at(30)], 0)).toBe(0);
    expect(countIntradayGaps([{ ts: "x" }, { ts: "y" }], 300)).toBe(0);
  });
});

describe("clockLabel", () => {
  it("renders an em dash for missing or invalid timestamps", () => {
    expect(clockLabel(null)).toBe("—");
    expect(clockLabel("not a date")).toBe("—");
    expect(clockLabel("2026-11-27T14:05:00Z")).toMatch(/^\d{2}:\d{2}$/);
  });
});

describe("rankBuildup", () => {
  const mk = (
    strike: number,
    side: "call" | "put",
    oiChange: number | null,
  ): BuildupRow => ({
    strike,
    side,
    ltp: 1,
    ltp_prev: 1,
    ltp_change_pct: null,
    oi: 1,
    oi_prev: 1,
    oi_change: oiChange,
    oi_change_pct: null,
    state: "long_buildup",
  });

  it("ranks by absolute OI change, unknown changes last, for one side", () => {
    const rows = [
      mk(90, "call", 10),
      mk(100, "call", -500),
      mk(110, "call", null),
      mk(95, "put", 9999),
    ];
    const ranked = rankBuildup(rows, "call").map((r) => r.strike);
    expect(ranked).toEqual([100, 90, 110]);
  });
});

describe("review fixes: screener input text and build-up counts", () => {
  it("renders decimal IV bounds as clean percent text (no float noise)", () => {
    expect(decimalToPctInput(0.07)).toBe("7");
    expect(decimalToPctInput(0.255)).toBe("25.5");
    expect(decimalToPctInput(null)).toBe("");
    expect(decimalToPctInput(Number.NaN)).toBe("");
  });

  it("counts build-up states for the selected side only", () => {
    const rows: BuildupRow[] = [
      { strike: 100, side: "call", ltp: 1, ltp_prev: 0, ltp_change_pct: null, oi: 2, oi_prev: 1, oi_change: 1, oi_change_pct: null, state: "long_buildup" },
      { strike: 100, side: "put", ltp: 1, ltp_prev: 2, ltp_change_pct: null, oi: 2, oi_prev: 1, oi_change: 1, oi_change_pct: null, state: "short_buildup" },
      { strike: 110, side: "put", ltp: 1, ltp_prev: 2, ltp_change_pct: null, oi: 2, oi_prev: 1, oi_change: 1, oi_change_pct: null, state: "short_buildup" },
    ];
    expect(buildupCountsForSide(rows, "call").long_buildup).toBe(1);
    expect(buildupCountsForSide(rows, "call").short_buildup).toBe(0);
    expect(buildupCountsForSide(rows, "put").short_buildup).toBe(2);
  });

  it("uses the latest parseable snapshot timestamp as the intraday as-of", () => {
    expect(lastSnapshotTs([])).toBeNull();
    expect(
      lastSnapshotTs([
        { ts: "2026-11-27T15:00:00+00:00" },
        { ts: "2026-11-27T15:10:00+00:00" },
        { ts: "not a date" },
      ]),
    ).toBe("2026-11-27T15:10:00+00:00");
  });
});
