/**
 * Sparkline — tiny inline chart for KPI cards and inventory rows.
 *
 * Pure SVG, no deps. Tone defaults to neutral; pass `positive`/`negative`
 * to color it semantically. The path is rendered as an area fill plus a
 * thin stroke; both colors track tokens.
 *
 * ROUND-2B (PERF-09): single-pass min/max instead of `Math.min(...values)`
 * (which blows the stack at ~100k arguments). React.memo so unchanged
 * series do not re-render when the parent does.
 */

import { memo, useMemo } from "react";

type Tone = "neutral" | "positive" | "negative" | "accent";

const STROKE: Record<Tone, string> = {
  neutral: "var(--text-secondary)",
  positive: "var(--positive)",
  negative: "var(--negative)",
  accent: "var(--accent)",
};

const FILL: Record<Tone, string> = {
  neutral: "color-mix(in srgb, var(--text-secondary) 14%, transparent)",
  positive: "var(--positive-soft)",
  negative: "var(--negative-soft)",
  accent: "var(--accent-soft)",
};

/**
 * Path geometry for a sparkline. `null` entries are gaps: the line and the area
 * break there instead of joining the points on either side. Exported for tests.
 */
export function sparklinePaths(
  values: ReadonlyArray<number | null>,
  width: number,
  height: number,
): { line: string; area: string; summary: string } {
  let min = Infinity;
  let max = -Infinity;
  let finite = 0;
  for (const v of values) {
    if (v === null || !Number.isFinite(v)) continue;
    finite += 1;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (finite === 0) return { line: "", area: "", summary: "" };
  const span = max - min || 1;
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  // Segments of consecutive finite points; a null ends the current segment.
  const segments: Array<Array<readonly [number, number]>> = [];
  let current: Array<readonly [number, number]> = [];
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      if (current.length) segments.push(current);
      current = [];
      return;
    }
    const x = i * step;
    const y = height - ((v - min) / span) * (height - 2) - 1;
    current.push([x, y] as const);
  });
  if (current.length) segments.push(current);

  const linePath = segments
    .map((seg) =>
      seg.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" "),
    )
    .join(" ");
  const areaPath = segments
    .map((seg) => {
      const first = seg[0];
      const last = seg[seg.length - 1];
      const body = seg.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
      return `${body} L${last[0].toFixed(1)},${height} L${first[0].toFixed(1)},${height} Z`;
    })
    .join(" ");
  const finiteValues = values.filter((v): v is number => v !== null && Number.isFinite(v));
  const firstValue = finiteValues[0];
  const lastValue = finiteValues[finiteValues.length - 1];
  const summary = `${finiteValues.length} points, first ${firstValue.toFixed(2)}, last ${lastValue.toFixed(2)}`;
  return { line: linePath, area: areaPath, summary };
}

function SparklineImpl({
  values,
  width = 80,
  height = 24,
  tone = "neutral",
  ariaLabel,
}: {
  /** One value per slot; `null` marks a gap that is drawn as a break, never as zero. */
  values: ReadonlyArray<number | null>;
  width?: number;
  height?: number;
  tone?: Tone;
  ariaLabel?: string;
}) {
  const { line, area, summary } = useMemo(
    () => sparklinePaths(values, width, height),
    [values, width, height],
  );

  if (!line && !area) {
    return <div style={{ width, height }} aria-hidden />;
  }

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={ariaLabel ?? `trend (${summary})`}
      className="u-block"
    >
      <path d={area} fill={FILL[tone]} />
      <path
        d={line}
        fill="none"
        stroke={STROKE[tone]}
        strokeWidth={1.25}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const Sparkline = memo(SparklineImpl);
