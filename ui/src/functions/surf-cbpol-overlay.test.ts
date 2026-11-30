import { describe, expect, it } from "vitest";
import type { SurfaceData } from "@/viz";
import type { SurfGrid } from "./surf-catalogue";
import { cbpolOverlayNote, cbpolRowFor, withCbpolOverlay } from "./surf-cbpol-overlay";

const grid: SurfGrid = {
  x: [0, 1, 2],
  y: [0],
  x_labels: ["2026-10-01", "2026-10-02", "2026-12-01"],
  y_labels: ["ZQ Oct"],
  z: [[4.3, 4.4, 4.2]],
};

const data: SurfaceData = {
  x: [0, 1, 2],
  y: [0],
  z: grid.z,
  xLabel: "Date",
  yLabel: "Contract",
  zLabel: "Implied rate",
  xTickLabels: grid.x_labels,
  yTickLabels: grid.y_labels,
};

const overlay = {
  status: "ok",
  label: "BIS CBPOL US policy rate (%)",
  as_of: "2026-10-02",
  series: [
    { date: "2026-10-01", rate: 4.25 },
    { date: "2026-10-02", rate: 4.5 },
  ],
};

describe("cbpolRowFor", () => {
  it("carries the latest observation on or before each date, and leaves a gap beyond 31 days", () => {
    expect(cbpolRowFor(grid.x_labels, overlay)).toEqual([4.25, 4.5, null]);
  });

  it("is all gaps when there is no overlay series", () => {
    expect(cbpolRowFor(grid.x_labels, { status: "unavailable", series: [] })).toEqual([
      null,
      null,
      null,
    ]);
  });
});

describe("withCbpolOverlay", () => {
  it("appends the CBPOL row as a second line on the policy surface", () => {
    const out = withCbpolOverlay(data, grid, overlay);
    expect(out?.y).toEqual([0, 1]);
    expect(out?.z[1]).toEqual([4.25, 4.5, null]);
    expect(out?.yTickLabels).toEqual(["ZQ Oct", "BIS CBPOL US policy rate (%)"]);
  });

  it("returns the surface unchanged when the overlay is unavailable", () => {
    expect(
      withCbpolOverlay(data, grid, { status: "unavailable", reason: "BIS down" }),
    ).toBe(data);
  });

  it("names the source and as-of, or the reason the overlay is not drawn", () => {
    expect(cbpolOverlayNote(overlay)).toMatch(/BIS CBPOL US policy rate, as of 2026-10-02/);
    expect(cbpolOverlayNote({ status: "unavailable", reason: "BIS down" })).toMatch(
      /BIS down/,
    );
  });
});
