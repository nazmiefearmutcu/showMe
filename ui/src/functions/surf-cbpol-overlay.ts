/**
 * BIS CBPOL overlay for the SURF policy_path surface.
 *
 * The backend returns the US policy-rate history from BIS CBPOL under `cbpol_overlay`.
 * The overlay is drawn as its own line chart beside the contract-by-date surface, so the
 * surface stays a pure grid of market-implied rates (a policy row inside the grid would
 * read as one more contract and turn the 3D and heat views into stripes). The front
 * contract's implied path is drawn on the same axis for comparison.
 *
 * Honesty: each point is the observation the source published on that date. Nothing is
 * carried forward or interpolated; a date without a value is simply absent from the line.
 */
import type { TsPoint } from "@/viz";
import type { SurfGrid } from "./surf-catalogue";

export interface CbpolPoint {
  date: string;
  rate: number;
}

export interface CbpolOverlay {
  status?: string;
  reason?: string | null;
  label?: string;
  series?: CbpolPoint[];
  as_of?: string | null;
  source?: string;
  origin?: string | null;
}

function epochMs(iso: string): number | null {
  const t = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(t) ? t : null;
}

/** The overlay's published observations as time-series points, oldest first. */
export function cbpolPoints(overlay: CbpolOverlay | null | undefined): TsPoint[] {
  if (!overlay || overlay.status !== "ok") return [];
  const out: TsPoint[] = [];
  for (const p of overlay.series ?? []) {
    const t = epochMs(p.date);
    if (t != null && Number.isFinite(p.rate)) out.push({ t, v: p.rate });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * The implied path of one contract (a row of the surface) over the surface's dates. A
 * date with no settlement is a null point, which the chart draws as a gap.
 */
export function contractPathPoints(grid: SurfGrid | null | undefined, label: string | null): TsPoint[] {
  if (!grid || !label) return [];
  const row = grid.y_labels.indexOf(label);
  if (row < 0) return [];
  const values = grid.z[row] ?? [];
  const out: TsPoint[] = [];
  grid.x_labels.forEach((date, col) => {
    const t = epochMs(date);
    if (t == null) return;
    const v = values[col];
    out.push({ t, v: typeof v === "number" && Number.isFinite(v) ? v : null });
  });
  return out.sort((a, b) => a.t - b.t);
}

/** Pane note for the overlay state: the source and as-of, or the reason it is missing. */
export function cbpolOverlayNote(overlay: CbpolOverlay | null | undefined): string | null {
  if (!overlay) return null;
  if (overlay.status === "ok") {
    return `Overlay: BIS CBPOL US policy rate, as of ${overlay.as_of ?? "—"}. Dates with no published value are not drawn.`;
  }
  return overlay.reason
    ? `BIS CBPOL overlay not drawn: ${overlay.reason}.`
    : "BIS CBPOL overlay not drawn.";
}
