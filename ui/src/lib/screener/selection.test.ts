import { describe, expect, it } from "vitest";
import { nextSelection, rangeSymbols } from "./selection";

const ORDER = ["AAPL", "MSFT", "NVDA", "AMZN", "GOOG"];

describe("rangeSymbols", () => {
  it("returns the inclusive run from anchor to target in both directions", () => {
    expect(rangeSymbols(ORDER, "MSFT", "AMZN")).toEqual(["MSFT", "NVDA", "AMZN"]);
    expect(rangeSymbols(ORDER, "AMZN", "MSFT")).toEqual(["MSFT", "NVDA", "AMZN"]);
  });

  it("collapses to the target when there is no anchor or the anchor is off the page", () => {
    expect(rangeSymbols(ORDER, null, "NVDA")).toEqual(["NVDA"]);
    expect(rangeSymbols(ORDER, "TSLA", "NVDA")).toEqual(["NVDA"]);
  });

  it("returns only the target when it is not on the page", () => {
    expect(rangeSymbols(ORDER, "AAPL", "TSLA")).toEqual(["TSLA"]);
  });
});

describe("nextSelection", () => {
  it("toggles a single row on a plain click", () => {
    const once = nextSelection(new Set(), ORDER, null, "NVDA", false);
    expect([...once]).toEqual(["NVDA"]);
    const twice = nextSelection(once, ORDER, "NVDA", "NVDA", false);
    expect(twice.size).toBe(0);
  });

  it("adds the range on shift click and keeps earlier selections", () => {
    const start = new Set(["GOOG"]);
    const next = nextSelection(start, ORDER, "AAPL", "NVDA", true);
    expect([...next].sort()).toEqual(["AAPL", "GOOG", "MSFT", "NVDA"].sort());
  });

  it("treats shift without an anchor as a plain toggle", () => {
    const next = nextSelection(new Set(), ORDER, null, "MSFT", true);
    expect([...next]).toEqual(["MSFT"]);
  });
});
