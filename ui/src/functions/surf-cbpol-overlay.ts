/**
 * BIS CBPOL overlay for the SURF policy_path surface.
 *
 * The backend returns the US policy-rate history from BIS CBPOL under
 * `cbpol_overlay`. This module lines it up with the surface's date axis and
 * appends it as one more row, so the lines view draws the official policy rate
 * beside the market-implied contract path.
 *
 * Honesty: a date takes the latest overlay observation on or before it, and only
 * when that observation is at most 31 days old; otherwise it is a gap (null). No
 * constant is ever filled in. When the overlay is unavailable the surface is
 * returned unchanged and the reason is available to the pane.
 */
import type { SurfaceData } from "@/viz";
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

const MAX_CARRY_DAYS = 31;

function dayNumber(iso: string): number | null {
  const t = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(t) ? t / 86_400_000 : null;
}

/** One value per surface date: the latest overlay observation on or before it, within 31 days. */
export function cbpolRowFor(
  xLabels: readonly string[],
  overlay: CbpolOverlay | null | undefined,
): (number | null)[] {
  const points = (overlay?.series ?? [])
    .map((p) => ({ day: dayNumber(p.date), rate: p.rate }))
    .filter(
      (p): p is { day: number; rate: number } => p.day != null && Number.isFinite(p.rate),
    )
    .sort((a, b) => a.day - b.day);
  return xLabels.map((label) => {
    const day = dayNumber(label);
    if (day == null || points.length === 0) return null;
    let hit: number | null = null;
    for (const p of points) {
      if (p.day <= day) hit = p.rate;
      else break;
    }
    const last = points.filter((p) => p.day <= day).pop();
    return last && day - last.day <= MAX_CARRY_DAYS ? hit : null;
  });
}

/**
 * The surface with the CBPOL row appended. Returns `data` unchanged when the
 * overlay is not available or has no observation on the surface's dates.
 */
export function withCbpolOverlay(
  data: SurfaceData | null,
  grid: SurfGrid | null | undefined,
  overlay: CbpolOverlay | null | undefined,
): SurfaceData | null {
  if (!data || !grid || !overlay || overlay.status !== "ok") return data;
  const row = cbpolRowFor(grid.x_labels, overlay);
  if (!row.some((v) => v != null)) return data;
  const nextY = data.y.length ? Math.max(...data.y) + 1 : 0;
  return {
    ...data,
    y: [...data.y, nextY],
    z: [...data.z, row],
    yTickLabels: [
      ...(data.yTickLabels ?? []),
      overlay.label ?? "BIS CBPOL US policy rate (%)",
    ],
  };
}

/** Pane note for the overlay state: the source and as-of, or the reason it is missing. */
export function cbpolOverlayNote(overlay: CbpolOverlay | null | undefined): string | null {
  if (!overlay) return null;
  if (overlay.status === "ok") {
    return `Overlay: BIS CBPOL US policy rate, as of ${overlay.as_of ?? "—"}. Each date shows the latest observation up to ${MAX_CARRY_DAYS} days earlier; later dates are gaps.`;
  }
  return overlay.reason
    ? `BIS CBPOL overlay not drawn: ${overlay.reason}.`
    : "BIS CBPOL overlay not drawn.";
}
