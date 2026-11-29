/**
 * Shared overlay helpers used by ECST and DEXP: candidates, the stop-at-cap
 * toggle and the index-100 rule. Pure logic, no DOM.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_OVERLAYS,
  activeOverlayIds,
  chooseNormalize,
  isOverlayFull,
  overlayCandidates,
  toggleOverlayId,
} from "./series-overlays";
import { chooseNormalize as ecstChooseNormalize } from "./ECST-model";

const OPTIONS = [
  { value: "A" },
  { value: "B" },
  { value: "C" },
  { value: "D" },
  { value: "E" },
];

describe("overlay candidates", () => {
  it("excludes the main and compare series so each id is plotted once", () => {
    expect(overlayCandidates(OPTIONS, ["A", "off"]).map((o) => o.value)).toEqual([
      "B",
      "C",
      "D",
      "E",
    ]);
  });

  it("ignores empty and missing exclusions", () => {
    expect(overlayCandidates(OPTIONS, [null, undefined, ""])).toHaveLength(5);
  });
});

describe("overlay toggle", () => {
  it("adds and removes one id", () => {
    expect(toggleOverlayId([], "B")).toEqual(["B"]);
    expect(toggleOverlayId(["B", "C"], "B")).toEqual(["C"]);
  });

  it("refuses a new id at the cap instead of dropping an existing one", () => {
    const full = ["B", "C", "D", "E"];
    expect(toggleOverlayId(full, "A", 4)).toEqual(full);
    expect(toggleOverlayId(full, "A", 4)).not.toBe(full);
  });

  it("uses four as the default cap for ECST and eight is reachable for DEXP", () => {
    expect(DEFAULT_MAX_OVERLAYS).toBe(4);
    expect(toggleOverlayId(["1", "2", "3", "4", "5", "6", "7"], "8", 8)).toHaveLength(8);
  });

  it("reports the cap as full", () => {
    expect(isOverlayFull(["B", "C", "D", "E"], 4)).toBe(true);
    expect(isOverlayFull(["B"], 4)).toBe(false);
  });
});

describe("active overlay ids", () => {
  it("drops stale ids, keeps order, de-duplicates and caps", () => {
    const candidates = ["B", "C", "D", "E", "F"];
    expect(activeOverlayIds(["Z", "C", "B", "C", "D", "E", "F"], candidates, 4)).toEqual([
      "C",
      "B",
      "D",
      "E",
    ]);
  });
});

describe("index-100 rule", () => {
  it("rebases only when two or more series sit on the right axis", () => {
    expect(chooseNormalize([{ axis: "left" }, { axis: "right" }])).toBe("none");
    expect(chooseNormalize([{ axis: "left" }, { axis: "right" }, { axis: "right" }])).toBe(
      "index100",
    );
  });

  it("is the same rule ECST applies", () => {
    const series = [
      { axis: "left" as const },
      { axis: "right" as const },
      { axis: "right" as const },
    ];
    expect(ecstChooseNormalize(series)).toBe(chooseNormalize(series));
  });
});
