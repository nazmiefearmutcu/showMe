/**
 * showMe viz kit — general multi-series time chart.
 *
 * One canvas pane for the main series, an optional lower pane (drawdown,
 * volume) that shares the x range and crosshair, dual value axes, log
 * scale, bands and event markers. Wheel zooms about the cursor, drag pans,
 * double-click resets, and the range presets jump to calendar windows.
 * Gaps stay gaps; nothing is invented to fill them.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { formatTimeFull } from "./format";
import { drawCrosshairX, drawRefLine, drawTimeAxis, drawValueAxis, clipTo, plotRect, setFont } from "./axes";
import type { Rect, ValueAxisOptions } from "./axes";
import { localPoint, useCanvas, type CanvasSize } from "./useCanvas";
import { seriesColor, useVizTheme, withAlpha, type VizTheme } from "./theme";
import { valueScale, type ValueScale } from "./ticks";
import { Segmented, VizEmpty, VizFrame, VizTooltip } from "./VizFrame";
import type { LegendItem, SegmentedOption, TooltipRow } from "./VizFrame";
import {
  axisScale,
  axisTitle,
  chartTypeLabel,
  clampRange,
  cleanPoints,
  dataBounds,
  effectiveKind,
  formatExactValue,
  formatSeriesValue,
  isPlottable,
  lastFinite,
  mergedTimes,
  medianSpacing,
  nextChartType,
  normalizeSeries,
  panRange,
  pointNear,
  presetRange,
  visibleDomain,
  withUnit,
  zoomRange,
  type PaneDomain,
  type TsBand,
  type TsKind,
  type TsMarker,
  type TsNormalize,
  type TsPoint,
  type TsPreset,
  type TsRange,
  type TsRefLine,
  type TsSeries,
  type TsValueFormat,
} from "./timeseries";
import "./TimeSeriesChart.css";

/** Lower pane: drawdown, volume or any second metric on the same time axis. */
export interface TsLowerPane {
  series: TsSeries[];
  height?: number;
  title?: string;
  refLines?: TsRefLine[];
  valueFormat?: TsValueFormat;
}

export interface TimeSeriesChartProps {
  series: TsSeries[];
  bands?: TsBand[];
  refLines?: TsRefLine[];
  markers?: TsMarker[];
  title?: ReactNode;
  subtitle?: ReactNode;
  /** Main plot height in px (the lower pane adds its own). Ignored with fill. */
  height?: number;
  /** Fill the parent's height. */
  fill?: boolean;
  yLog?: boolean;
  /** Initial normalisation; the header switch changes it. Normalisation applies to the main pane. */
  normalize?: TsNormalize;
  /** Show a Line / Area / Bar / Scatter switch that overrides every series kind. */
  allowTypeSwitch?: boolean;
  /** Left-axis formatting. */
  valueFormat?: TsValueFormat;
  /** Right-axis formatting (falls back to valueFormat when only one axis is in use). */
  rightValueFormat?: TsValueFormat;
  lowerPane?: TsLowerPane;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  /** Enables the CSV and PNG buttons; the value names the downloaded file. */
  exportName?: string;
  /** Overrides the honest empty-state reason. */
  emptyText?: string;
  testId?: string;
  /** Extra controls placed in the frame header. */
  controls?: ReactNode;
  /** Hide the built-in Value / % / 100 switch (the host pane owns the mode). */
  hideValueModes?: boolean;
  /** Hide the built-in 1M…ALL range presets (the host pane owns the period). */
  hidePresets?: boolean;
}

type Pane = "main" | "lower";
type SwitchKind = Exclude<TsKind, "step">;
type Side = "left" | "right";
type Gutters = { left: number; right: number };

interface Entry {
  id: string;
  label: string;
  color: string;
  kind: TsKind;
  axis: Side;
  dashed: boolean;
  width: number;
  pane: Pane;
  mode: TsNormalize;
  defaultHidden: boolean;
  points: TsPoint[];
  spacingMs: number;
  /** How far a point may sit from the crosshair time and still count as "at" it. */
  tolMs: number;
  /** Id of the series this one shades down to or up to (a fan band). */
  fillTo?: string;
  unit?: string;
  source?: string;
}

interface Sides {
  left: PaneDomain | null;
  right: PaneDomain | null;
}

interface Pos {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Hover {
  pane: Pane;
  x: number;
  y: number;
  width: number;
}

interface PointerHandlers {
  down: (pos: Pos, button: number) => void;
  move: (pane: Pane, pos: Pos) => void;
  up: () => void;
  leave: () => void;
  wheel: (pos: Pos, deltaY: number) => void;
  reset: () => void;
  /** Keyboard: ←/→ pan, +/− zoom about the centre, 0 / Home reset. Returns true when handled. */
  key: (key: string) => boolean;
}

interface Tip {
  x: number;
  y: number;
  title: string;
  rows: TooltipRow[];
  /** Source and observation line under the rows. */
  footer?: string;
}

interface PaneSpec {
  role: Pane;
  /** Normalisation of this pane's values, which sets the axis suffix. */
  mode: TsNormalize;
  showTimeAxis: boolean;
  gutters: Gutters;
  range: TsRange;
  entries: Entry[];
  domains: Sides;
  refLines: TsRefLine[];
  markers: TsMarker[];
  bands: TsBand[];
  leftFormat?: TsValueFormat;
  rightFormat?: TsValueFormat;
  caption?: string;
  crosshairT: number | null;
  tooltip: Tip | null;
}

interface LatestState {
  bounds: TsRange | null;
  range: TsRange | null;
  gutters: Gutters;
  minSpan: number;
}

const DAY_MS = 86_400_000;
const AXIS_GUTTER = 56;
const EDGE_GUTTER = 8;
const TIME_AXIS_PAD = 22;
const TIGHT_PAD = 4;
const LOWER_DEFAULT_HEIGHT = 96;
const STACK_GAP = 6;
const WHEEL_SENSITIVITY = 0.0015;

const PRESETS: TsPreset[] = ["1M", "3M", "YTD", "1Y", "5Y", "ALL"];
const PRESET_OPTIONS: SegmentedOption<TsPreset | "">[] = PRESETS.map((p) => ({
  id: p,
  label: p,
  title: p === "ALL" ? "Show the full data range" : `Show the last ${p === "YTD" ? "year to date" : p}`,
}));
const SWITCH_OPTIONS: SegmentedOption<SwitchKind>[] = [
  { id: "line", label: "Line" },
  { id: "area", label: "Area", title: "Fill under the line" },
  { id: "bar", label: "Bar", title: "Columns from the zero baseline" },
  { id: "scatter", label: "Scatter", title: "One dot per observation" },
];
const NORM_OPTIONS: SegmentedOption<TsNormalize>[] = [
  { id: "none", label: "Value", title: "Plot raw values" },
  { id: "percent", label: "%", title: "Percent change from the first value" },
  { id: "index100", label: "100", title: "Rebase to 100 at the first value" },
];

function dominantKind(series: readonly TsSeries[]): SwitchKind {
  const counts: Record<SwitchKind, number> = { line: 0, area: 0, bar: 0, scatter: 0 };
  for (const s of series) {
    const k = s.kind ?? "line";
    if (k === "step") counts.line += 1;
    else counts[k] += 1;
  }
  let best: SwitchKind = "line";
  for (const k of ["area", "bar", "scatter"] as const) if (counts[k] > counts[best]) best = k;
  return best;
}

function plotWidth(width: number, g: Gutters): number {
  return Math.max(10, width - g.left - g.right);
}

/** Time at a pixel of the shared x axis. */
function timeAtPx(px: number, width: number, range: TsRange, g: Gutters): number {
  const x0 = g.left;
  return valueScale({ min: range.t0, max: range.t1 }, [x0, x0 + plotWidth(width, g)]).fromPx(px);
}

/** Nearest value in a sorted list (null when empty). */
function nearestSorted(sorted: readonly number[], t: number): number | null {
  if (sorted.length === 0) return null;
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  const a = sorted[lo];
  const b = lo > 0 ? sorted[lo - 1] : a;
  return Math.abs(b - t) <= Math.abs(a - t) ? b : a;
}

function posOf(e: { clientX: number; clientY: number }, el: Element): Pos {
  const { x, y } = localPoint(e, el);
  const r = el.getBoundingClientRect();
  return { x, y, width: r.width, height: r.height };
}

/**
 * Keep delivering moves to the pane while a drag leaves its box, so a pan does
 * not stop at the edge. Browsers without capture (and jsdom) simply skip it.
 */
function capturePointer(e: ReactPointerEvent<HTMLDivElement>): void {
  try {
    e.currentTarget.setPointerCapture(e.pointerId);
  } catch {
    /* no pointer capture support: the pan simply ends at the pane edge */
  }
}

/** Value at which area fills and bars start: zero when it is on the axis, else the nearest edge. */
function baselineOf(pd: PaneDomain): number {
  if (pd.log) return pd.domain.min;
  return Math.min(Math.max(0, pd.domain.min), pd.domain.max);
}

function axisOptions(fmt: TsValueFormat | undefined, mode: TsNormalize): ValueAxisOptions {
  if (mode === "percent") return { suffix: "%" };
  if (mode === "index100") return {};
  return { suffix: fmt?.suffix ?? "", multiplier: fmt?.multiplier ?? 1, decimals: fmt?.decimals };
}

/**
 * Value-axis options for one side. A plain level axis (no % or index, no fixed
 * suffix) takes its scale from the visible domain: thousands, millions, billions,
 * trillions or a power of ten, so the labels and the axis title agree.
 */
function sideAxisOptions(spec: PaneSpec, fmt: TsValueFormat | undefined, pd: PaneDomain): ValueAxisOptions {
  const base = axisOptions(fmt, spec.mode);
  if (spec.mode !== "none" || fmt?.suffix) return base;
  const maxAbs = Math.max(Math.abs(pd.domain.min), Math.abs(pd.domain.max)) * (fmt?.multiplier ?? 1);
  return { ...base, unit: axisScale(maxAbs).unit };
}

/** Axis title for a side of the main pane: the scale name and the series' unit(s). */
function sideCaption(spec: PaneSpec, side: Side): string | null {
  const pd = spec.domains[side];
  if (!pd || spec.role !== "main") return null;
  const fmt = side === "left" ? spec.leftFormat : spec.rightFormat;
  const units = spec.mode === "none" ? spec.entries.filter((e) => e.axis === side).map((e) => e.unit ?? "") : [];
  const name = spec.mode === "none" && !fmt?.suffix
    ? axisScale(Math.max(Math.abs(pd.domain.min), Math.abs(pd.domain.max)) * (fmt?.multiplier ?? 1)).name
    : "";
  const text = axisTitle(name, units);
  return text || null;
}

/** Bar slots per axis group, keyed by pane and id so bars of one axis share the band. */
function slotKey(e: Entry): string {
  return `${e.pane}:${e.id}`;
}

function barSlots(entries: readonly Entry[]): Map<string, { i: number; n: number }> {
  const out = new Map<string, { i: number; n: number }>();
  for (const side of ["left", "right"] as const) {
    const bars = entries.filter((e) => e.kind === "bar" && e.axis === side);
    bars.forEach((e, i) => out.set(slotKey(e), { i, n: bars.length }));
  }
  return out;
}

type Pt = { x: number; y: number };

/** Split a series into runs of drawable points; a gap ends a run. */
function buildRuns(points: readonly TsPoint[], xs: ValueScale, ys: ValueScale): Pt[][] {
  const runs: Pt[][] = [];
  let cur: Pt[] | null = null;
  for (const p of points) {
    const v = p.v;
    if (!isPlottable(v)) {
      cur = null;
      continue;
    }
    const pt = { x: xs.toPx(p.t), y: ys.toPx(v) };
    if (cur) cur.push(pt);
    else {
      cur = [pt];
      runs.push(cur);
    }
  }
  return runs;
}

function stepPath(run: Pt[]): Pt[] {
  const out: Pt[] = [run[0]];
  for (let i = 1; i < run.length; i++) {
    out.push({ x: run[i].x, y: run[i - 1].y });
    out.push(run[i]);
  }
  return out;
}

/** Bar width fallback is used for a lone observation; otherwise 80% of the median spacing. */
function spacingPx(e: Entry, xs: ValueScale, fallback: number): number {
  if (e.spacingMs <= 0) return fallback;
  const t0 = xs.domain.min;
  return Math.abs(xs.toPx(t0 + e.spacingMs) - xs.toPx(t0)) * 0.8;
}

/**
 * Shade the area between an upper and a lower series over their shared time stamps.
 * Only points finite in both series contribute, so a gap in either ends the shading
 * instead of bridging it.
 */
function drawBand(ctx: CanvasRenderingContext2D, upper: Entry, lower: Entry, xs: ValueScale, ys: ValueScale): void {
  const lowerAt = new Map<number, number>();
  for (const p of lower.points) if (isPlottable(p.v)) lowerAt.set(p.t, p.v);
  const pairs: { t: number; hi: number; lo: number }[] = [];
  for (const p of upper.points) {
    if (!isPlottable(p.v)) continue;
    const lo = lowerAt.get(p.t);
    if (lo === undefined) continue;
    pairs.push({ t: p.t, hi: p.v, lo });
  }
  if (pairs.length < 2) return;
  ctx.save();
  ctx.fillStyle = withAlpha(upper.color, 0.14);
  ctx.beginPath();
  pairs.forEach((q, i) => {
    const x = xs.toPx(q.t);
    const y = ys.toPx(q.hi);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  for (let i = pairs.length - 1; i >= 0; i--) {
    ctx.lineTo(xs.toPx(pairs[i].t), ys.toPx(pairs[i].lo));
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawEntry(
  ctx: CanvasRenderingContext2D,
  e: Entry,
  xs: ValueScale,
  ys: ValueScale,
  baseV: number,
  slot: { i: number; n: number } | undefined,
  fallbackSlotPx: number,
): void {
  const base = ys.toPx(baseV);
  const slotPx = spacingPx(e, xs, fallbackSlotPx);
  if (e.kind === "bar") {
    const n = slot?.n ?? 1;
    const i = slot?.i ?? 0;
    const bw = Math.max(1, slotPx / n);
    ctx.fillStyle = withAlpha(e.color, 0.8);
    for (const p of e.points) {
      const v = p.v;
      if (!isPlottable(v)) continue;
      const x = xs.toPx(p.t) - slotPx / 2 + i * bw;
      const y = ys.toPx(v);
      ctx.fillRect(x + 0.5, Math.min(y, base), Math.max(1, bw - 1), Math.max(1, Math.abs(y - base)));
    }
    return;
  }
  const runs = buildRuns(e.points, xs, ys);
  if (e.kind === "scatter") {
    ctx.fillStyle = e.color;
    for (const run of runs) {
      for (const pt of run) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    return;
  }
  if (e.kind === "area") {
    const g = ctx.createLinearGradient(0, ys.toPx(ys.domain.max), 0, base);
    g.addColorStop(0, withAlpha(e.color, 0.28));
    g.addColorStop(1, withAlpha(e.color, 0.02));
    ctx.fillStyle = g;
    for (const run of runs) {
      if (run.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(run[0].x, base);
      for (const pt of run) ctx.lineTo(pt.x, pt.y);
      ctx.lineTo(run[run.length - 1].x, base);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.strokeStyle = e.color;
  ctx.lineWidth = e.width;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.setLineDash(e.dashed ? [5, 4] : []);
  ctx.beginPath();
  for (const run of runs) {
    const path = e.kind === "step" ? stepPath(run) : run;
    if (path.length < 2) continue;
    ctx.moveTo(path[0].x, path[0].y);
    for (let i = 1; i < path.length; i++) ctx.lineTo(path[i].x, path[i].y);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = e.color;
  for (const run of runs) {
    if (run.length !== 1) continue;
    ctx.beginPath();
    ctx.arc(run[0].x, run[0].y, 2, 0, Math.PI * 2);
    ctx.fill();
  }
}

function paintPane(
  ctx: CanvasRenderingContext2D,
  size: CanvasSize,
  theme: VizTheme,
  spec: PaneSpec,
): void {
  const rect: Rect = plotRect(size, {
    left: spec.gutters.left,
    right: spec.gutters.right,
    top: spec.role === "main" ? 8 : 6,
    bottom: spec.showTimeAxis ? TIME_AXIS_PAD : TIGHT_PAD,
  });
  const span = spec.range.t1 - spec.range.t0;
  if (!(span > 0)) return;
  const xs = valueScale({ min: spec.range.t0, max: spec.range.t1 }, [rect.x, rect.x + rect.w]);
  const scaleFor = (side: Side): ValueScale | null => {
    const pd = spec.domains[side];
    return pd ? valueScale(pd.domain, [rect.y + rect.h, rect.y], pd.log) : null;
  };
  const left = scaleFor("left");
  const right = scaleFor("right");
  const xEnd = rect.x + rect.w;

  for (const b of spec.bands) {
    const xa = Math.max(rect.x, xs.toPx(Math.min(b.from, b.to)));
    const xb = Math.min(xEnd, xs.toPx(Math.max(b.from, b.to)));
    if (!(xb > xa)) continue;
    ctx.fillStyle = withAlpha(b.color ?? theme.textMute, 0.12);
    ctx.fillRect(xa, rect.y, xb - xa, rect.h);
    if (b.label && spec.role === "main") {
      setFont(ctx, theme, 10);
      if (ctx.measureText(b.label).width + 8 < xb - xa) {
        ctx.fillStyle = theme.textMute;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(b.label, xa + 4, rect.y + 4);
      }
    }
  }

  if (right && spec.domains.right) {
    drawValueAxis(ctx, right, rect, theme, {
      side: "right",
      grid: true,
      ...sideAxisOptions(spec, spec.rightFormat, spec.domains.right),
    });
  }
  if (left && spec.domains.left) {
    drawValueAxis(ctx, left, rect, theme, {
      side: "left",
      grid: !right,
      ...sideAxisOptions(spec, spec.leftFormat, spec.domains.left),
    });
  }
  if (spec.showTimeAxis) drawTimeAxis(ctx, xs, rect, theme);

  // Markers are dashed verticals in every pane; only the main pane labels them.
  const inRange = (t: number) => Number.isFinite(t) && t >= spec.range.t0 && t <= spec.range.t1;
  ctx.save();
  ctx.setLineDash([3, 3]);
  ctx.lineWidth = 1;
  for (const m of spec.markers) {
    if (!inRange(m.t)) continue;
    const x = Math.round(xs.toPx(m.t)) + 0.5;
    ctx.strokeStyle = withAlpha(m.color ?? theme.textMute, 0.75);
    ctx.beginPath();
    ctx.moveTo(x, rect.y);
    ctx.lineTo(x, rect.y + rect.h);
    ctx.stroke();
  }
  ctx.restore();
  if (spec.role === "main") {
    let lastRight = Number.NEGATIVE_INFINITY;
    setFont(ctx, theme, 10);
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    for (const m of spec.markers) {
      if (!inRange(m.t)) continue;
      const x = xs.toPx(m.t) + 3;
      if (x < lastRight + 6) continue;
      ctx.fillStyle = m.color ?? theme.text;
      ctx.fillText(m.label, x, rect.y + 2);
      lastRight = x + ctx.measureText(m.label).width;
    }
  }

  const slots = barSlots(spec.entries);
  clipTo(ctx, rect);
  // Fan bands sit beneath every line; a band needs both of its series visible on the same axis.
  for (const e of spec.entries) {
    if (!e.fillTo) continue;
    const lower = spec.entries.find((x) => x.id === e.fillTo && x.axis === e.axis && x.pane === e.pane);
    const ys = e.axis === "left" ? left : right;
    if (!lower || !ys) continue;
    drawBand(ctx, e, lower, xs, ys);
  }
  for (const e of spec.entries) {
    const pd = e.axis === "left" ? spec.domains.left : spec.domains.right;
    const ys = e.axis === "left" ? left : right;
    if (!pd || !ys) continue;
    drawEntry(ctx, e, xs, ys, baselineOf(pd), slots.get(slotKey(e)), Math.min(rect.w * 0.05, 24));
  }
  const T = spec.crosshairT;
  if (T != null) {
    drawCrosshairX(ctx, xs.toPx(T), rect, theme);
    const cx = xs.toPx(T);
    for (const e of spec.entries) {
      const pd = e.axis === "left" ? spec.domains.left : spec.domains.right;
      const ys = e.axis === "left" ? left : right;
      if (!pd || !ys) continue;
      const p = pointNear(e.points, T, e.tolMs);
      if (!p || !isPlottable(p.v)) continue;
      ctx.beginPath();
      ctx.arc(cx, ys.toPx(p.v), 3, 0, Math.PI * 2);
      ctx.fillStyle = theme.bg;
      ctx.fill();
      ctx.strokeStyle = e.color;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }
  ctx.restore();

  for (const r of spec.refLines) {
    const onLeft = (r.axis ?? "right") === "left";
    const sc = onLeft ? left : right;
    if (!sc || !Number.isFinite(r.value)) continue;
    const y = sc.toPx(r.value);
    const color = r.color ?? theme.textMute;
    if (!onLeft) {
      drawRefLine(ctx, y, rect, color, r.label, theme);
      continue;
    }
    // Left-axis tags sit inside the plot: the right gutter belongs to the right axis labels.
    drawRefLine(ctx, y, rect, color);
    if (r.label && Number.isFinite(y) && y >= rect.y && y <= rect.y + rect.h) {
      setFont(ctx, theme, 10);
      ctx.fillStyle = color;
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(r.label, rect.x + 4, y - 2);
    }
  }

  if (spec.caption) {
    setFont(ctx, theme, 10, false);
    ctx.fillStyle = theme.textMute;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(spec.caption, rect.x + 6, rect.y + 4);
  }

  // Axis titles: the scale name (thousands, billions, x1e-6) and the unit, at the top corner of each axis side.
  for (const side of ["left", "right"] as const) {
    const text = sideCaption(spec, side);
    if (!text) continue;
    setFont(ctx, theme, 10, false);
    ctx.fillStyle = theme.textMute;
    ctx.textBaseline = "top";
    ctx.textAlign = side === "left" ? "left" : "right";
    ctx.fillText(text, side === "left" ? rect.x + 6 : rect.x + rect.w - 6, rect.y + 4);
  }
}

interface PlotPaneProps {
  spec: PaneSpec;
  label: string;
  handlers: PointerHandlers;
  /** Fill the remaining stack height (main pane) instead of a fixed height. */
  grow?: boolean;
  heightPx?: number;
  exportCanvas?: MutableRefObject<HTMLCanvasElement | null>;
  /** The T key cycles the chart type (only when the chart offers the type switch). */
  typeKey?: boolean;
}

function PlotPane({ spec, label, handlers, grow = false, heightPx, exportCanvas, typeKey = false }: PlotPaneProps) {
  const theme = useVizTheme();
  const { hostRef, canvasRef, size } = useCanvas(
    (ctx, s) => paintPane(ctx, s, theme, spec),
    [spec, theme],
  );
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const role = spec.role;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const deltaY = Math.max(-300, Math.min(300, e.deltaY));
      handlersRef.current.wheel(posOf(e, el), deltaY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [hostRef]);

  useEffect(() => {
    if (exportCanvas) exportCanvas.current = canvasRef.current;
  });

  const tip = spec.tooltip;
  return (
    <div
      ref={hostRef}
      className={`viz-host ts-pane${role === "lower" ? " ts-pane--lower" : ""}`}
      role="img"
      aria-label={label}
      aria-keyshortcuts={role === "lower" ? undefined : typeKey ? "ArrowLeft ArrowRight + - 0 T" : "ArrowLeft ArrowRight + - 0"}
      title={
        role === "lower"
          ? undefined
          : `Drag or ←/→ to pan · wheel or +/− to zoom · double-click or 0 to reset${typeKey ? " · T to change chart type" : ""}`
      }
      tabIndex={role === "lower" ? -1 : 0}
      onKeyDown={(e) => {
        if (handlers.key(e.key)) e.preventDefault();
      }}
      data-pane={role}
      style={grow ? { flex: "1 1 0", height: "auto", minHeight: 96 } : { height: heightPx }}
      onPointerDown={(e: ReactPointerEvent<HTMLDivElement>) => {
        if (e.button === 0) capturePointer(e);
        handlers.down(posOf(e, e.currentTarget), e.button);
      }}
      onPointerMove={(e: ReactPointerEvent<HTMLDivElement>) => handlers.move(role, posOf(e, e.currentTarget))}
      onPointerUp={() => handlers.up()}
      onPointerCancel={() => handlers.up()}
      onPointerLeave={() => handlers.leave()}
      onDoubleClick={() => handlers.reset()}
    >
      <canvas ref={canvasRef} className="viz-canvas" />
      {tip && (
        <VizTooltip
          x={tip.x}
          y={tip.y}
          hostWidth={size.width}
          hostHeight={size.height}
          title={tip.title}
          rows={tip.rows}
          footer={tip.footer}
        />
      )}
    </div>
  );
}

/** General multi-series time chart: zoom, pan, crosshair, legend, bands, markers, lower pane. */
export function TimeSeriesChart(props: TimeSeriesChartProps) {
  const {
    series,
    bands = [],
    refLines = [],
    markers = [],
    title,
    subtitle,
    height = 280,
    fill = false,
    yLog = false,
    allowTypeSwitch = false,
    valueFormat,
    rightValueFormat,
    lowerPane,
    source,
    asOf,
    note,
    exportName,
    emptyText,
    testId,
    controls,
    hideValueModes = false,
    hidePresets = false,
  } = props;
  const theme = useVizTheme();
  const lowerSeries = lowerPane?.series;
  const lowerHeight = lowerPane ? (lowerPane.height ?? LOWER_DEFAULT_HEIGHT) : 0;
  const bodyHeight = height + (lowerPane ? lowerHeight + STACK_GAP : 0);

  const [normMode, setNormMode] = useState<TsNormalize>(props.normalize ?? "none");
  const [typeChoice, setTypeChoiceState] = useState<SwitchKind>(() => dominantKind(series));
  /* Screen readers hear each chart-type change once, through this polite live region. */
  const [typeAnnouncement, setTypeAnnouncement] = useState("");
  const setTypeChoice = (kind: SwitchKind) => {
    setTypeChoiceState(kind);
    setTypeAnnouncement(`Chart type: ${chartTypeLabel(kind)}`);
  };
  const [hiddenOverrides, setHiddenOverrides] = useState<Map<string, boolean>>(() => new Map());
  const [range, setRange] = useState<TsRange | null>(null);
  const [preset, setPreset] = useState<TsPreset | "">("ALL");
  const [hover, setHover] = useState<Hover | null>(null);
  const dragRef = useRef<{ startX: number; start: TsRange } | null>(null);
  const exportCanvas = useRef<HTMLCanvasElement | null>(null);

  const entries = useMemo<Entry[]>(() => {
    const out: Entry[] = [];
    const add = (s: TsSeries, pane: Pane) => {
      const mode: TsNormalize = pane === "main" ? normMode : "none";
      const points = normalizeSeries(cleanPoints(s.points), mode);
      const spacingMs = medianSpacing(points.map((p) => p.t));
      out.push({
        id: s.id,
        label: s.label,
        unit: s.unit,
        source: s.source,
        color: s.color ?? seriesColor(theme, out.length),
        kind: effectiveKind(s, allowTypeSwitch ? typeChoice : null),
        axis: s.axis ?? "right",
        dashed: s.dashed === true,
        width: Math.max(0.5, s.width ?? 1.5),
        pane,
        mode,
        defaultHidden: s.hidden === true,
        points,
        spacingMs,
        tolMs: spacingMs > 0 ? spacingMs * 0.75 : 0,
        fillTo: s.fillTo,
      });
    };
    series.forEach((s) => add(s, "main"));
    (lowerSeries ?? []).forEach((s) => add(s, "lower"));
    return out;
  }, [series, lowerSeries, normMode, allowTypeSwitch, typeChoice, theme]);

  const isHidden = (e: Entry): boolean => hiddenOverrides.get(e.id) ?? e.defaultHidden;
  const visible = entries.filter((e) => !isHidden(e));
  const merged = mergedTimes(visible.map((e) => e.points));
  const bounds = dataBounds(visible.map((e) => e.points));
  const spacingAll = medianSpacing(merged);
  const minSpan = Math.max(1, spacingAll * 3);
  const effRange: TsRange | null = bounds ? (range ? clampRange(range, bounds, minSpan) : bounds) : null;

  // A side is drawn when a visible series or a reference line sits on it, so a
  // line on an axis with no series still gets its scale and gutter.
  const sideHasRef = (side: Side): boolean =>
    [...refLines, ...(lowerPane?.refLines ?? [])].some(
      (r) => (r.axis ?? "right") === side && Number.isFinite(r.value),
    );
  const leftUsed = visible.some((e) => e.axis === "left") || sideHasRef("left");
  const rightUsed = visible.some((e) => e.axis === "right") || sideHasRef("right") || !leftUsed;
  const gutters: Gutters = {
    left: leftUsed ? AXIS_GUTTER : EDGE_GUTTER,
    right: rightUsed ? AXIS_GUTTER : EDGE_GUTTER,
  };
  const mainFormats = {
    left: valueFormat,
    right: rightValueFormat ?? (leftUsed ? undefined : valueFormat),
  };
  const formatFor = (e: Entry): TsValueFormat | undefined =>
    e.pane === "lower" ? lowerPane?.valueFormat : mainFormats[e.axis];

  const domainsFor = (pane: Pane, lines: TsRefLine[]): Sides => {
    const out: Sides = { left: null, right: null };
    if (!effRange) return out;
    const inPane = visible.filter((e) => e.pane === pane);
    for (const side of ["left", "right"] as const) {
      const ofSide = inPane.filter((e) => e.axis === side);
      const refsOnSide = lines.filter((r) => (r.axis ?? "right") === side && Number.isFinite(r.value));
      if (ofSide.length === 0 && refsOnSide.length === 0) continue;
      const lists: TsPoint[][] = ofSide.map((e) => e.points);
      for (const r of refsOnSide) lists.push([{ t: effRange.t0, v: r.value }]);
      const includeZero = ofSide.some((e) => e.kind === "bar");
      out[side] = visibleDomain(lists, effRange, { log: yLog, includeZero });
    }
    return out;
  };
  const mainDomains = domainsFor("main", refLines);
  const lowerDomains = domainsFor("lower", lowerPane?.refLines ?? []);

  const latest = useRef<LatestState>({ bounds: null, range: null, gutters, minSpan: 1 });
  latest.current = { bounds, range: effRange, gutters, minSpan };

  const hoverT = hover && effRange ? timeAtPx(hover.x, hover.width, effRange, gutters) : null;
  const anchorT = hoverT != null ? nearestSorted(merged, hoverT) : null;
  const tooltipTitle = anchorT != null ? formatTimeFull(anchorT, spacingAll > 0 && spacingAll < DAY_MS) : "";
  const tipRows: TooltipRow[] =
    anchorT == null
      ? []
      : visible.map((e) => {
          const p = pointNear(e.points, anchorT, e.tolMs);
          return {
            label: e.label,
            value: formatExactValue(p ? p.v : null, e.mode, formatFor(e), e.unit),
            color: e.color,
          };
        });
  // The footer names the provider behind the rows and the observation the readout sits on.
  const tipSources = Array.from(new Set(visible.map((e) => e.source).filter((x): x is string => !!x)));
  const sourceText = tipSources.length > 0 ? tipSources.join(" · ") : (source ?? null);
  const tipFooter =
    anchorT == null ? undefined : `Source: ${sourceText ?? "not stated"} · observation ${tooltipTitle}`;
  const tipFor = (pane: Pane): Tip | null =>
    hover && hover.pane === pane && anchorT != null
      ? { x: hover.x, y: hover.y, title: tooltipTitle, rows: tipRows, footer: tipFooter }
      : null;

  const handlers: PointerHandlers = {
    down: (pos, button) => {
      const L = latest.current;
      if (button !== 0 || !L.range) return;
      dragRef.current = { startX: pos.x, start: L.range };
    },
    move: (pane, pos) => {
      const L = latest.current;
      if (!L.bounds || !L.range) return;
      const drag = dragRef.current;
      const plotW = plotWidth(pos.width, L.gutters);
      if (drag) {
        const span = drag.start.t1 - drag.start.t0;
        setRange(panRange(drag.start, (-(pos.x - drag.startX) * span) / plotW, L.bounds));
        setPreset("");
        return;
      }
      const inside = pos.x >= L.gutters.left && pos.x <= L.gutters.left + plotW;
      setHover(inside ? { pane, x: pos.x, y: pos.y, width: pos.width } : null);
    },
    up: () => {
      dragRef.current = null;
    },
    leave: () => {
      dragRef.current = null;
      setHover(null);
    },
    wheel: (pos, deltaY) => {
      const L = latest.current;
      if (!L.bounds || !L.range || deltaY === 0 || !Number.isFinite(deltaY)) return;
      const anchor = timeAtPx(pos.x, pos.width, L.range, L.gutters);
      setRange(zoomRange(L.range, anchor, Math.exp(deltaY * WHEEL_SENSITIVITY), L.bounds, L.minSpan));
      setPreset("");
    },
    reset: () => {
      setRange(null);
      setPreset("ALL");
    },
    key: (key) => {
      const L = latest.current;
      if ((key === "t" || key === "T") && allowTypeSwitch) {
        setTypeChoice(nextChartType(typeChoice));
        return true;
      }
      if (key === "0" || key === "Home") {
        setRange(null);
        setPreset("ALL");
        return true;
      }
      if (!L.bounds || !L.range) return false;
      const span = L.range.t1 - L.range.t0;
      if (key === "ArrowLeft" || key === "ArrowRight") {
        setRange(panRange(L.range, (key === "ArrowLeft" ? -0.1 : 0.1) * span, L.bounds));
        setPreset("");
        return true;
      }
      if (key === "+" || key === "=" || key === "-" || key === "_") {
        const zoomIn = key === "+" || key === "=";
        const centre = L.range.t0 + span / 2;
        setRange(zoomRange(L.range, centre, zoomIn ? 0.8 : 1.25, L.bounds, L.minSpan));
        setPreset("");
        return true;
      }
      return false;
    },
  };

  const toggle = (id: string) => {
    const e = entries.find((x) => x.id === id);
    if (!e) return;
    const nowHidden = isHidden(e);
    setHiddenOverrides((prev) => new Map(prev).set(id, !nowHidden));
  };

  const pickPreset = (p: TsPreset | "") => {
    if (!bounds || p === "") return;
    setRange(p === "ALL" ? null : presetRange(p, bounds));
    setPreset(p);
  };

  const legend: LegendItem[] = entries.map((e) => ({
    id: e.id,
    label: e.label,
    color: e.color,
    hidden: isHidden(e),
    dashed: e.dashed,
    value: withUnit(formatSeriesValue(lastFinite(e.points), e.mode, formatFor(e)), e.mode, formatFor(e), e.unit),
  }));

  const exportCsv = () => {
    if (!exportName) return;
    const header = ["time_utc", ...visible.map((e) => e.label)];
    const lookups = visible.map((e) => {
      const byT = new Map<number, number | null>();
      for (const p of e.points) byT.set(p.t, p.v);
      return byT;
    });
    const rows = merged.map((t) => [new Date(t).toISOString(), ...lookups.map((m) => m.get(t) ?? null)]);
    const note =
      normMode === "percent"
        ? "main series as percent change from first value"
        : normMode === "index100"
          ? "main series rebased to 100 at first value"
          : "values as plotted";
    downloadCsv(fileSlug(exportName), header, rows, { source: source ?? null, asOf: asOf ?? null, note });
  };
  const exportPng = () => {
    if (exportName) downloadCanvasPng(exportCanvas.current, fileSlug(exportName));
  };

  let emptyWhy: string | null = null;
  if (entries.length === 0) emptyWhy = "No series to plot.";
  else if (visible.length === 0) emptyWhy = "Every series is hidden. Select a legend chip to show one.";
  else if (!bounds) emptyWhy = "No plottable values: every point is a gap.";
  else if (!mainDomains.left && !mainDomains.right && !lowerDomains.left && !lowerDomains.right) {
    emptyWhy = "No values inside the selected time range.";
  }
  const emptyMsg = emptyWhy ? (emptyText ?? emptyWhy) : null;

  const paintRange: TsRange = effRange ?? { t0: 0, t1: 0 };
  const mainSpec: PaneSpec = {
    role: "main",
    mode: normMode,
    showTimeAxis: !lowerPane,
    gutters,
    range: paintRange,
    entries: visible.filter((e) => e.pane === "main"),
    domains: mainDomains,
    refLines,
    markers,
    bands,
    leftFormat: mainFormats.left,
    rightFormat: mainFormats.right,
    crosshairT: anchorT,
    tooltip: tipFor("main"),
  };
  const lowerSpec: PaneSpec | null = lowerPane
    ? {
        role: "lower",
        mode: "none",
        showTimeAxis: true,
        gutters,
        range: paintRange,
        entries: visible.filter((e) => e.pane === "lower"),
        domains: lowerDomains,
        refLines: lowerPane.refLines ?? [],
        markers,
        bands,
        leftFormat: lowerPane.valueFormat,
        rightFormat: lowerPane.valueFormat,
        caption: lowerPane.title,
        crosshairT: anchorT,
        tooltip: tipFor("lower"),
      }
    : null;

  /* Calm by default: range presets only when there is enough history to
     choose from (a week or more), value modes only when two or more series
     are compared. A
     pane that owns these controls hides them outright. */
  const spanDays = bounds ? (bounds.t1 - bounds.t0) / 86_400_000 : 0;
  const mainSeriesCount = entries.filter((e) => e.pane === "main").length;
  const showPresets = !hidePresets && spanDays >= 7;
  const showValueModes = !hideValueModes && (mainSeriesCount >= 2 || props.normalize != null);

  const controlsNode = (
    <div className="ts-controls">
      {allowTypeSwitch && (
        <Segmented<SwitchKind>
          options={SWITCH_OPTIONS}
          value={typeChoice}
          onChange={setTypeChoice}
          ariaLabel="Chart type"
        />
      )}
      {showValueModes && (
        <Segmented<TsNormalize>
          options={NORM_OPTIONS}
          value={normMode}
          onChange={setNormMode}
          ariaLabel="Value display"
        />
      )}
      {bounds && showPresets && (
        <Segmented<TsPreset | "">
          options={PRESET_OPTIONS}
          value={preset}
          onChange={pickPreset}
          ariaLabel="Time range"
        />
      )}
      {controls}
    </div>
  );

  const titleText = typeof title === "string" ? title : null;
  const shown = `${visible.length} of ${entries.length} series shown`;
  const ariaLabel = `${titleText ?? "Time series chart"}: ${shown}`;

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={controlsNode}
      legend={legend}
      onToggleLegend={toggle}
      onExportCsv={exportName ? exportCsv : undefined}
      onExportPng={exportName ? exportPng : undefined}
      source={source}
      asOf={asOf}
      note={note}
      height={bodyHeight}
      fill={fill}
      testId={testId}
    >
      <div className="ts-stack">
        <PlotPane
          spec={mainSpec}
          label={ariaLabel}
          handlers={handlers}
          grow
          exportCanvas={exportCanvas}
          typeKey={allowTypeSwitch}
        />
        {lowerSpec && (
          <PlotPane
            spec={lowerSpec}
            label={`${lowerPane?.title ?? "Lower pane"} for ${titleText ?? "time series"}`}
            handlers={handlers}
            heightPx={lowerHeight}
          />
        )}
        {emptyMsg && (
          <div className="ts-empty">
            <VizEmpty>{emptyMsg}</VizEmpty>
          </div>
        )}
        <div className="ts-live" aria-live="polite">
          {allowTypeSwitch ? typeAnnouncement : ""}
        </div>
      </div>
    </VizFrame>
  );
}
