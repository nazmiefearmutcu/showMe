/**
 * Time anchoring — a drawing belongs to moments in time, not to bar numbers.
 *
 * Bars here are one minute apart unless a test builds its own series, so an
 * index maps to a timestamp by simple arithmetic and every expectation can
 * be checked by hand.
 */
import { describe, expect, it } from "vitest";
import {
  barSpacingMs,
  createDrawing,
  indexToTime,
  reindexDrawings,
  shiftDrawingIndices,
  stampDrawing,
  stampPoints,
  timeToIndex,
  type Drawing,
  type TimedBar,
} from "./drawings";

const MIN = 60_000;
const T0 = 1_700_000_000_000;
/** `count` one-minute bars; bar i opens at T0 + (first + i) minutes. */
const series = (count: number, first = 0): TimedBar[] =>
  Array.from({ length: count }, (_, i) => ({ t: T0 + (first + i) * MIN }));

describe("index ↔ time", () => {
  const bars = series(10);

  it("maps whole and fractional indices inside the series", () => {
    expect(indexToTime(bars, 0)).toBe(T0);
    expect(indexToTime(bars, 9)).toBe(T0 + 9 * MIN);
    expect(indexToTime(bars, 2.5)).toBe(T0 + 2.5 * MIN);
    expect(timeToIndex(bars, T0 + 2.5 * MIN)).toBeCloseTo(2.5, 10);
    expect(timeToIndex(bars, T0 + 9 * MIN)).toBe(9);
  });

  it("extrapolates past both ends with the bar spacing", () => {
    expect(indexToTime(bars, -3)).toBe(T0 - 3 * MIN);
    expect(indexToTime(bars, 12)).toBe(T0 + 12 * MIN);
    expect(timeToIndex(bars, T0 - 3 * MIN)).toBeCloseTo(-3, 10);
    expect(timeToIndex(bars, T0 + 12 * MIN)).toBeCloseTo(12, 10);
  });

  it("round-trips any index", () => {
    for (const index of [-7.25, 0, 0.1, 4, 8.999, 9, 15.5]) {
      const t = indexToTime(bars, index) as number;
      expect(timeToIndex(bars, t)).toBeCloseTo(index, 9);
    }
  });

  it("interpolates across a gap (weekend, session break) instead of jumping", () => {
    // bars at minute 0, 1, then a 60-minute gap, then 61, 62
    const gapped = [0, 1, 61, 62].map((m) => ({ t: T0 + m * MIN }));
    expect(timeToIndex(gapped, T0 + 31 * MIN)).toBeCloseTo(1.5, 10); // halfway through the gap
    expect(indexToTime(gapped, 1.5)).toBe(T0 + 31 * MIN);
    // the typical spacing ignores the one large gap
    expect(barSpacingMs(gapped)).toBe(MIN);
  });

  it("answers null when there is nothing to measure against", () => {
    expect(indexToTime([], 3)).toBeNull();
    expect(timeToIndex([], T0)).toBeNull();
    expect(indexToTime(bars, Number.NaN)).toBeNull();
    // a single bar has no spacing: its own index is known, nothing else is
    const one = series(1);
    expect(indexToTime(one, 0)).toBe(T0);
    expect(indexToTime(one, 2)).toBeNull();
    expect(timeToIndex(one, T0 + MIN)).toBeNull();
    expect(barSpacingMs(one)).toBe(0);
  });
});

function trend(i1: number, i2: number, bars: TimedBar[]): Drawing {
  const points = stampPoints(
    [
      { index: i1, price: 10 },
      { index: i2, price: 20 },
    ],
    bars,
  );
  return createDrawing("trend", points) as Drawing;
}

describe("stamping", () => {
  it("gives a new drawing the time of each anchor", () => {
    const d = trend(2, 5.5, series(10));
    expect(d.p1).toEqual({ index: 2, price: 10, t: T0 + 2 * MIN });
    expect(d.p2).toEqual({ index: 5.5, price: 20, t: T0 + 5.5 * MIN });
  });

  it("re-stamps after a move and leaves a price-only line alone", () => {
    const bars = series(10);
    const moved = stampDrawing({ ...trend(2, 5, bars), p1: { index: 4, price: 10 } }, bars);
    expect(moved.p1?.t).toBe(T0 + 4 * MIN);
    const hline: Drawing = { id: "h", kind: "hline", price: 42 };
    expect(stampDrawing(hline, bars)).toEqual(hline);
    expect(stampDrawing(hline, [])).toBe(hline);
  });
});

describe("reindexDrawings", () => {
  it("keeps a drawing on its candles when the loaded window slides", () => {
    const before = series(300); // minutes 0..299
    const d = trend(100, 250, before);
    // the app is reopened 50 bars later: the newest 300 are minutes 50..349
    const after = series(300, 50);
    const [moved] = reindexDrawings([d], after);
    expect(moved.p1?.index).toBeCloseTo(50, 9);
    expect(moved.p2?.index).toBeCloseTo(200, 9);
    expect(moved.p1?.t).toBe(d.p1?.t); // the remembered time never changes
    expect(indexToTime(after, moved.p1?.index as number)).toBe(T0 + 100 * MIN);
  });

  it("places an anchor older than the loaded window where its bar will be", () => {
    const d = trend(10, 290, series(300));
    const [moved] = reindexDrawings([d], series(300, 200)); // minutes 200..499
    expect(moved.p1?.index).toBeCloseTo(-190, 9); // off the left edge, not clamped
    expect(moved.p2?.index).toBeCloseTo(90, 9);
  });

  it("maps onto another timeframe by time", () => {
    const d = trend(60, 180, series(300)); // minute bars: +60 min and +180 min
    const fiveMinute = Array.from({ length: 100 }, (_, i) => ({ t: T0 + i * 5 * MIN }));
    const [moved] = reindexDrawings([d], fiveMinute);
    expect(moved.p1?.index).toBeCloseTo(12, 9);
    expect(moved.p2?.index).toBeCloseTo(36, 9);
  });

  it("returns the same array when nothing moved", () => {
    const bars = series(300);
    const list = [trend(100, 250, bars), { id: "h", kind: "hline", price: 5 } as Drawing];
    expect(reindexDrawings(list, bars)).toBe(list);
    expect(reindexDrawings(list, [])).toBe(list);
    const empty: Drawing[] = [];
    expect(reindexDrawings(empty, bars)).toBe(empty);
  });

  it("adopts a time for anchors saved before times existed, without moving them", () => {
    const bars = series(300);
    const legacy: Drawing = {
      id: "old",
      kind: "trend",
      p1: { index: 100, price: 10 },
      p2: { index: 250, price: 20 },
    };
    const [upgraded] = reindexDrawings([legacy], bars);
    expect(upgraded.p1).toEqual({ index: 100, price: 10, t: T0 + 100 * MIN });
    expect(upgraded.p2?.index).toBe(250);
    // and from then on it follows time
    const [later] = reindexDrawings([upgraded], series(300, 50));
    expect(later.p1?.index).toBeCloseTo(50, 9);
  });
});

describe("shiftDrawingIndices", () => {
  it("moves indices and keeps the remembered times (a page spliced in front)", () => {
    const bars = series(300);
    const d = trend(100, 250, bars);
    const shifted = shiftDrawingIndices(d, 500);
    expect(shifted.p1).toEqual({ index: 600, price: 10, t: d.p1?.t });
    expect(shifted.p2?.index).toBe(750);
    // the bars now start 500 minutes earlier: nothing is left to correct
    const paged = series(800, -500);
    expect(reindexDrawings([shifted], paged)).toEqual([shifted]);
    expect(shiftDrawingIndices(d, 0)).toBe(d);
  });
});
