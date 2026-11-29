/**
 * OVDV surface model: tenor rows by delta columns, shaped for the shared SurfaceView.
 *
 * The backend reports vols in percent (`vol`, already x100). The grid keeps that
 * unit and formats it with a % suffix. A (tenor, delta) pair with no quote is a
 * gap (null). It is never drawn as zero, and the heat view skips it.
 */
import type { SurfaceData } from "@/viz";

export interface OvdvSurfaceRow {
  tenor?: string;
  delta?: string;
  vol?: number;
}

export interface OvdvSurfaceInput {
  rows: OvdvSurfaceRow[];
  tenors: string[];
  deltas: string[];
  /** Name of the vol basis, stated in the z label (e.g. "Realized vol"). */
  basis: string;
}

/** Tenor rows x delta columns in percent. Null when no tenor or delta is present. */
export function ovdvSurfaceData({
  rows,
  tenors,
  deltas,
  basis,
}: OvdvSurfaceInput): SurfaceData | null {
  if (tenors.length === 0 || deltas.length === 0) return null;
  const quoted = new Map<string, number>();
  for (const r of rows) {
    if (!r.tenor || !r.delta || typeof r.vol !== "number" || !Number.isFinite(r.vol))
      continue;
    quoted.set(`${r.tenor}|${r.delta}`, r.vol);
  }
  const z = tenors.map((t) => deltas.map((d) => quoted.get(`${t}|${d}`) ?? null));
  if (z.every((line) => line.every((v) => v === null))) return null;
  return {
    x: deltas.map((_, i) => i),
    y: tenors.map((_, i) => i),
    z,
    xLabel: "Delta",
    yLabel: "Tenor",
    zLabel: `Vol (${basis})`,
    xTickLabels: deltas,
    yTickLabels: tenors,
    zFormat: { suffix: "%", decimals: 2 },
  };
}
