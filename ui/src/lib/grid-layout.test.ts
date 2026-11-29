/**
 * Grid layout storage: per-scope widths and order, sanitised reads, the
 * debounced saver, and the order helpers used by WATCH and MOST.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_GRID_LAYOUT,
  GRID_LAYOUT_KEY,
  createGridLayoutSaver,
  fullColumnOrder,
  moveKey,
  readGridLayout,
  resolveMovableOrder,
  writeGridLayout,
} from "./grid-layout";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("grid layout storage", () => {
  it("returns the empty layout when nothing is stored", () => {
    expect(readGridLayout("list-a")).toEqual(EMPTY_GRID_LAYOUT);
  });

  it("writes one scope without disturbing the others", () => {
    writeGridLayout("list-a", { widths: { last: 120 }, order: ["volume", "last"] });
    writeGridLayout("list-b", { widths: { source: 80 }, order: [] });
    expect(readGridLayout("list-a")).toEqual({
      widths: { last: 120 },
      order: ["volume", "last"],
    });
    expect(readGridLayout("list-b")).toEqual({ widths: { source: 80 }, order: [] });
  });

  it("drops corrupt entries instead of trusting them", () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        "list-a": {
          widths: { last: "wide", volume: -4, notional: 99.6, bad: Number.NaN },
          order: ["x", 3, "x", "y"],
        },
      }),
    );
    expect(readGridLayout("list-a")).toEqual({
      widths: { notional: 100 },
      order: ["x", "y"],
    });
  });

  it("falls back to the empty layout when the stored JSON is unreadable", () => {
    localStorage.setItem(GRID_LAYOUT_KEY, "{not json");
    expect(readGridLayout("list-a")).toEqual(EMPTY_GRID_LAYOUT);
    // A write over corrupt storage starts a fresh map rather than throwing.
    expect(() =>
      writeGridLayout("list-a", { widths: { last: 90 }, order: [] }),
    ).not.toThrow();
    expect(readGridLayout("list-a").widths).toEqual({ last: 90 });
  });

  it("does not throw when storage rejects the write", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() =>
      writeGridLayout("list-a", { widths: { last: 90 }, order: [] }),
    ).not.toThrow();
  });
});

describe("grid layout saver", () => {
  it("debounces a burst of queued layouts into one write of the latest value", () => {
    vi.useFakeTimers();
    const saver = createGridLayoutSaver(250);
    saver.queue("list-a", { widths: { last: 100 }, order: [] });
    saver.queue("list-a", { widths: { last: 110 }, order: [] });
    saver.queue("list-a", { widths: { last: 120 }, order: [] });
    // Nothing is stored until the debounce window passes.
    expect(localStorage.getItem(GRID_LAYOUT_KEY)).toBeNull();
    vi.advanceTimersByTime(249);
    expect(localStorage.getItem(GRID_LAYOUT_KEY)).toBeNull();
    vi.advanceTimersByTime(1);
    expect(readGridLayout("list-a").widths).toEqual({ last: 120 });
  });

  it("flush writes a pending layout immediately", () => {
    vi.useFakeTimers();
    const saver = createGridLayoutSaver(250);
    saver.queue("list-a", { widths: { volume: 70 }, order: [] });
    saver.flush();
    expect(readGridLayout("list-a").widths).toEqual({ volume: 70 });
    // Nothing is left to write when the timer would have fired.
    vi.advanceTimersByTime(500);
    expect(readGridLayout("list-a").widths).toEqual({ volume: 70 });
  });

  it("cancel drops the pending write", () => {
    vi.useFakeTimers();
    const saver = createGridLayoutSaver(250);
    saver.queue("list-a", { widths: { volume: 70 }, order: [] });
    saver.cancel();
    vi.advanceTimersByTime(500);
    expect(readGridLayout("list-a")).toEqual(EMPTY_GRID_LAYOUT);
  });
});

describe("column order helpers", () => {
  const declared = ["last", "change_pct", "label", "volume"];

  it("uses the declared order when nothing is saved", () => {
    expect(resolveMovableOrder(declared, undefined)).toEqual(declared);
  });

  it("applies the saved order, drops unknown keys and appends new declared keys", () => {
    expect(resolveMovableOrder(declared, ["volume", "gone", "label"])).toEqual([
      "volume",
      "label",
      "last",
      "change_pct",
    ]);
  });

  it("moves one key by one place and leaves the ends alone", () => {
    expect(moveKey(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveKey(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(moveKey(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
    expect(moveKey(["a", "b", "c"], "c", 1)).toEqual(["a", "b", "c"]);
    expect(moveKey(["a", "b", "c"], "zz", 1)).toEqual(["a", "b", "c"]);
  });

  it("keeps pinned columns at the edges", () => {
    expect(fullColumnOrder(["symbol"], ["last", "volume"], ["actions", "remove"])).toEqual([
      "symbol",
      "last",
      "volume",
      "actions",
      "remove",
    ]);
  });
});
