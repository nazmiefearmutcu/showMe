/**
 * Metrics strip for a displayed surface grid (count, min-max, mean/median,
 * std, skew and excess kurtosis). Gaps (null or non-finite cells) are excluded from every
 * statistic and counted in the caption; a statistic with no finite support renders as an
 * em dash, never as zero.
 */
import { useMemo, type ReactNode } from "react";
import { StatCard } from "@/design-system";
import { gridMetrics } from "@/functions/surface-grid";

export interface SurfaceMetricsStripProps {
  z: readonly (readonly (number | null)[])[];
  /** Display suffix, e.g. "%". */
  unit: string;
  /**
   * Factor applied to the stored z values before display (the surface's zFormat
   * multiplier, e.g. 100 when z holds decimal vols shown as percent). Skew and
   * excess kurtosis are unitless and are never scaled.
   */
  multiplier?: number;
  /** A card placed before the statistics, for a pane's own headline (for example a snapshot count). */
  leading?: ReactNode;
}

function fmt(v: number | null, digits = 3): string {
  return v == null || !Number.isFinite(v) ? "—" : v.toFixed(digits);
}

export function SurfaceMetricsStrip({ z, unit, multiplier = 1, leading }: SurfaceMetricsStripProps) {
  const raw = useMemo(() => gridMetrics(z as (number | null)[][]), [z]);
  const k = Number.isFinite(multiplier) && multiplier !== 0 ? multiplier : 1;
  const scale = (v: number | null) => (v == null ? null : v * k);
  const m = {
    ...raw,
    min: scale(raw.min),
    max: scale(raw.max),
    mean: scale(raw.mean),
    median: scale(raw.median),
    std: scale(raw.std),
  };
  const gaps = m.excluded;
  const suffix = unit ? ` ${unit}` : "";
  return (
    <section
      aria-label="Surface metrics"
      data-testid="surface-metrics-strip"
      className="u-grid-gap-8"
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
        gap: 8,
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {leading}
      <StatCard
        label="Cells"
        value={`${m.count} / ${m.total}`}
        caption={`${gaps} GAP${gaps === 1 ? "" : "S"} EXCLUDED`}
        tone="neutral"
      />
      <StatCard
        label="Range"
        value={
          m.min != null && m.max != null ? `${fmt(m.min)} – ${fmt(m.max)}${suffix}` : "—"
        }
        caption={`MEAN ${fmt(m.mean)}${suffix} · MEDIAN ${fmt(m.median)}${suffix}`}
        tone="neutral"
      />
      <StatCard
        label="Std dev"
        value={m.std != null ? `${fmt(m.std)}${suffix}` : "—"}
        caption={`SKEW ${fmt(m.skew)} · EXCESS KURT ${fmt(m.kurtosis)}`}
        tone="neutral"
      />
    </section>
  );
}
