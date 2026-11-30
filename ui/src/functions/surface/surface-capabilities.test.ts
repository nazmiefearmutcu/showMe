import { describe, expect, it } from "vitest";
import {
  localVolCoverageNote,
  surfaceCapabilities,
  sparseGridWarning,
  surfaceCoverage,
  unsupportedViewsNote,
} from "./surface-capabilities";

describe("surfaceCapabilities", () => {
  it("offers every view for a full grid and names nothing as unsupported", () => {
    const cap = surfaceCapabilities({
      x: [1, 2],
      y: [1, 2],
      z: [
        [1, 2],
        [3, 4],
      ],
    });
    expect(cap.views).toEqual(["3d", "heat", "lines", "table"]);
    expect(unsupportedViewsNote(cap)).toBeNull();
  });

  it("keeps only lines and table for a single curve, with the reason for 3D and heat", () => {
    const cap = surfaceCapabilities({ x: [1, 2, 3], y: [1], z: [[1, 2, 3]] });
    expect(cap.views).toEqual(["lines", "table"]);
    expect(cap.unsupportedReason["3d"]).toMatch(/single curve/);
    expect(unsupportedViewsNote(cap)).toMatch(/3D:/);
  });

  it("offers only the table when no cell is finite, and says every cell is a gap", () => {
    const cap = surfaceCapabilities({
      x: [1, 2],
      y: [1, 2],
      z: [
        [null, null],
        [null, null],
      ],
    });
    expect(cap.views).toEqual(["table"]);
    expect(cap.unsupportedReason.lines).toMatch(/every cell is a gap/);
  });

  it("reports no data for a missing grid", () => {
    expect(surfaceCapabilities(null).views).toEqual([]);
  });
});

describe("surfaceCoverage and local vol note", () => {
  it("counts finite cells and gaps without treating gaps as values", () => {
    expect(surfaceCoverage([[1, null, NaN]])).toEqual({ total: 3, finite: 1, gaps: 2 });
  });

  it("states the n/a count for a sparse local-vol grid and nothing for a full one", () => {
    expect(localVolCoverageNote([[0.3, null, 0.32]])).toBe(
      "1 of 3 cells n/a: sparse IV grid, derived not extrapolated.",
    );
    expect(localVolCoverageNote([[0.3, 0.31]])).toBeNull();
  });
});

describe("sparseGridWarning", () => {
  it("returns null for a dense grid", () => {
    expect(
      sparseGridWarning([
        [0.2, 0.21, 0.22, 0.23],
        [0.2, 0.21, null, 0.23],
      ]),
    ).toBeNull();
  });

  it("returns null for an empty grid", () => {
    expect(sparseGridWarning([])).toBeNull();
  });

  it("flags a grid at or above a quarter gaps and names the count and share", () => {
    const text = sparseGridWarning([
      [0.2, null, null, 0.23],
      [0.2, 0.21, 0.22, 0.23],
    ]);
    expect(text).toMatch(/^Sparse grid: 2 of 8 cells \(25%\)/);
    expect(text).toMatch(/not extrapolated/);
  });

  it("does not flag a grid just below the threshold", () => {
    expect(
      sparseGridWarning([
        [0.2, null, 0.22, 0.23],
        [0.2, 0.21, 0.22, 0.23],
        [0.2, 0.21, 0.22, 0.23],
        [0.2, 0.21, 0.22, 0.23],
      ]),
    ).toBeNull();
  });
});
