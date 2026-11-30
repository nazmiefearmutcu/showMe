/**
 * Metrics strip for a displayed surface grid (count, min-max, mean/median,
 * std, skew and excess kurtosis). Gaps (null cells) are excluded from every
 * statistic and counted in the caption; a statistic with no finite support
 * renders as an em dash, never as zero.
 */
import { useMemo } from "react";
import { StatCard } from "@/design-system";
import { gridMetrics } from "@/functions/surface-grid";

export interface SurfaceMetricsStripProps {
  z: (number | null)[][];
  unit: string;
}

function fmt(v: number | null, digits = 3): string {
  return v == null || !Number.isFinite(v) ? "—" : v.toFixed(digits);
}

export function SurfaceMetricsStrip({ z, unit }: SurfaceMetricsStripProps) {
  const m = useMemo(() => gridMetrics(z), [z]);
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
        caption={`MEAN ${fmt(m.mean)} · MEDIAN ${fmt(m.median)}`}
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
