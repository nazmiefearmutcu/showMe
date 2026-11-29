import { describe, expect, it } from "vitest";
import { overlayPriceLevels, type OverlayLevelEntry } from "./overlay-levels";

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
