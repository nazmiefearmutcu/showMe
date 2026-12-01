/**
 * WLT activity filters: an unclassified row is never counted as OTHER.
 *
 * Pins:
 *  - the Unclassified filter matches only rows the parser could not classify;
 *  - the Other filter matches classified OTHER rows and no unclassified ones;
 *  - All keeps every row.
 */
import { describe, expect, it } from "vitest";
import { rowMatchesType } from "./WLT";

describe("rowMatchesType", () => {
  const classifiedOther = { hash: "a", classified: true, type: "OTHER" };
  const unclassified = { hash: "b", classified: false, type: "UNCLASSIFIED" };
  const swap = { hash: "c", classified: true, type: "SWAP" };

  it("All keeps every row", () => {
    expect(rowMatchesType(classifiedOther, "ALL")).toBe(true);
    expect(rowMatchesType(unclassified, "ALL")).toBe(true);
  });

  it("Unclassified matches only the rows the parser could not classify", () => {
    expect(rowMatchesType(unclassified, "UNCLASSIFIED")).toBe(true);
    expect(rowMatchesType(classifiedOther, "UNCLASSIFIED")).toBe(false);
    expect(rowMatchesType(swap, "UNCLASSIFIED")).toBe(false);
  });

  it("Other matches classified OTHER rows and never unclassified ones", () => {
    expect(rowMatchesType(classifiedOther, "OTHER")).toBe(true);
    expect(rowMatchesType(unclassified, "OTHER")).toBe(false);
  });

  it("type filters match their own classified rows", () => {
    expect(rowMatchesType(swap, "SWAP")).toBe(true);
    expect(rowMatchesType(swap, "SEND")).toBe(false);
  });
});
