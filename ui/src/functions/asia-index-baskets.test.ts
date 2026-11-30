import { describe, expect, it } from "vitest";
import { BASKET_OPTIONS, basketPartialNote } from "./asia-model";

describe("ASIA index basket options and subset note", () => {
  it("lists the index baskets after the regional ones", () => {
    const ids = BASKET_OPTIONS.map((b) => b.id);
    expect(ids).toEqual(expect.arrayContaining(["djia", "ndx"]));
    expect(ids.indexOf("djia")).toBeGreaterThan(ids.indexOf("us_megacaps"));
  });

  it("names the subset when the backend marks a basket partial", () => {
    expect(basketPartialNote({ partial: true, listed: 29, official_count: 100 })).toBe(
      "Curated subset: 29 of 100 index members are bundled. This is not the full index.",
    );
  });

  it("returns no note for a full basket, a regional basket or missing counts", () => {
    expect(
      basketPartialNote({ partial: false, listed: 30, official_count: 30 }),
    ).toBeNull();
    expect(
      basketPartialNote({ partial: false, listed: 10, official_count: null }),
    ).toBeNull();
    expect(basketPartialNote({ partial: true, listed: 29 })).toBeNull();
    expect(basketPartialNote(null)).toBeNull();
    expect(basketPartialNote(undefined)).toBeNull();
  });
});
