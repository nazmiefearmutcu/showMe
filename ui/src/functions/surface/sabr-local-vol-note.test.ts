/**
 * The SABR local-vol view is always labelled an approximation after the SABR fit, and it
 * states how many cells are n/a. It is never presented as a read of the provider grid.
 */
import { describe, expect, it } from "vitest";
import { sabrLocalVolCoverageNote } from "./surface-capabilities";

describe("sabrLocalVolCoverageNote", () => {
  it("labels a complete SABR-based grid as an approximation after the fit", () => {
    const note = sabrLocalVolCoverageNote([
      [0.2, 0.21],
      [0.22, 0.23],
    ]);
    expect(note).toMatch(/^Approximation: Dupire recomputed on the SABR fitted surface/);
    expect(note).not.toMatch(/cells n\/a/);
  });

  it("counts the cells left n/a and never extrapolates them", () => {
    const note = sabrLocalVolCoverageNote([
      [0.2, null],
      [null, null],
    ]);
    expect(note).toMatch(/Approximation: Dupire recomputed on the SABR fitted surface/);
    expect(note).toMatch(
      /3 of 4 cells n\/a where no SABR fit exists or outside its band\./,
    );
  });

  it("still labels an empty grid", () => {
    expect(sabrLocalVolCoverageNote([])).toMatch(/^Approximation:/);
  });
});
