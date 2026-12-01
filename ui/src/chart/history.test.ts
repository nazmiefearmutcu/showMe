/**
 * Series bookkeeping — poll merge, history paging, live-edge following and
 * the pan clamp. Pure functions; the Chart shell test covers the wiring.
 */
import { describe, expect, it } from "vitest";
import { clampPanRange, followShift, mergeLatestBars, prependOlderBars } from "./history";
import type { Bar } from "./types";

const bar = (t: number, c = t): Bar => ({ t, o: c, h: c, l: c, c, v: 1 });
const times = (bars: Bar[]) => bars.map((b) => b.t);

describe("mergeLatestBars", () => {
  it("keeps the older pages and takes the polled window from the poll", () => {
    const prev = [bar(1), bar(2), bar(3), bar(4, 40)];
    const next = [bar(3), bar(4, 44), bar(5)];
    const merged = mergeLatestBars(prev, next);
    expect(times(merged)).toEqual([1, 2, 3, 4, 5]);
    expect(merged[3].c).toBe(44); // the forming bar is refreshed
  });

  it("returns the poll as is when nothing older is loaded", () => {
    const next = [bar(3), bar(4)];
    expect(mergeLatestBars([], next)).toBe(next);
    expect(mergeLatestBars([bar(3), bar(4)], next)).toEqual(next);
    expect(mergeLatestBars([bar(7), bar(8)], next)).toBe(next);
  });

  it("does not paper over an empty poll with stale bars", () => {
    expect(mergeLatestBars([bar(1), bar(2)], [])).toEqual([]);
  });
});

describe("prependOlderBars", () => {
  it("adds only bars older than the first loaded bar and reports the index shift", () => {
    const current = [bar(10), bar(11)];
    const { bars, added } = prependOlderBars(current, [bar(9), bar(8), bar(10), bar(11)]);
    expect(times(bars)).toEqual([8, 9, 10, 11]);
    expect(added).toBe(2);
  });

  it("adds nothing when the page holds no older bar (server without paging)", () => {
    const current = [bar(10), bar(11)];
    const out = prependOlderBars(current, [bar(10), bar(11)]);
    expect(out.added).toBe(0);
    expect(out.bars).toBe(current);
    expect(prependOlderBars(current, []).added).toBe(0);
    expect(prependOlderBars([], [bar(1)]).added).toBe(0);
  });
});

describe("followShift", () => {
  it("advances with new bars while the newest bar is on screen — margin kept", () => {
    // newest bar index 299; the view ends at 320 (a 21-bar right margin)
    expect(followShift(299, 300, 320)).toBe(1);
    expect(followShift(299, 302, 299)).toBe(3);
  });

  it("stays put when the view is parked in history or nothing was added", () => {
    expect(followShift(299, 300, 250)).toBe(0);
    expect(followShift(299, 299, 320)).toBe(0);
    expect(followShift(-1, 299, 100)).toBe(0);
    expect(followShift(Number.NaN, 300, 320)).toBe(0);
  });
});

describe("clampPanRange", () => {
  it("lets the view run into the future but keeps a slice of bars visible", () => {
    // 300 bars, a 100-bar window: at most 90 bars of empty future
    expect(clampPanRange(250, 350, 300)).toBeNull();
    expect(clampPanRange(295, 395, 300)).toEqual({ from: 289, to: 389 });
  });

  it("does the same on the history side", () => {
    expect(clampPanRange(-50, 50, 300)).toBeNull();
    expect(clampPanRange(-99, 1, 300)).toEqual({ from: -90, to: 10 });
  });

  it("ignores degenerate input", () => {
    expect(clampPanRange(0, 0, 300)).toBeNull();
    expect(clampPanRange(0, 100, 0)).toBeNull();
    expect(clampPanRange(Number.NaN, 100, 300)).toBeNull();
  });
});
