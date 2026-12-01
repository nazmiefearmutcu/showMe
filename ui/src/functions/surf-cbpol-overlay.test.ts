import { describe, expect, it } from "vitest";
import type { SurfGrid } from "./surf-catalogue";
import { cbpolOverlayNote, cbpolPoints, contractPathPoints } from "./surf-cbpol-overlay";

const grid: SurfGrid = {
  x: [0, 1, 2],
  y: [0, 1],
  x_labels: ["2026-10-01", "2026-10-02", "2026-12-01"],
  y_labels: ["ZQ Oct", "ZQ Dec"],
  z: [
    [4.3, 4.4, 4.2],
    [null, 4.1, 4.0],
  ],
};

const overlay = {
  status: "ok",
  label: "BIS CBPOL US policy rate (%)",
  as_of: "2026-10-02",
  series: [
    { date: "2026-10-02", rate: 4.5 },
    { date: "2026-10-01", rate: 4.25 },
    { date: "2026-10-03", rate: Number.NaN },
  ],
};

const DAY = 86_400_000;
const t0 = Date.parse("2026-10-01T00:00:00Z");

describe("cbpolPoints", () => {
  it("returns the published observations oldest first and drops non-finite rates", () => {
    expect(cbpolPoints(overlay)).toEqual([
      { t: t0, v: 4.25 },
      { t: t0 + DAY, v: 4.5 },
    ]);
  });

  it("is empty when the overlay is unavailable, never a constant", () => {
    expect(cbpolPoints({ status: "unavailable", reason: "BIS down", series: [] })).toEqual([]);
    expect(cbpolPoints(null)).toEqual([]);
  });
});

describe("contractPathPoints", () => {
  it("returns one contract's implied path with gaps as null, not zero", () => {
    expect(contractPathPoints(grid, "ZQ Dec")).toEqual([
      { t: t0, v: null },
      { t: t0 + DAY, v: 4.1 },
      { t: Date.parse("2026-12-01T00:00:00Z"), v: 4.0 },
    ]);
  });

  it("is empty for a label the surface does not list", () => {
    expect(contractPathPoints(grid, "ZQ Feb")).toEqual([]);
    expect(contractPathPoints(grid, null)).toEqual([]);
  });
});

describe("cbpolOverlayNote", () => {
  it("names the source and as-of, or the reason the overlay is not drawn", () => {
    expect(cbpolOverlayNote(overlay)).toMatch(/BIS CBPOL US policy rate, as of 2026-10-02/);
    expect(cbpolOverlayNote({ status: "unavailable", reason: "BIS down" })).toMatch(/BIS down/);
    expect(cbpolOverlayNote(null)).toBeNull();
  });
});
