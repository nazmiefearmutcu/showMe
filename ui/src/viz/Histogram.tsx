/**
 * showMe viz kit — return distribution histogram.
 *
 * Bins a sample (Freedman–Diaconis by default), optional reference lines
 * (VaR, CVaR, mean), an optional normal fit scaled to counts, a footer row of
 * distribution statistics, hover readouts and a legend whose entries toggle
 * the overlays. The statistics and risk helpers are exported with the
 * component: moments, percentile, historicalVaR and historicalCVaR.
 *
 * Sign convention: VaR and CVaR are losses as positive numbers. A negative
 * value means the tail itself is a gain.
 */
import { useMemo, useState, type PointerEvent, type ReactNode } from "react";
import { drawValueAxis, plotRect, setFont } from "./axes";
import {
  finiteValues,
  histogramBins,
  moments,
  normalPdf,
  type HistogramBins,
} from "./distribution";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { decimalsForStep, formatPct } from "./format";
import { formatHeatValue, type ValueFormat } from "./heatmap-math";
import { niceDomain, valueScale } from "./ticks";
import { seriesColor, useVizTheme, withAlpha, type VizTheme } from "./theme";
import { localPoint, useCanvas, type CanvasSize } from "./useCanvas";
import { VizEmpty, VizFrame, VizTooltip, type LegendItem } from "./VizFrame";
import "./heatmap.css";

// The maths lives in distribution.ts; re-exported here so existing imports keep working.
export {
  finiteValues,
  histogramBins,
  historicalCVaR,
  historicalVaR,
  moments,
  normalPdf,
  percentile,
  type HistogramBins,
  type Moments,
} from "./distribution";


export interface HistogramRefLine {
  value: number;
  label: string;
  color?: string;
}

/** A fitted density drawn over the bars, scaled to counts like the normal overlay. */
export interface HistogramDensity {
  /** Stable id; also the legend toggle id. */
  id: string;
  label: string;
  /** Probability density at x. Non-finite values are skipped, so a gap never draws as zero. */
  pdf: (x: number) => number;
  color?: string;
}

export interface HistogramProps {
  values: number[];
  /** Bin count, or "auto" (Freedman–Diaconis clamped to 5..80). */
  bins?: number | "auto";
  refLines?: HistogramRefLine[];
  /** Overlay the normal density implied by the sample mean and std, scaled to counts. */
  normalOverlay?: boolean;
  /** Extra fitted densities (for example a Student-t fit) drawn over the bars. */
  densities?: HistogramDensity[];
  valueFormat?: ValueFormat;
  title?: ReactNode;
  subtitle?: ReactNode;
  height?: number;
  fill?: boolean;
  source?: string;
  asOf?: string;
  note?: ReactNode;
  exportName?: string;
  emptyText?: string;
  testId?: string;
}



interface RefLineResolved extends HistogramRefLine {
  id: string;
}

interface HistModel {
  hist: HistogramBins;
  xDomain: { min: number; max: number } | null;
  yMax: number;
  theme: VizTheme;
  valueFormat: ValueFormat | undefined;
  hidden: ReadonlySet<string>;
  refs: RefLineResolved[];
  normalFit: { mean: number; std: number } | null;
  densities: HistogramDensity[];
  hover: number | null;
}

function paintHistogram(ctx: CanvasRenderingContext2D, size: CanvasSize, m: HistModel): void {
  const { theme, hist } = m;
  const rect = plotRect(size);
  const domain = m.xDomain;
  if (!domain || hist.counts.length === 0 || rect.w <= 0 || rect.h <= 0) return;

  const xs = valueScale(domain, [rect.x, rect.x + rect.w]);
  const ys = valueScale({ min: 0, max: m.yMax }, [rect.y + rect.h, rect.y]);
  drawValueAxis(ctx, ys, rect, theme, { side: "right", tickCount: 4 });

  const barColor = seriesColor(theme, 0);
  const base = ys.toPx(0);
  if (!m.hidden.has("bars")) {
    hist.counts.forEach((count, i) => {
      if (count <= 0) return;
      const x0 = xs.toPx(hist.edges[i]);
      const x1 = xs.toPx(hist.edges[i + 1]);
      const top = ys.toPx(count);
      ctx.fillStyle = withAlpha(barColor, m.hover === i ? 0.85 : 0.5);
      ctx.fillRect(x0 + 0.5, top, Math.max(1, x1 - x0 - 1), base - top);
    });
  }

  const fit = m.normalFit;
  if (fit && !m.hidden.has("normal")) {
    const scale = hist.n * hist.width;
    const steps = 160;
    ctx.save();
    ctx.setLineDash([]);
    ctx.strokeStyle = theme.warn;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let s = 0; s <= steps; s++) {
      const x = domain.min + ((domain.max - domain.min) * s) / steps;
      const px = xs.toPx(x);
      const py = ys.toPx(scale * normalPdf(x, fit.mean, fit.std));
      if (s === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.restore();
  }

  for (const d of m.densities) {
    if (m.hidden.has(d.id)) continue;
    const scale = hist.n * hist.width;
    const steps = 160;
    ctx.save();
    ctx.setLineDash([]);
    ctx.strokeStyle = d.color ?? theme.accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let started = false;
    for (let s = 0; s <= steps; s++) {
      const x = domain.min + ((domain.max - domain.min) * s) / steps;
      const v = d.pdf(x);
      if (!Number.isFinite(v)) {
        started = false;
        continue;
      }
      const px = xs.toPx(x);
      const py = ys.toPx(scale * v);
      if (!started) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
      started = true;
    }
    ctx.stroke();
    ctx.restore();
  }

  let labelRow = 0;
  for (const ref of m.refs) {
    if (m.hidden.has(ref.id) || ref.value < domain.min || ref.value > domain.max) continue;
    const color = ref.color ?? theme.accent;
    const px = Math.round(xs.toPx(ref.value)) + 0.5;
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, rect.y);
    ctx.lineTo(px, rect.y + rect.h);
    ctx.stroke();
    ctx.restore();

    const text = `${ref.label} ${formatHeatValue(ref.value, m.valueFormat)}`;
    setFont(ctx, theme, 10);
    const w = ctx.measureText(text).width + 8;
    const ly = rect.y + 2 + labelRow * 14;
    labelRow++;
    const fitsRight = px + 3 + w <= rect.x + rect.w;
    const bx = fitsRight ? px + 3 : px - 3 - w;
    ctx.fillStyle = withAlpha(theme.bg, 0.85);
    ctx.fillRect(bx, ly, w, 14);
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, bx + 4, ly + 7);
  }

  const ticks = xs.ticks(Math.max(2, Math.floor(rect.w / 90)));
  const mult = m.valueFormat?.multiplier ?? 1;
  const decimals = m.valueFormat?.decimals ?? decimalsForStep(ticks.step * mult);
  setFont(ctx, theme, 10);
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillStyle = theme.textMute;
  let lastRight = Number.NEGATIVE_INFINITY;
  for (const v of ticks.values) {
    const px = xs.toPx(v);
    if (px < rect.x - 0.5 || px > rect.x + rect.w + 0.5) continue;
    const label = formatHeatValue(v, { ...m.valueFormat, decimals });
    const w = ctx.measureText(label).width;
    const tx = Math.max(rect.x + w / 2, Math.min(rect.x + rect.w - w / 2, px));
    if (tx - w / 2 < lastRight + 8) continue;
    lastRight = tx + w / 2;
    ctx.fillText(label, tx, rect.y + rect.h + 6);
  }
}

interface Hovered {
  bin: number;
  x: number;
  y: number;
}

export function Histogram(props: HistogramProps) {
  const {
    values,
    bins = "auto",
    refLines = [],
    normalOverlay = false,
    densities = [],
    valueFormat,
    title,
    subtitle,
    height = 280,
    fill = false,
    source,
    asOf,
    note,
    exportName,
    emptyText,
    testId,
  } = props;
  const theme = useVizTheme();
  const xs = useMemo(() => finiteValues(values), [values]);
  const hist = useMemo(() => histogramBins(xs, bins), [xs, bins]);
  const mom = useMemo(() => moments(xs), [xs]);
  const refs: RefLineResolved[] = refLines
    .map((line, i) => ({ ...line, id: `ref:${i}` }))
    .filter((line) => Number.isFinite(line.value));

  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [hover, setHover] = useState<Hovered | null>(null);

  const toggle = (id: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const { mean, std } = mom;
  const normalFit = normalOverlay && mean !== null && std !== null && std > 0 ? { mean, std } : null;
  const xDomain =
    hist.edges.length > 1 ? { min: hist.edges[0], max: hist.edges[hist.edges.length - 1] } : null;
  const maxCount = hist.counts.reduce((mx, c) => Math.max(mx, c), 0);
  const fitPeak = normalFit
    ? hist.n * hist.width * normalPdf(normalFit.mean, normalFit.mean, normalFit.std)
    : 0;
  // Peak of each extra density over the plotted range, so its curve is never clipped.
  const densityPeak = xDomain ? densities.reduce((mx, d) => {
    let peak = 0;
    for (let s = 0; s <= 160; s++) {
      const x = xDomain.min + ((xDomain.max - xDomain.min) * s) / 160;
      const v = d.pdf(x);
      if (Number.isFinite(v) && v > peak) peak = v;
    }
    return Math.max(mx, hist.n * hist.width * peak);
  }, 0) : 0;
  const yMax = niceDomain({ min: 0, max: Math.max(maxCount, fitPeak, densityPeak, 1) }).max;

  const model: HistModel = {
    hist,
    xDomain,
    yMax,
    theme,
    valueFormat,
    hidden,
    refs,
    normalFit,
    densities,
    hover: hover?.bin ?? null,
  };
  const { hostRef, canvasRef, size } = useCanvas((ctx, sz) => paintHistogram(ctx, sz, model), [model]);

  const emptyMessage =
    hist.n === 0 ? (emptyText ?? "No finite values to bin: the series is empty or all null.") : null;

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = localPoint(e, e.currentTarget);
    const rect = plotRect(size);
    const inside = p.x >= rect.x && p.x <= rect.x + rect.w && p.y >= rect.y && p.y <= rect.y + rect.h;
    if (!inside || hist.counts.length === 0) {
      setHover(null);
      return;
    }
    const k = hist.counts.length;
    const bin = Math.min(k - 1, Math.max(0, Math.floor(((p.x - rect.x) / rect.w) * k)));
    setHover({ bin, x: p.x, y: p.y });
  };

  const barColor = seriesColor(theme, 0);
  const legend: LegendItem[] = [];
  if (hist.n > 0)
    legend.push({ id: "bars", label: "Observations", color: barColor, hidden: hidden.has("bars") });
  if (normalFit) {
    legend.push({
      id: "normal",
      label: "Normal fit",
      color: theme.warn,
      dashed: true,
      hidden: hidden.has("normal"),
    });
  }
  for (const d of densities) {
    legend.push({
      id: d.id,
      label: d.label,
      color: d.color ?? theme.accent,
      dashed: false,
      hidden: hidden.has(d.id),
    });
  }
  for (const ref of refs) {
    legend.push({
      id: ref.id,
      label: ref.label,
      color: ref.color ?? theme.accent,
      dashed: true,
      value: formatHeatValue(ref.value, valueFormat),
      hidden: hidden.has(ref.id),
    });
  }

  const statFormat: ValueFormat = { ...valueFormat, decimals: valueFormat?.decimals ?? 4 };
  const shape = (v: number | null) => (v === null ? "—" : v.toFixed(3));
  const statsRow = (
    <div className="viz-stats" aria-label="Distribution statistics">
      <span className="viz-stat">
        <b>n</b>
        {mom.n}
      </span>
      <span className="viz-stat">
        <b>mean</b>
        {formatHeatValue(mom.mean, statFormat)}
      </span>
      <span className="viz-stat">
        <b>std</b>
        {formatHeatValue(mom.std, statFormat)}
      </span>
      <span className="viz-stat">
        <b>skew</b>
        {shape(mom.skew)}
      </span>
      <span className="viz-stat">
        <b>kurtosis</b>
        {shape(mom.excessKurtosis)}
      </span>
    </div>
  );

  // A hidden bar series is not read out: the readout would describe bars the user switched off.
  const bin = hover && hover.bin < hist.counts.length && !hidden.has("bars") ? hover.bin : null;
  const binCountValue = bin !== null ? hist.counts[bin] : 0;
  const binMid = bin !== null ? (hist.edges[bin] + hist.edges[bin + 1]) / 2 : 0;
  const onExportCsv = exportName
    ? () =>
        downloadCsv(
          fileSlug(exportName),
          ["bin_low", "bin_high", "count", "share"],
          hist.counts.map((count, i) => [
            hist.edges[i],
            hist.edges[i + 1],
            count,
            hist.n > 0 ? count / hist.n : null,
          ]),
          { source, asOf },
        )
    : undefined;
  const onExportPng = exportName
    ? () => {
        downloadCanvasPng(canvasRef.current, fileSlug(exportName, "histogram"));
      }
    : undefined;

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      legend={legend.length > 0 ? legend : undefined}
      onToggleLegend={toggle}
      onExportCsv={onExportCsv}
      onExportPng={onExportPng}
      source={source}
      asOf={asOf}
      note={
        <>
          {statsRow}
          {note}
        </>
      }
      height={height}
      fill={fill}
      testId={testId}
    >
      <div
        ref={hostRef}
        className="viz-host viz-hist"
        role="img"
        aria-label={`Histogram of ${hist.n} values`}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(null)}
      >
        <canvas ref={canvasRef} className="viz-canvas" aria-hidden="true" />
        {bin !== null && (
          <VizTooltip
            x={hover?.x ?? 0}
            y={hover?.y ?? 0}
            hostWidth={size.width}
            hostHeight={size.height}
            title={`${formatHeatValue(hist.edges[bin], valueFormat)} to ${formatHeatValue(
              hist.edges[bin + 1],
              valueFormat,
            )}`}
            rows={[
              { label: "Count", value: String(binCountValue), color: barColor },
              { label: "Share", value: formatPct(hist.n > 0 ? binCountValue / hist.n : 0, 1, false) },
              ...(normalFit
                ? [
                    {
                      label: "Normal fit",
                      value: (hist.n * hist.width * normalPdf(binMid, normalFit.mean, normalFit.std)).toFixed(
                        1,
                      ),
                      color: theme.warn,
                    },
                  ]
                : []),
            ]}
          />
        )}
        {emptyMessage && <VizEmpty>{emptyMessage}</VizEmpty>}
      </div>
      {!emptyMessage && (
        <table className="viz-sr-only">
          <caption>{typeof title === "string" ? title : "Histogram"}</caption>
          <thead>
            <tr>
              <th scope="col">Bin from</th>
              <th scope="col">Bin to</th>
              <th scope="col">Count</th>
              <th scope="col">Share</th>
            </tr>
          </thead>
          <tbody>
            {hist.counts.map((count, i) => (
              <tr key={i}>
                <td>{formatHeatValue(hist.edges[i], valueFormat)}</td>
                <td>{formatHeatValue(hist.edges[i + 1], valueFormat)}</td>
                <td>{count}</td>
                <td>{formatPct(hist.n > 0 ? count / hist.n : 0, 1, false)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </VizFrame>
  );
}
