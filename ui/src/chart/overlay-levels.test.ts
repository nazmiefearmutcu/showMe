import { describe, expect, it } from "vitest";
import { createPriceScale, createTimeScale } from "./scales";
import { fitPriceToVisible } from "./renderer";
import { indicatorById } from "./indicators";
import { overlayPriceLevels, type OverlayLevelEntry } from "./overlay-levels";
import type { Bar, Viewport } from "./types";

function entry(
  id: string,
  levels: number[] | undefined,
  opts: { visible?: boolean; pane?: string } = {},
): OverlayLevelEntry {
  return {
    instance: { visible: opts.visible ?? true, pane: opts.pane ?? "overlay" },
    def: { id },
    result: { levels },
  };
}

describe("overlayPriceLevels", () => {
  it("collects levels of visible price-pane pivot and auto S/R overlays", () => {
    const levels = overlayPriceLevels([
      entry("pivot", [98, 101, 104]),
      entry("auto-sr", [90, 120]),
    ]);
    expect(levels).toEqual([98, 101, 104, 90, 120]);
  });

  it("ignores oscillator thresholds even when the oscillator sits on the price pane", () => {
    const levels = overlayPriceLevels([
      entry("rsi", [30, 70]),
      entry("cci", [-100, 100]),
      entry("pivot", [101]),
    ]);
    expect(levels).toEqual([101]);
  });

  it("ignores hidden overlays and overlays on their own pane", () => {
    const levels = overlayPriceLevels([
      entry("pivot", [98], { visible: false }),
      entry("auto-sr", [120], { pane: "separate" }),
    ]);
    expect(levels).toEqual([]);
  });

  it("drops non-finite levels and tolerates a missing levels list", () => {
    const levels = overlayPriceLevels([
      entry("pivot", [Number.NaN, 101, Number.POSITIVE_INFINITY]),
      entry("auto-sr", undefined),
    ]);
    expect(levels).toEqual([101]);
  });
});

describe("overlayPriceLevels — visible bar window", () => {
  const win = { from: 100, to: 140 };

  it("keeps every level when no window is given (legacy behaviour)", () => {
    const levels = overlayPriceLevels([
      entry("auto-sr", [90, 120], {}),
    ]);
    expect(levels).toEqual([90, 120]);
  });

  it("drops an auto S/R zone whose confirmed touches are all off screen", () => {
    const zone = {
      ...entry("auto-sr", [90, 120]),
      result: {
        levels: [90, 120],
        levelScopes: [
          { kind: "touches" as const, bars: [5, 9] },
          { kind: "touches" as const, bars: [105, 300] },
        ],
      },
    };
    // 90 was touched only far back (bars 5 and 9); 120 was touched on screen.
    expect(overlayPriceLevels([zone], win)).toEqual([120]);
  });

  it("drops a pivot level whose period starts after the visible window", () => {
    const pivot = {
      ...entry("pivot", [98, 101]),
      result: {
        levels: [98, 101],
        levelScopes: [
          { kind: "span" as const, from: 500, to: 900 },
          { kind: "span" as const, from: 500, to: 900 },
        ],
      },
    };
    expect(overlayPriceLevels([pivot], win)).toEqual([]);
    // the window reaches the period's first bar, so the levels count again
    expect(overlayPriceLevels([pivot], { from: 480, to: 500 })).toEqual([98, 101]);
  });

  it("keeps a level with no scope everywhere", () => {
    const e = {
      ...entry("auto-sr", [90, 120]),
      result: {
        levels: [90, 120],
        levelScopes: [undefined, { kind: "touches" as const, bars: [120] }],
      },
    };
    expect(overlayPriceLevels([e], win)).toEqual([90, 120]);
  });

  it("is inclusive at the window edges", () => {
    const e = {
      ...entry("auto-sr", [90]),
      result: { levels: [90], levelScopes: [{ kind: "touches" as const, bars: [140] }] },
    };
    expect(overlayPriceLevels([e], win)).toEqual([90]);
    const late = {
      ...entry("auto-sr", [90]),
      result: { levels: [90], levelScopes: [{ kind: "touches" as const, bars: [141] }] },
    };
    expect(overlayPriceLevels([late], win)).toEqual([]);
  });
});

describe("auto S/R scope through the real indicator and the price fit", () => {
  /* Bars 0..9 carry a resistance zone at 112 (confirmed highs at bars 2 and 6).
     Bars 10..59 trade flat between 100 and 110, so the zone is only ever
     touched far back in history. The visible window is bars 40..59. */
  const bars: Bar[] = Array.from({ length: 60 }, (_, i) => {
    const h = i < 10 ? (i === 2 || i === 6 ? 112 : 108) : 110;
    return {
      t: 1_700_000_000_000 + i * 60_000,
      o: 105,
      h,
      l: 100,
      c: 105,
      v: 1,
    };
  });
  const viewport: Viewport = { width: 800, height: 600, priceAxisWidth: 66, timeAxisHeight: 22 };

  function fitWith(levels: readonly number[] | undefined): { min: number; max: number } {
    const time = createTimeScale();
    time.setViewport(viewport);
    time.setRange(40, 59);
    const price = createPriceScale();
    price.setViewport(viewport);
    fitPriceToVisible(price, bars, time, 0, undefined, levels);
    return price.range();
  }

  it("a zone touched only far back does not stretch the visible axis", () => {
    const def = indicatorById("auto-sr");
    if (!def) throw new Error("auto-sr indicator is not registered");
    const result = def.compute(bars, { swing: 1, tolerance: 0.5, max: 6 });
    expect(result.levels?.[0]).toBeCloseTo(112, 6);
    const entries = [
      { instance: { visible: true, pane: "overlay" }, def: { id: "auto-sr" }, result },
    ];
    // Without the window the zone is a candidate (it sits inside the reach cap).
    expect(overlayPriceLevels(entries)).toEqual([112]);
    expect(fitWith(overlayPriceLevels(entries)).max).toBeGreaterThan(fitWith(undefined).max);
    // With the visible window the zone is out of view and must not count.
    const onScreen = overlayPriceLevels(entries, { from: 40, to: 59 });
    expect(onScreen).toEqual([]);
    expect(fitWith(onScreen)).toEqual(fitWith(undefined));
  });
});
