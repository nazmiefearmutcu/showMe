/**
 * Capability model for the shared surface views (3D, Heat, Lines, Table).
 *
 * Each pane used to hard-code its view list. This module derives, from the grid
 * a pane is about to draw, which views the grid can honestly support and why the
 * others are not offered. A view the data cannot carry is listed with a reason
 * (for example "needs at least 2 rows and 2 columns") instead of silently
 * disappearing, so the pane can state it next to the switch.
 *
 * Gaps (null or non-finite cells) are never counted as values; coverage reports
 * them separately so every pane can say how many cells were n/a.
 */
import type { SurfaceViewId } from "@/viz";

export const ALL_SURFACE_VIEWS: readonly SurfaceViewId[] = ["3d", "heat", "lines", "table"];

export interface SurfaceGridShape {
  x: readonly unknown[];
  y: readonly unknown[];
  z: readonly (readonly (number | null)[])[];
}

export interface SurfaceCapability {
  /** Views the surface can draw, in the canonical order. */
  views: SurfaceViewId[];
  /** Views the surface cannot draw, with the reason a pane can display. */
  unsupportedReason: Partial<Record<SurfaceViewId, string>>;
}

export interface SurfaceCoverage {
  total: number;
  finite: number;
  gaps: number;
}

/** Count finite cells, gaps and the total of a z grid. */
export function surfaceCoverage(
  z: readonly (readonly (number | null)[])[],
): SurfaceCoverage {
  let total = 0;
  let finite = 0;
  for (const row of z) {
    for (const cell of row) {
      total += 1;
      if (typeof cell === "number" && Number.isFinite(cell)) finite += 1;
    }
  }
  return { total, finite, gaps: total - finite };
}

/**
 * Views a grid can carry. A 2D surface needs at least two rows and two columns;
 * a degenerate grid is a curve, so only lines and table are meaningful. A grid
 * with no finite value supports nothing but the table, which shows the gaps.
 */
export function surfaceCapabilities(
  grid: SurfaceGridShape | null | undefined,
): SurfaceCapability {
  if (!grid) {
    return {
      views: [],
      unsupportedReason: Object.fromEntries(
        ALL_SURFACE_VIEWS.map((v) => [v, "No surface data was returned."]),
      ) as Partial<Record<SurfaceViewId, string>>,
    };
  }
  const coverage = surfaceCoverage(grid.z);
  const degenerate = grid.x.length < 2 || grid.y.length < 2;
  const reasons: Partial<Record<SurfaceViewId, string>> = {};
  if (coverage.finite === 0) {
    for (const v of ALL_SURFACE_VIEWS) {
      if (v !== "table") reasons[v] = "No finite values to draw: every cell is a gap.";
    }
    return { views: ["table"], unsupportedReason: reasons };
  }
  if (degenerate) {
    reasons["3d"] =
      "3D and heat need at least 2 rows and 2 columns; this is a single curve.";
    reasons.heat = "Heat needs at least 2 rows and 2 columns; this is a single curve.";
    return { views: ["lines", "table"], unsupportedReason: reasons };
  }
  return { views: [...ALL_SURFACE_VIEWS], unsupportedReason: reasons };
}

/** One line a pane can show next to the switch, naming unsupported views; null when none. */
export function unsupportedViewsNote(cap: SurfaceCapability): string | null {
  const entries = ALL_SURFACE_VIEWS.filter((v) => cap.unsupportedReason[v]).map(
    (v) =>
      `${v === "3d" ? "3D" : v === "heat" ? "Heat" : v === "lines" ? "Lines" : "Table"}: ${cap.unsupportedReason[v]}`,
  );
  return entries.length ? entries.join(" ") : null;
}

/**
 * Local-vol coverage note. Dupire derives values only where the sparse IV grid
 * has neighbours, so the missing cells are stated, never extrapolated.
 */
export function localVolCoverageNote(
  z: readonly (readonly (number | null)[])[],
): string | null {
  const { total, gaps } = surfaceCoverage(z);
  if (total === 0 || gaps === 0) return null;
  return `${gaps} of ${total} cells n/a: sparse IV grid, derived not extrapolated.`;
}

/**
 * SABR local-vol note. Dupire here runs on the SABR fitted surface, so it is always labelled
 * an approximation after the fit, not a read of the provider grid. Cells are n/a where no
 * SABR fit exists or outside the fit's moneyness band; they are never extrapolated.
 */
export function sabrLocalVolCoverageNote(
  z: readonly (readonly (number | null)[])[],
): string {
  const label =
    "Approximation: Dupire recomputed on the SABR fitted surface, not read from the provider grid.";
  const { total, gaps } = surfaceCoverage(z);
  if (total === 0 || gaps === 0) return label;
  return `${label} ${gaps} of ${total} cells n/a where no SABR fit exists or outside its band.`;
}

/** Share of gap cells at which a local-vol grid is called sparse and the 3D view is flagged. */
export const SPARSE_GRID_SHARE = 0.25;

/**
 * Warning for the 3D view of a derived surface (local vol) whose grid is sparse. Null
 * when the grid is dense enough (gap share below SPARSE_GRID_SHARE), or empty. The
 * text names the gap count so the badge never hides how much of the surface is missing.
 */
export function sparseGridWarning(
  z: readonly (readonly (number | null)[])[],
): string | null {
  const { total, gaps } = surfaceCoverage(z);
  if (total === 0 || gaps === 0) return null;
  if (gaps / total < SPARSE_GRID_SHARE) return null;
  const pct = Math.round((gaps / total) * 100);
  return `Sparse grid: ${gaps} of ${total} cells (${pct}%) have no value. The 3D shape is drawn only between quoted points and is not extrapolated.`;
}
