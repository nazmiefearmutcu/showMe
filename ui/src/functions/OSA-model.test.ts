/**
 * OSA model helpers: templates built from the entered spot / width / shift /
 * lots, the local strategy library, and the target-day slider bound.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  LIBRARY_KEY,
  buildTemplateLegs,
  deleteStrategy,
  maxTargetDays,
  readLibrary,
  saveStrategy,
  type SavedStrategy,
} from "./OSA-model";

const LEG = { qty: 1, strike: 100, type: "CALL" as const, expiry: null, vol: null };

describe("buildTemplateLegs", () => {
  it("fills strikes from the entered spot, width and shift", () => {
    const legs = buildTemplateLegs("bullCall", { spot: 100, width: 5, shift: 2, lots: 1 });
    expect(legs).toEqual([
      { qty: 1, strike: 102, type: "CALL", expiry: null, vol: null },
      { qty: -1, strike: 107, type: "CALL", expiry: null, vol: null },
    ]);
  });

  it("never invents a spot: with no spot every strike is null", () => {
    const legs = buildTemplateLegs("straddle", { spot: null, width: 5, shift: 0, lots: 1 });
    expect(legs?.every((l) => l.strike === null)).toBe(true);
    expect(legs?.every((l) => l.expiry === null && l.vol === null)).toBe(true);
  });

  it("leaves strikes null when no width is entered", () => {
    const legs = buildTemplateLegs("bearPut", { spot: 50, width: null, shift: 0, lots: 1 });
    expect(legs?.every((l) => l.strike === null)).toBe(true);
  });

  it("scales the quantity by the lots and keeps the side", () => {
    const legs = buildTemplateLegs("condor", { spot: 100, width: 5, shift: 0, lots: 3 });
    expect(legs?.map((l) => l.qty)).toEqual([3, -3, -3, 3]);
    expect(legs?.map((l) => l.strike)).toEqual([90, 95, 105, 110]);
  });

  it("treats a non-positive or fractional lot count as a whole number of at least one", () => {
    expect(
      buildTemplateLegs("straddle", { spot: 100, width: 5, shift: 0, lots: 0 })?.[0].qty,
    ).toBe(1);
    expect(
      buildTemplateLegs("straddle", { spot: 100, width: 5, shift: 0, lots: 2.4 })?.[0].qty,
    ).toBe(2);
  });

  it("returns null for an unknown template", () => {
    expect(
      buildTemplateLegs("nope", { spot: 100, width: 5, shift: 0, lots: 1 }),
    ).toBeNull();
  });

  it("never produces a zero or negative strike", () => {
    const legs = buildTemplateLegs("condor", { spot: 4, width: 5, shift: 0, lots: 1 });
    expect(legs?.every((l) => l.strike === null || l.strike > 0)).toBe(true);
  });
});

describe("strategy library", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("saves, reads back and deletes a named strategy", () => {
    const saved = saveStrategy(
      [],
      "  Bull spread  ",
      [LEG],
      "bullCall",
      new Date("2026-11-29T10:00:00Z"),
    );
    expect(saved.persisted).toBe(true);
    expect(saved.error).toBeNull();
    expect(saved.items[0].name).toBe("Bull spread");
    expect(readLibrary()).toHaveLength(1);
    const removed = deleteStrategy(saved.items, "Bull spread");
    expect(removed.items).toHaveLength(0);
    expect(readLibrary()).toHaveLength(0);
  });

  it("refuses an empty name without writing", () => {
    const res = saveStrategy([], "   ", [LEG], "custom");
    expect(res.error).toMatch(/name/i);
    expect(res.persisted).toBe(false);
    expect(localStorage.getItem(LIBRARY_KEY)).toBeNull();
  });

  it("refuses to save an empty strategy", () => {
    const res = saveStrategy([], "Empty", [], "custom");
    expect(res.error).toMatch(/leg/i);
  });

  it("replaces an entry with the same name instead of duplicating it", () => {
    const first = saveStrategy([], "A", [LEG], "custom").items;
    const second = saveStrategy(first, "A", [{ ...LEG, strike: 120 }], "custom").items;
    expect(second).toHaveLength(1);
    expect(second[0].legs[0].strike).toBe(120);
  });

  it("reports an unavailable storage honestly and keeps the session list", () => {
    const failing = {
      setItem: () => {
        throw new Error("quota");
      },
    };
    const res = saveStrategy([], "Session only", [LEG], "custom", new Date(), failing);
    expect(res.persisted).toBe(false);
    expect(res.error).toMatch(/session only/i);
    expect(res.items).toHaveLength(1);
  });

  it("drops a corrupt stored entry instead of repairing it with a default", () => {
    localStorage.setItem(
      LIBRARY_KEY,
      JSON.stringify([
        {
          name: "Good",
          savedAt: "",
          preset: "custom",
          legs: [{ qty: 1, strike: 100, type: "CALL", expiry: 0.25, vol: 0.3 }],
        },
        {
          name: "Bad leg",
          savedAt: "",
          preset: "custom",
          legs: [{ qty: 1, strike: 100, type: "STRADDLE" }],
        },
        { name: "", legs: [] },
      ]),
    );
    const items = readLibrary();
    expect(items.map((s: SavedStrategy) => s.name)).toEqual(["Good"]);
    expect(items[0].legs[0].vol).toBe(0.3);
  });

  it("keeps a missing strike or vol as null, never 100 or 0.25", () => {
    localStorage.setItem(
      LIBRARY_KEY,
      JSON.stringify([
        { name: "Gap", savedAt: "", preset: "custom", legs: [{ qty: -1, type: "PUT" }] },
      ]),
    );
    const [item] = readLibrary();
    expect(item.legs[0].strike).toBeNull();
    expect(item.legs[0].vol).toBeNull();
    expect(item.legs[0].expiry).toBeNull();
  });

  it("returns an empty list when the stored JSON is not an array", () => {
    localStorage.setItem(LIBRARY_KEY, "{not json");
    expect(readLibrary()).toEqual([]);
  });
});

describe("maxTargetDays", () => {
  it("is the first expiry in whole days", () => {
    expect(maxTargetDays(0.25)).toBe(91);
    expect(maxTargetDays(1)).toBe(365);
  });

  it("is null without a valid expiry (no range is invented)", () => {
    expect(maxTargetDays(null)).toBeNull();
    expect(maxTargetDays(0)).toBeNull();
    expect(maxTargetDays(Number.NaN)).toBeNull();
  });
});
