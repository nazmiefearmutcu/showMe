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
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { decimalsForStep, formatPct } from "./format";
import { formatHeatValue, type ValueFormat } from "./heatmap";
import { niceDomain, valueScale } from "./ticks";
import { seriesColor, useVizTheme, withAlpha, type VizTheme } from "./theme";
import { localPoint, useCanvas, type CanvasSize } from "./useCanvas";
import { VizEmpty, VizFrame, VizTooltip, type LegendItem } from "./VizFrame";
import "./heatmap.css";

export interface HistogramBins {
  /** n + 1 ascending edges; the last bin's upper edge is inclusive. */
  edges: number[];
  counts: number[];
  /** Width of every bin (uniform). */
  width: number;
  /** Finite observations that were binned. */
  n: number;
}

export interface Moments {
  n: number;
  mean: number | null;
  /** Sample standard deviation (n - 1). */
  std: number | null;
  /** Biased (population) moment skewness, g1. */
  skew: number | null;
  /** Biased (population) excess kurtosis, g2 (normal = 0). */
  excessKurtosis: number | null;
}

export interface HistogramRefLine {
  value: number;
  label: string;
  color?: string;
}

export interface HistogramProps {
  values: number[];
  /** Bin count, or "auto" (Freedman–Diaconis clamped to 5..80). */
  bins?: number | "auto";
  refLines?: HistogramRefLine[];
  /** Overlay the normal density implied by the sample mean and std, scaled to counts. */
  normalOverlay?: boolean;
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

const MIN_AUTO_BINS = 5;
const MAX_AUTO_BINS = 80;
const MAX_EXPLICIT_BINS = 500;

/** Finite entries only, in their original order. */
export function finiteValues(values: readonly number[]): number[] {
  return values.filter((v) => Number.isFinite(v));
}

function sortedFinite(values: readonly number[]): number[] {
  return finiteValues(values).sort((a, b) => a - b);
}

/** Linear-interpolation quantile (type 7) of a non-empty ascending array, p in [0, 1]. */
function quantileSorted(sorted: readonly number[], p: number): number {
  const q = Math.min(1, Math.max(0, p));
  const h = (sorted.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo);
}

/** Percentile (p as a probability in [0, 1]) with linear interpolation; null for no finite values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p)) return null;
  const xs = sortedFinite(values);
  return xs.length === 0 ? null : quantileSorted(xs, p);
}

function binCount(xs: number[], bins: number | "auto"): number {
  if (typeof bins === "number" && Number.isFinite(bins)) {
    return Math.max(1, Math.min(MAX_EXPLICIT_BINS, Math.round(bins)));
  }
  const n = xs.length;
  const iqr = quantileSorted(xs, 0.75) - quantileSorted(xs, 0.25);
  const span = xs[n - 1] - xs[0];
  const width = 2 * iqr * Math.pow(n, -1 / 3); // Freedman–Diaconis bin width
  // Sturges as the fallback when the IQR is zero (many identical values).
  const k = width > 0 ? Math.ceil(span / width) : Math.ceil(Math.log2(n) + 1);
  return Math.max(MIN_AUTO_BINS, Math.min(MAX_AUTO_BINS, k));
}

/** Equal-width bins over the finite values. A flat sample gets one bin centred on its value. */
export function histogramBins(values: readonly number[], bins: number | "auto" = "auto"): HistogramBins {
  const xs = sortedFinite(values);
  const n = xs.length;
  if (n === 0) return { edges: [], counts: [], width: 0, n: 0 };
  const min = xs[0];
  const max = xs[n - 1];
  if (max === min) return { edges: [min - 0.5, min + 0.5], counts: [n], width: 1, n };
  const k = binCount(xs, bins);
  const width = (max - min) / k;
  const edges = Array.from({ length: k + 1 }, (_, i) => (i === k ? max : min + i * width));
  const counts = new Array<number>(k).fill(0);
  for (const x of xs) {
    const i = Math.min(k - 1, Math.floor((x - min) / width));
    counts[i] += 1;
  }
  return { edges, counts, width, n };
}

/** n, mean, sample std, skew and excess kurtosis. Undefined moments are null, never 0. */
export function moments(values: readonly number[]): Moments {
  const xs = finiteValues(values);
  const n = xs.length;
  if (n === 0) return { n: 0, mean: null, std: null, skew: null, excessKurtosis: null };
  let sum = 0;
  for (const x of xs) sum += x;
  const mean = sum / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const x of xs) {
    const d = x - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  m2 /= n;
  m3 /= n;
  m4 /= n;
  return {
    n,
    mean,
    std: n > 1 ? Math.sqrt((m2 * n) / (n - 1)) : null,
    skew: m2 > 0 ? m3 / Math.pow(m2, 1.5) : null,
    excessKurtosis: m2 > 0 ? m4 / (m2 * m2) - 3 : null,
  };
}

function validLevel(level: number): boolean {
  return Number.isFinite(level) && level > 0 && level < 1;
}

/**
 * Historical Value-at-Risk at confidence `level` (e.g. 0.95). Returns the loss
 * as a positive number: VaR = −quantile(returns, 1 − level). A negative result
 * means even the tail is a gain. Null for an invalid level or no data.
 */
export function historicalVaR(values: readonly number[], level: number): number | null {
  if (!validLevel(level)) return null;
  const q = percentile(values, 1 - level);
  return q === null ? null : -q;
}

/**
 * Historical Expected Shortfall (CVaR) at confidence `level`: the mean loss
 * (positive number) over the observations at or beyond the VaR quantile.
 * Always at least as large as historicalVaR for the same level.
 */
export function historicalCVaR(values: readonly number[], level: number): number | null {
  if (!validLevel(level)) return null;
  const xs = sortedFinite(values);
  if (xs.length === 0) return null;
  const q = quantileSorted(xs, 1 - level);
  let sum = 0;
  let count = 0;
  for (const x of xs) {
    if (x > q) break;
    sum += -x;
    count++;
  }
  return count > 0 ? sum / count : null;
}

/** Normal density at x. */
export function normalPdf(x: number, mean: number, std: number): number {
  const z = (x - mean) / std;
  return Math.exp(-0.5 * z * z) / (std * Math.sqrt(2 * Math.PI));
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
    if (px - w / 2 < lastRight + 8) continue;
    lastRight = px + w / 2;
    ctx.fillText(label, px, rect.y + rect.h + 6);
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
  const yMax = niceDomain({ min: 0, max: Math.max(maxCount, fitPeak, 1) }).max;

  const model: HistModel = {
    hist,
    xDomain,
    yMax,
    theme,
    valueFormat,
    hidden,
    refs,
    normalFit,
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

  const bin = hover && hover.bin < hist.counts.length ? hover.bin : null;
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
