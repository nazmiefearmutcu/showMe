/**
 * indicators.ts — hand-computed formula checks plus registry contract pins.
 *
 * Hand-computed cases cover SMA/EMA/WMA/Bollinger/RSI/MACD/ATR/Stochastic/
 * OBV/VWAP. The property suite then walks EVERY registry entry and pins the
 * three invariants the renderer relies on: one data point per bar, no NaN
 * (null is the only "undefined" marker), and nulls exactly until the
 * documented warmup index.
 */
import { describe, expect, it } from "vitest";
import { INDICATORS, indicatorById, indicatorCategories } from "./indicators";
import type { Bar, IndicatorDef, IndicatorParams, IndicatorResult } from "./types";

type Maybe = number | null;

function barsFromCloses(closes: number[], volumes?: number[]): Bar[] {
  return closes.map((c, i) => ({
    t: 1_700_000_000_000 + i * 60_000,
    o: i === 0 ? c : closes[i - 1],
    h: c + 1,
    l: c - 1,
    c,
    v: volumes ? volumes[i] : 100,
  }));
}

/** Deterministic 200-bar pseudo-random walk (fixed LCG seed, no Math.random). */
function deterministicBars(n: number): Bar[] {
  const closes: number[] = [];
  let seed = 987654321;
  let price = 100;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const r = seed / 4294967296 - 0.5;
    price = Math.max(5, price + r * 2);
    closes.push(price);
  }
  return closes.map((c, i) => ({
    t: 1_700_000_000_000 + i * 60_000,
    o: c - 0.2,
    h: c + 0.9,
    l: c - 1.1,
    c,
    v: 1000 + i,
  }));
}

function getDef(id: string): IndicatorDef {
  const def = indicatorById(id);
  if (!def) throw new Error(`missing indicator: ${id}`);
  return def;
}

function plotOf(result: IndicatorResult, key: string): Maybe[] {
  const plot = result.plots.find((p) => p.key === key);
  if (!plot) throw new Error(`missing plot: ${key}`);
  return plot.data;
}

function defaultParams(def: IndicatorDef): IndicatorParams {
  const params: IndicatorParams = {};
  for (const p of def.params) params[p.key] = p.default;
  return params;
}

/* ── hand-computed values ────────────────────────────────────────────── */

describe("hand-computed indicator values", () => {
  it("SMA(3) over [1,2,3,4,5]", () => {
    const res = getDef("sma").compute(barsFromCloses([1, 2, 3, 4, 5]), { length: 3 });
    expect(plotOf(res, "sma")).toEqual([null, null, 2, 3, 4]);
  });

  it("EMA(3) seeds with SMA then k = 0.5", () => {
    const res = getDef("ema").compute(barsFromCloses([1, 2, 3, 4, 5]), { length: 3 });
    expect(plotOf(res, "ema")).toEqual([null, null, 2, 3, 4]);
  });

  it("WMA(2) weights the newest bar 2:1", () => {
    const res = getDef("wma").compute(barsFromCloses([1, 2, 3, 4]), { length: 2 });
    const wma = plotOf(res, "wma");
    expect(wma[0]).toBeNull();
    expect(wma[1]).toBeCloseTo(5 / 3, 10);
    expect(wma[2]).toBeCloseTo(8 / 3, 10);
    expect(wma[3]).toBeCloseTo(11 / 3, 10);
  });

  it("Bollinger(3, 2) uses population std over the window", () => {
    const res = getDef("bb").compute(barsFromCloses([1, 2, 3, 4, 5]), {
      length: 3,
      mult: 2,
    });
    const std = Math.sqrt(2 / 3);
    const upper = plotOf(res, "bbu");
    const mid = plotOf(res, "bbm");
    const lower = plotOf(res, "bbl");
    expect(mid).toEqual([null, null, 2, 3, 4]);
    expect(upper[2]).toBeCloseTo(2 + 2 * std, 10);
    expect(lower[2]).toBeCloseTo(2 - 2 * std, 10);
    expect(upper[4]).toBeCloseTo(4 + 2 * std, 10);
    expect(lower[4]).toBeCloseTo(4 - 2 * std, 10);
  });

  it("RSI(3) follows Wilder smoothing exactly", () => {
    const res = getDef("rsi").compute(barsFromCloses([3, 2, 1, 2, 3, 4]), { length: 3 });
    const rsi = plotOf(res, "rsi");
    expect(rsi.slice(0, 3)).toEqual([null, null, null]);
    expect(rsi[3]).toBeCloseTo(100 / 3, 6);
    expect(rsi[4]).toBeCloseTo(100 - 100 / 2.25, 6);
    expect(rsi[5]).toBeCloseTo(100 - 100 / 3.375, 6);
  });

  it("MACD(2,4,3) computes line, signal seed and histogram", () => {
    const res = getDef("macd").compute(barsFromCloses([1, 2, 4, 7, 11, 16, 22]), {
      fast: 2,
      slow: 4,
      signal: 3,
    });
    const macd = plotOf(res, "macd");
    const signal = plotOf(res, "signal");
    const hist = plotOf(res, "hist");
    expect(macd.slice(0, 3)).toEqual([null, null, null]);
    expect(signal.slice(0, 5)).toEqual([null, null, null, null, null]);
    expect(macd[3]).toBeCloseTo(2.2222222, 6);
    expect(macd[6]).toBeCloseTo(4.2689712, 6);
    expect(signal[5]).toBeCloseTo(2.8032922, 6);
    expect(signal[6]).toBeCloseTo(3.5361317, 6);
    expect(hist[5]).toBeCloseTo(0.6436214, 6);
    expect(hist[6]).toBeCloseTo(0.7328395, 6);
  });

  it("ATR(3) on constant-range bars equals that range", () => {
    const res = getDef("atr").compute(barsFromCloses([10, 10, 10, 10, 10]), { length: 3 });
    expect(plotOf(res, "atr")).toEqual([null, null, 2, 2, 2]);
  });

  it("Stochastic(3,2,2) yields 75 when the close sits at the window top", () => {
    const res = getDef("stoch").compute(barsFromCloses([10, 11, 12, 13, 14]), {
      kLength: 3,
      kSmooth: 2,
      dSmooth: 2,
    });
    const k = plotOf(res, "k");
    const d = plotOf(res, "d");
    expect(k.slice(0, 3)).toEqual([null, null, null]);
    expect(k[3]).toBeCloseTo(75, 10);
    expect(k[4]).toBeCloseTo(75, 10);
    expect(d[3]).toBeNull();
    expect(d[4]).toBeCloseTo(75, 10);
  });

  it("OBV adds volume on up closes, subtracts on down, holds on flat", () => {
    const res = getDef("obv").compute(
      barsFromCloses([10, 11, 10, 10, 12], [1, 2, 3, 4, 5]),
      {},
    );
    expect(plotOf(res, "obv")).toEqual([0, 2, -1, -1, 4]);
  });

  it("VWAP is cumulative by default and windowed when length > 0", () => {
    const bars = barsFromCloses([1, 2, 4], [100, 100, 200]);
    const cumulative = plotOf(getDef("vwap").compute(bars, { length: 0 }), "vwap");
    expect(cumulative[0]).toBeCloseTo(1, 10);
    expect(cumulative[1]).toBeCloseTo(1.5, 10);
    expect(cumulative[2]).toBeCloseTo(2.75, 10);
    const rolling = plotOf(getDef("vwap").compute(bars, { length: 2 }), "vwap");
    expect(rolling[0]).toBeNull();
    expect(rolling[1]).toBeCloseTo(1.5, 10);
    expect(rolling[2]).toBeCloseTo(1000 / 300, 10);
  });
});

/* ── milestone 4 studies: hand-computed checks ───────────────────────── */

describe("milestone-4 studies (hand-computed)", () => {
  it("KDJ seeds K and D at 50 and smooths the raw stochastic by thirds", () => {
    // length 2: bar 1 window = highs [11, 13], lows [9, 11] -> RSV = (12-9)/(13-9) = 75
    const bars = barsFromCloses([10, 12, 11]);
    const res = getDef("kdj").compute(bars, { length: 2, kSmooth: 3, dSmooth: 3 });
    const k = plotOf(res, "k");
    const d = plotOf(res, "d");
    const j = plotOf(res, "j");
    expect(k[0]).toBeNull();
    const k1 = (2 * 50 + 75) / 3;
    const d1 = (2 * 50 + k1) / 3;
    expect(k[1]).toBeCloseTo(k1, 10);
    expect(d[1]).toBeCloseTo(d1, 10);
    expect(j[1]).toBeCloseTo(3 * k1 - 2 * d1, 10);
    // bar 2 window = highs [13, 12], lows [11, 10] -> RSV = (11-10)/(13-10)
    const k2 = (2 * k1 + (1 / 3) * 100) / 3;
    expect(k[2]).toBeCloseTo(k2, 10);
  });

  it("PSY is the share of rising closes in the window", () => {
    const res = getDef("psy").compute(barsFromCloses([1, 2, 3, 2, 3]), {
      length: 4,
      signal: 2,
    });
    // changes: up, up, down, up -> 3 of 4
    expect(plotOf(res, "psy")).toEqual([null, null, null, null, 75]);
  });

  it("MTM is the close minus the close `length` bars back", () => {
    const res = getDef("mtm").compute(barsFromCloses([10, 11, 13, 16]), {
      length: 2,
      signal: 2,
    });
    expect(plotOf(res, "mtm")).toEqual([null, null, 3, 5]);
    expect(plotOf(res, "mamtm")).toEqual([null, null, null, 4]);
  });

  it("BIAS is the percent distance from the moving average", () => {
    const res = getDef("bias").compute(barsFromCloses([10, 20, 30]), {
      p1: 2,
      p2: 3,
      p3: 3,
    });
    const b1 = plotOf(res, "bias1");
    expect(b1[0]).toBeNull();
    expect(b1[1]).toBeCloseTo(((20 - 15) / 15) * 100, 10);
    expect(plotOf(res, "bias2")[2]).toBeCloseTo(50, 10);
  });

  it("PVT accumulates percent change times volume", () => {
    const res = getDef("pvt").compute(
      barsFromCloses([10, 11, 11, 5.5], [1, 100, 50, 40]),
      {},
    );
    const pvt = plotOf(res, "pvt");
    expect(pvt[0]).toBe(0);
    expect(pvt[1]).toBeCloseTo(10, 10);
    expect(pvt[2]).toBeCloseTo(10, 10);
    expect(pvt[3]).toBeCloseTo(10 - 20, 10);
  });

  it("Awesome Oscillator colors each bar by its direction", () => {
    const res = getDef("ao").compute(barsFromCloses([1, 2, 4, 8, 7, 3]), {
      fast: 1,
      slow: 2,
    });
    const plot = res.plots[0];
    // median = close; AO = c - (c + prev) / 2 = (c - prev) / 2
    expect(plot.data).toEqual([null, 0.5, 1, 2, -0.5, -2]);
    expect(plot.colors).toEqual([
      null,
      "var(--positive)",
      "var(--positive)",
      "var(--positive)",
      "var(--negative)",
      "var(--negative)",
    ]);
  });

  it("DMI adds ADXR (ADX averaged with its lagged value) to the ADX study", () => {
    const bars = deterministicBars(120);
    const res = getDef("dmi").compute(bars, { length: 14, adxr: 6 });
    const adx = plotOf(res, "adx");
    const adxr = plotOf(res, "adxr");
    expect(adxr[40]).toBeCloseTo(((adx[40] as number) + (adx[34] as number)) / 2, 10);
    expect(plotOf(getDef("adx").compute(bars, { length: 14 }), "adx")).toEqual(adx);
  });

  it("DEMA and TEMA collapse to the price on a flat series", () => {
    const flat = barsFromCloses(new Array(80).fill(42));
    expect(plotOf(getDef("dema").compute(flat, { length: 10 }), "dema")[60]).toBeCloseTo(
      42,
      10,
    );
    expect(plotOf(getDef("tema").compute(flat, { length: 10 }), "tema")[60]).toBeCloseTo(
      42,
      10,
    );
    expect(plotOf(getDef("hma").compute(flat, { length: 16 }), "hma")[60]).toBeCloseTo(
      42,
      10,
    );
  });

  it("VWAP resets at each UTC session on intraday bars and can add σ bands", () => {
    const day = 86_400_000;
    const t0 = Math.floor(1_700_000_000_000 / day) * day;
    const bar = (t: number, c: number, v: number): Bar => ({ t, o: c, h: c, l: c, c, v });
    const bars = [
      bar(t0 + 23 * 3_600_000, 10, 100),
      bar(t0 + 23.5 * 3_600_000, 20, 100),
      bar(t0 + day, 40, 100), // first bar of the next session
      bar(t0 + day + 1_800_000, 60, 300),
    ];
    const session = plotOf(
      getDef("vwap").compute(bars, { length: 0, anchor: "auto" }),
      "vwap",
    );
    expect(session).toEqual([10, 15, 40, 55]);
    const whole = plotOf(
      getDef("vwap").compute(bars, { length: 0, anchor: "all" }),
      "vwap",
    );
    expect(whole[3]).toBeCloseTo((10 * 100 + 20 * 100 + 40 * 100 + 60 * 300) / 600, 10);
    expect(plotOf(getDef("avp").compute(bars, {}), "avp")).toEqual(whole);

    const banded = getDef("vwap").compute(bars, { length: 0, anchor: "auto", bands: 2 });
    // session 1 at bar 1: prices 10 and 20, equal volume -> sd = 5
    expect(plotOf(banded, "vwapU")[1]).toBeCloseTo(15 + 2 * 5, 10);
    expect(plotOf(banded, "vwapL")[1]).toBeCloseTo(15 - 2 * 5, 10);
    expect(getDef("vwap").compute(bars, { length: 0, bands: 0 }).plots).toHaveLength(1);
  });

  it("pivots come from the previous completed period, in four flavours", () => {
    const day = 86_400_000;
    const t0 = Math.floor(1_700_000_000_000 / day) * day;
    const bars: Bar[] = [
      { t: t0 + 3_600_000, o: 100, h: 110, l: 95, c: 104, v: 1 },
      { t: t0 + 7_200_000, o: 104, h: 112, l: 90, c: 100, v: 1 }, // prior day: H112 L90 C100
      { t: t0 + day + 3_600_000, o: 100, h: 500, l: 1, c: 300, v: 1 }, // today (ignored)
    ];
    const run = (type: string) =>
      getDef("pivot").compute(bars, { type, basis: "prev-day" });
    const std = run("standard");
    const p = (112 + 90 + 100) / 3;
    expect(std.levelLabels).toEqual(["S3", "S2", "S1", "P", "R1", "R2", "R3"]);
    expect(std.levels?.[3]).toBeCloseTo(p, 10);
    expect(std.levels?.[4]).toBeCloseTo(2 * p - 90, 10);
    expect(std.levels?.[2]).toBeCloseTo(2 * p - 112, 10);
    const fib = run("fibonacci");
    expect(fib.levels?.[5]).toBeCloseTo(p + 0.618 * 22, 10);
    const cam = run("camarilla");
    expect(cam.levels?.[4]).toBeCloseTo(100 + (22 * 1.1) / 12, 10);
    const woodie = run("woodie");
    expect(woodie.levels?.[3]).toBeCloseTo((112 + 90 + 200) / 4, 10);
    // auto on intraday bars picks the prior UTC day as well
    expect(
      getDef("pivot").compute(bars, { type: "standard", basis: "auto" }).levels,
    ).toEqual(std.levels);
    // prev-bar uses the last COMPLETED bar, never the forming one
    const prevBar = getDef("pivot").compute(bars, { type: "standard", basis: "prev-bar" });
    expect(prevBar.levels?.[3]).toBeCloseTo(p, 10);
  });

  it("auto support/resistance clusters confirmed swings and ignores the unconfirmed tail", () => {
    const closes = [10, 12, 20, 12, 10, 12, 20.05, 12, 10.02, 12, 30];
    const bars = closes.map((c, i) => ({
      t: 1_700_000_000_000 + i * 60_000,
      o: c,
      h: c,
      l: c,
      c,
      v: 1,
    }));
    const res = getDef("auto-sr").compute(bars, { swing: 1, tolerance: 0.5, max: 6 });
    expect(res.plots).toHaveLength(0);
    // highs at 20 and 20.05 merge; lows at 10 and 10.02 merge; the final 30 has
    // no right-hand neighbour, so it is not a confirmed swing
    expect(res.levels).toHaveLength(2);
    expect(res.levels?.[0]).toBeCloseTo(10.01, 10);
    expect(res.levels?.[1]).toBeCloseTo(20.025, 10);
    expect(res.levelLabels).toEqual(["S/R ×2", "S/R ×2"]);
  });
});

/* ── registry metadata ───────────────────────────────────────────────── */

describe("registry metadata", () => {
  it("exposes 44 unique ids and every compute is callable", () => {
    expect(INDICATORS).toHaveLength(44);
    expect(new Set(INDICATORS.map((d) => d.id)).size).toBe(44);
    for (const def of INDICATORS) {
      expect(def.name.length).toBeGreaterThan(0);
      expect(def.category.length).toBeGreaterThan(0);
    }
  });

  it("indicatorById finds known ids and returns undefined otherwise", () => {
    expect(indicatorById("rsi")?.name).toBe("RSI");
    expect(indicatorById("cmf")?.overlayDefault).toBe(false);
    expect(indicatorById("does-not-exist")).toBeUndefined();
  });

  it("indicatorCategories lists unique groups in registry order", () => {
    const categories = indicatorCategories();
    expect(new Set(categories).size).toBe(categories.length);
    expect(categories).toContain("Moving averages");
    expect(categories).toContain("Bands");
    expect(categories).toContain("Oscillators");
    expect(categories).toContain("Levels");
    expect(categories).toContain("Trend");
    expect(categories).toContain("Volume");
    expect(categories).toContain("Volatility");
  });

  it("overlayDefault matches the spec split (17 price-pane, 27 panes)", () => {
    const overlays = INDICATORS.filter((d) => d.overlayDefault).map((d) => d.id);
    const panes = INDICATORS.filter((d) => !d.overlayDefault).map((d) => d.id);
    expect(overlays).toEqual([
      "sma",
      "ema",
      "wma",
      "bb",
      "vwap",
      "keltner",
      "donchian",
      "psar",
      "supertrend",
      "ichimoku",
      "pivot",
      "dema",
      "tema",
      "hma",
      "bbi",
      "avp",
      "auto-sr",
    ]);
    expect(panes).toEqual([
      "rsi",
      "macd",
      "stoch",
      "atr",
      "adx",
      "cci",
      "williams-r",
      "obv",
      "mfi",
      "roc",
      "volume",
      "stoch-rsi",
      "uo",
      "cmf",
      "kdj",
      "dmi",
      "ao",
      "trix",
      "dma",
      "mtm",
      "bias",
      "psy",
      "brar",
      "cr",
      "vr",
      "emv",
      "pvt",
    ]);
  });

  it("declares the spec levels and zero lines", () => {
    const bars = deterministicBars(200);
    const result = (id: string) => getDef(id).compute(bars, defaultParams(getDef(id)));
    expect(result("rsi").levels).toEqual([30, 70]);
    expect(result("stoch").levels).toEqual([20, 80]);
    expect(result("adx").levels).toEqual([25]);
    expect(result("cci").levels).toEqual([-100, 100]);
    expect(result("williams-r").levels).toEqual([-20, -80]);
    expect(result("mfi").levels).toEqual([20, 80]);
    expect(result("stoch-rsi").levels).toEqual([20, 80]);
    expect(result("uo").levels).toEqual([30, 70]);
    expect(result("macd").zeroLine).toBe(true);
    expect(result("cci").zeroLine).toBe(true);
    expect(result("roc").zeroLine).toBe(true);
    expect(result("cmf").zeroLine).toBe(true);
    expect(result("kdj").levels).toEqual([20, 80]);
    expect(result("dmi").levels).toEqual([25]);
    expect(result("psy").levels).toEqual([25, 75]);
    expect(result("brar").levels).toEqual([100]);
    expect(result("cr").levels).toEqual([100]);
    expect(result("vr").levels).toEqual([100]);
    for (const id of ["ao", "trix", "dma", "mtm", "bias", "emv"]) {
      expect(result(id).zeroLine).toBe(true);
    }
  });
});

/* ── property pins: every indicator, every plot ──────────────────────── */

/** First index whose value must be non-null, per indicator + plot key. */
const FIRST_DEFINED: Record<string, Record<string, number>> = {
  sma: { sma: 19 },
  ema: { ema: 19 },
  wma: { wma: 19 },
  bb: { bbu: 19, bbm: 19, bbl: 19 },
  vwap: { vwap: 0 },
  keltner: { kcu: 19, kcm: 19, kcl: 19 },
  donchian: { dcu: 19, dcm: 19, dcl: 19 },
  psar: { psar: 1 },
  supertrend: { st: 9, trend: 9 },
  ichimoku: { tenkan: 8, kijun: 25, senkouA: 51, senkouB: 77 },
  rsi: { rsi: 14 },
  macd: { macd: 25, signal: 33, hist: 33 },
  stoch: { k: 15, d: 17 },
  atr: { atr: 13 },
  adx: { adx: 27, plusDI: 14, minusDI: 14 },
  cci: { cci: 19 },
  "williams-r": { wr: 13 },
  obv: { obv: 0 },
  mfi: { mfi: 14 },
  roc: { roc: 12 },
  volume: { volume: 0 },
  "stoch-rsi": { k: 29, d: 31 },
  uo: { uo: 28 },
  cmf: { cmf: 19 },
  /* milestone 4 — warmups follow from the definitions:
     DEMA/TEMA stack 2/3 EMAs of 20 (19 bars each); HMA(20) = WMA(√20≈4) over
     a WMA(20) difference; TRIX is three EMA(12) + one difference; CR's
     averages are forward-shifted by round(period / 2.5 + 1). */
  dema: { dema: 38 },
  tema: { tema: 57 },
  hma: { hma: 22 },
  bbi: { bbi: 23 },
  avp: { avp: 0 },
  kdj: { k: 8, d: 8, j: 8 },
  dmi: { adx: 27, plusDI: 14, minusDI: 14, adxr: 33 },
  ao: { ao: 33 },
  trix: { trix: 34, signal: 42 },
  dma: { dma: 49, ama: 58 },
  mtm: { mtm: 12, mamtm: 17 },
  bias: { bias1: 5, bias2: 11, bias3: 23 },
  psy: { psy: 12, mapsy: 17 },
  brar: { br: 26, ar: 26 },
  cr: { cr: 26, ma1: 40, ma2: 54, ma3: 82 },
  vr: { vr: 26, mavr: 31 },
  emv: { emv: 14, maemv: 22 },
  pvt: { pvt: 0 },
};

const BARS = deterministicBars(200);

describe("property pins (length, no-NaN, warmup) for every indicator", () => {
  for (const def of INDICATORS) {
    it(`${def.id}: one point per bar, finite-or-null, warmup nulls`, () => {
      const result = def.compute(BARS, defaultParams(def));
      for (const plot of result.plots) {
        expect(plot.data).toHaveLength(BARS.length);
        for (const value of plot.data) {
          if (value !== null) expect(Number.isFinite(value)).toBe(true);
        }
        const firstExpected = FIRST_DEFINED[def.id]?.[plot.key];
        expect(firstExpected).toBeDefined();
        for (let i = 0; i < firstExpected; i++) {
          expect(plot.data[i]).toBeNull();
        }
        expect(plot.data[firstExpected]).not.toBeNull();
        expect(Number.isFinite(plot.data[firstExpected] as number)).toBe(true);
      }
      if (def.id === "pivot") {
        expect(result.plots).toHaveLength(0);
        const levels = result.levels ?? [];
        expect(levels).toHaveLength(7);
        for (const level of levels) expect(Number.isFinite(level)).toBe(true);
        for (let i = 1; i < levels.length; i++) {
          expect(levels[i]).toBeGreaterThan(levels[i - 1]);
        }
      }
    });
  }

  it("every indicator returns empty output for empty input without throwing", () => {
    for (const def of INDICATORS) {
      const result = def.compute([], defaultParams(def));
      for (const plot of result.plots) expect(plot.data).toHaveLength(0);
      if (def.id === "pivot") expect(result.levels).toEqual([]);
    }
  });

  it("tiny series produce no NaN and no out-of-bounds values", () => {
    const tiny = deterministicBars(3);
    for (const def of INDICATORS) {
      const result = def.compute(tiny, defaultParams(def));
      for (const plot of result.plots) {
        expect(plot.data).toHaveLength(3);
        for (const value of plot.data) {
          if (value !== null) expect(Number.isFinite(value)).toBe(true);
        }
      }
    }
  });
});

describe("level scopes (bars a level is relevant on)", () => {
  it("auto S/R zones record the confirmed touch bars that built them", () => {
    const closes = [10, 12, 20, 12, 10, 12, 20.05, 12, 10.02, 12, 30];
    const bars = closes.map((c, i) => ({
      t: 1_700_000_000_000 + i * 60_000,
      o: c,
      h: c,
      l: c,
      c,
      v: 1,
    }));
    const res = getDef("auto-sr").compute(bars, { swing: 1, tolerance: 0.5, max: 6 });
    expect(res.levelScopes).toEqual([
      { kind: "touches", bars: [4, 8] },
      { kind: "touches", bars: [2, 6] },
    ]);
  });

  it("pivot levels hold from the first bar of the current period to the last bar", () => {
    const day = 86_400_000;
    const t0 = Math.floor(1_700_000_000_000 / day) * day;
    const bars: Bar[] = [
      { t: t0 + 3_600_000, o: 100, h: 110, l: 95, c: 104, v: 1 },
      { t: t0 + 7_200_000, o: 104, h: 112, l: 90, c: 100, v: 1 },
      { t: t0 + day + 3_600_000, o: 100, h: 500, l: 1, c: 300, v: 1 },
      { t: t0 + day + 7_200_000, o: 300, h: 310, l: 290, c: 305, v: 1 },
    ];
    const res = getDef("pivot").compute(bars, { type: "standard", basis: "prev-day" });
    expect(res.levelScopes).toHaveLength(7);
    for (const scope of res.levelScopes ?? []) {
      expect(scope).toEqual({ kind: "span", from: 2, to: 3 });
    }
  });

  it("a prev-bar pivot on a single-period series applies from the last bar", () => {
    const bars = barsFromCloses([10, 11, 12]);
    const res = getDef("pivot").compute(bars, { type: "standard", basis: "prev-bar" });
    expect(res.levelScopes?.[0]).toEqual({ kind: "span", from: 2, to: 2 });
  });
});
