/**
 * showMe viz kit — categorical bar chart.
 *
 * Open interest by strike (mirror call / put), max-pain profiles (single
 * series with the minimum highlighted), flows around zero (diverging),
 * factor quantiles and period returns. Bars, optional line overlays on a
 * secondary axis, dashed markers (spot, max pain), reference lines, value
 * labels where they fit, hover that lights the whole category band with
 * every series in a tooltip, click-to-select, legend toggles, CSV / PNG export.
 * All geometry lives in ./bars.ts; this file only paints it.
 */
import { useMemo, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { isFiniteNumber } from "./format";
import { drawBandAxis, drawRefLine, setFont, type Rect } from "./axes";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import {
  axisLabelFormatter,
  barGeometry,
  barRects,
  barSegments,
  fitLabel,
  finiteOrNull,
  formatBarValue,
  labelStep,
  lineDomain,
  resolveCategory,
  resolveMarkerPosition,
  segmentDomain,
  valueLabelFits,
  lineRuns,
  type BarGeometry,
  type BarMode,
  type BarMarker,
  type BarOrientation,
  type BarSegment,
  type BarSeries,
  type ValueFormat,
} from "./bars";
import type { Domain, ValueScale } from "./ticks";
import { useCanvas, localPoint, type CanvasSize } from "./useCanvas";
import { useVizTheme, withAlpha, seriesColor, type VizTheme } from "./theme";
import { VizEmpty, VizFrame, VizTooltip, type LegendItem, type TooltipRow } from "./VizFrame";

export type { BarSeries, BarMarker, BarMode, BarOrientation, ValueFormat } from "./bars";

export interface BarRefLine {
  value: number;
  label?: string;
  color?: string;
}

export interface BarChartProps {
  categories: string[];
  series: BarSeries[];
  mode?: BarMode;
  orientation?: BarOrientation;
  markers?: BarMarker[];
  /** Category label or index drawn emphasised (and bolded on its axis label). */
  highlight?: number | string;
  /** Colour each bar by its sign (positive / negative theme colours). */
  colorBySign?: boolean;
  valueFormat?: ValueFormat;
  showValues?: "auto" | "always" | "never";
  refLines?: BarRefLine[];
  onSelectCategory?: (index: number) => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  controls?: ReactNode;
  height?: number;
  fill?: boolean;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  exportName?: string;
  emptyText?: string;
  testId?: string;
}

interface Indexed {
  series: BarSeries;
  /** Position in the series prop (drives the default palette colour). */
  index: number;
}

interface Model {
  /** Why nothing can be drawn, or null. */
  reason: string | null;
  visible: Indexed[];
  bars: Indexed[];
  lines: Indexed[];
  segments: BarSegment[];
  primaryDomain: Domain;
  secondaryDomain: Domain | null;
}

function mergeDomain(a: Domain, b: Domain | null): Domain {
  return b ? { min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) } : a;
}

function buildModel(
  categories: readonly string[],
  series: readonly BarSeries[],
  mode: BarMode,
  orientation: BarOrientation,
  hidden: ReadonlySet<string>,
): Model {
  const all: Indexed[] = series.map((s, index) => ({ series: s, index }));
  const visible = all.filter((x) => !hidden.has(x.series.id));
  const bars = visible.filter((x) => x.series.kind !== "line");
  const lines = visible.filter((x) => x.series.kind === "line");
  const segments = barSegments(
    bars.map((x) => x.series.values),
    categories.length,
    mode,
  );
  const vertical = orientation === "vertical";
  // Lines on the right get a secondary scale (vertical only); everything else shares the primary scale.
  const primaryLines = lines.filter((x) => !vertical || x.series.axis !== "right");
  const secondaryLines = vertical ? lines.filter((x) => x.series.axis === "right") : [];
  const hasFinite = lines.some((x) => x.series.values.some((v) => finiteOrNull(v) != null));

  let reason: string | null = null;
  if (categories.length === 0) reason = "No categories to plot.";
  else if (series.length === 0) reason = "No series to plot.";
  else if (visible.length === 0) reason = "Every series is hidden. Show one from the legend.";
  else if (segments.length === 0 && !hasFinite) reason = "No finite values to plot: every value is missing.";

  const barDomain = segmentDomain(segments);
  const primaryLineDomain = lineDomain(primaryLines.map((x) => x.series.values));
  return {
    reason,
    visible,
    bars,
    lines,
    segments,
    primaryDomain: mergeDomain(barDomain, primaryLineDomain),
    secondaryDomain: lineDomain(secondaryLines.map((x) => x.series.values)),
  };
}

interface Scene {
  categories: readonly string[];
  model: Model;
  orientation: BarOrientation;
  mode: BarMode;
  signColors: boolean;
  fmt: ValueFormat | undefined;
  showValues: "auto" | "always" | "never";
  markers: readonly BarMarker[];
  refLines: readonly BarRefLine[];
  /** Hovered or highlighted category, -1 for none. */
  activeIdx: number;
}

function geometryFor(size: CanvasSize, scene: Scene): BarGeometry {
  return barGeometry({
    size,
    orientation: scene.orientation,
    categories: scene.categories,
    domain: scene.model.primaryDomain,
    secondaryDomain: scene.model.secondaryDomain,
  });
}

function seriesHue(theme: VizTheme, x: Indexed): string {
  return x.series.color ?? seriesColor(theme, x.index);
}

function barFill(theme: VizTheme, scene: Scene, bar: Indexed, value: number): string {
  if (scene.signColors && isFiniteNumber(value)) {
    return withAlpha(value >= 0 ? theme.positive : theme.negative, 0.85);
  }
  return withAlpha(seriesHue(theme, bar), 0.85);
}

function drawVerticalTicks(
  ctx: CanvasRenderingContext2D,
  scale: ValueScale,
  rect: Rect,
  theme: VizTheme,
  side: "left" | "right",
  label: (v: number) => string,
  grid: boolean,
): void {
  setFont(ctx, theme, 10);
  ctx.textBaseline = "middle";
  ctx.textAlign = side === "left" ? "right" : "left";
  for (const v of scale.ticks(5).values) {
    const y = Math.round(scale.toPx(v)) + 0.5;
    if (y < rect.y - 0.5 || y > rect.y + rect.h + 0.5) continue;
    if (grid) {
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(rect.x, y);
      ctx.lineTo(rect.x + rect.w, y);
      ctx.stroke();
    }
    ctx.fillStyle = theme.textMute;
    ctx.fillText(label(v), side === "left" ? rect.x - 6 : rect.x + rect.w + 6, y);
  }
}

function drawHorizontalTicks(
  ctx: CanvasRenderingContext2D,
  scale: ValueScale,
  rect: Rect,
  theme: VizTheme,
  label: (v: number) => string,
): void {
  setFont(ctx, theme, 10);
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  let lastRight = Number.NEGATIVE_INFINITY;
  for (const v of scale.ticks(5).values) {
    const x = Math.round(scale.toPx(v)) + 0.5;
    if (x < rect.x - 0.5 || x > rect.x + rect.w + 0.5) continue;
    ctx.strokeStyle = theme.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, rect.y);
    ctx.lineTo(x, rect.y + rect.h);
    ctx.stroke();
    const text = label(v);
    const w = ctx.measureText(text).width;
    if (x - w / 2 < lastRight + 8) continue;
    lastRight = x + w / 2;
    ctx.fillStyle = theme.textMute;
    ctx.fillText(text, x, rect.y + rect.h + 6);
  }
}

function drawLeftCategoryLabels(
  ctx: CanvasRenderingContext2D,
  band: BarGeometry["band"],
  categories: readonly string[],
  rect: Rect,
  theme: VizTheme,
  activeIdx: number,
): void {
  setFont(ctx, theme, 10);
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const every = labelStep(10, band.step, 2);
  const maxPx = Math.max(0, rect.x - 12);
  categories.forEach((label, i) => {
    const active = i === activeIdx;
    if (i % every !== 0 && !active) return;
    ctx.fillStyle = active ? theme.text : theme.textMute;
    ctx.fillText(fitLabel(label, maxPx), rect.x - 6, band.center(i));
  });
}

function drawVerticalRef(
  ctx: CanvasRenderingContext2D,
  x: number,
  rect: Rect,
  color: string,
  label: string | undefined,
  theme: VizTheme,
): void {
  if (x < rect.x || x > rect.x + rect.w) return;
  const xx = Math.round(x) + 0.5;
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(xx, rect.y);
  ctx.lineTo(xx, rect.y + rect.h);
  ctx.stroke();
  ctx.restore();
  if (label) {
    setFont(ctx, theme, 10);
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(label, xx + 3, rect.y + 2);
  }
}

function paintBars(ctx: CanvasRenderingContext2D, size: CanvasSize, scene: Scene, theme: VizTheme): void {
  const { model, categories, orientation, fmt, showValues, markers, refLines, activeIdx } = scene;
  if (model.reason) return;
  const geo = geometryFor(size, scene);
  const { rect, band, value, secondary } = geo;
  const vertical = orientation === "vertical";
  const n = categories.length;

  // Hovered / highlighted category band.
  if (activeIdx >= 0) {
    ctx.fillStyle = withAlpha(theme.text, 0.06);
    if (vertical) ctx.fillRect(rect.x + activeIdx * band.step, rect.y, band.step, rect.h);
    else ctx.fillRect(rect.x, rect.y + activeIdx * band.step, rect.w, band.step);
  }

  // Value axes.
  const primaryLabel = axisLabelFormatter(geo.primaryDomain, fmt);
  if (vertical) {
    drawVerticalTicks(ctx, value, rect, theme, "left", primaryLabel, true);
    if (secondary && geo.secondaryDomain) {
      drawVerticalTicks(ctx, secondary, rect, theme, "right", axisLabelFormatter(geo.secondaryDomain), false);
    }
  } else {
    drawHorizontalTicks(ctx, value, rect, theme, primaryLabel);
  }

  // Bars.
  const rects = barRects(model.segments, {
    mode: scene.mode,
    seriesCount: model.bars.length,
    band,
    toPx: value.toPx,
  });
  for (const r of rects) {
    const bar = model.bars[r.series];
    if (!bar) continue;
    ctx.fillStyle = barFill(theme, scene, bar, r.value);
    const lo = Math.min(r.val0, r.val1);
    const len = Math.max(1, Math.abs(r.val1 - r.val0));
    if (vertical) ctx.fillRect(r.band0, lo, r.bandSize, len);
    else ctx.fillRect(lo, r.band0, len, r.bandSize);
  }

  // Value labels at the bar end, only where they fit (or always / never).
  if (showValues !== "never") {
    setFont(ctx, theme, 10);
    ctx.fillStyle = theme.text;
    for (const r of rects) {
      const text = formatBarValue(r.value, fmt);
      const fits = valueLabelFits(orientation, ctx.measureText(text).width, r.bandSize);
      if (showValues === "auto" && !fits) continue;
      if (vertical) {
        const up = r.val1 <= r.val0;
        ctx.textAlign = "center";
        ctx.textBaseline = up ? "bottom" : "top";
        const y = up ? Math.min(r.val0, r.val1) - 3 : Math.max(r.val0, r.val1) + 3;
        ctx.fillText(text, r.band0 + r.bandSize / 2, y);
      } else {
        const right = r.val1 >= r.val0;
        ctx.textAlign = right ? "left" : "right";
        ctx.textBaseline = "middle";
        const x = right ? Math.max(r.val0, r.val1) + 4 : Math.min(r.val0, r.val1) - 4;
        ctx.fillText(text, x, r.band0 + r.bandSize / 2);
      }
    }
  }

  // Line overlays (secondary scale on the right when vertical).
  for (const line of model.lines) {
    const scale = vertical && line.series.axis === "right" ? secondary : value;
    if (!scale) continue;
    const color = seriesHue(theme, line);
    const runs = lineRuns(
      line.series.values,
      n,
      (i) => band.center(i),
      (v) => scale.toPx(v),
    );
    const at = (p: { cat: number; val: number }): [number, number] =>
      vertical ? [p.cat, p.val] : [p.val, p.cat];
    ctx.setLineDash([]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (const run of runs) {
      run.forEach((p, k) => {
        const [x, y] = at(p);
        if (k === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
    }
    ctx.stroke();
    ctx.fillStyle = color;
    for (const run of runs) {
      for (const p of run) {
        const [x, y] = at(p);
        ctx.beginPath();
        ctx.arc(x, y, 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Reference lines on the primary value scale.
  for (const ref of refLines) {
    if (!isFiniteNumber(ref.value)) continue;
    const color = ref.color ?? theme.textMute;
    const pos = value.toPx(ref.value);
    if (vertical) drawRefLine(ctx, pos, rect, color, ref.label, theme);
    else drawVerticalRef(ctx, pos, rect, color, ref.label, theme);
  }

  // Markers at a category label or a numeric position between categories.
  markers.forEach((m, k) => {
    const pos = resolveMarkerPosition(categories, m.at);
    if (pos == null) return;
    const c = band.center(0) + pos * band.step;
    const inside = vertical ? c >= rect.x && c <= rect.x + rect.w : c >= rect.y && c <= rect.y + rect.h;
    if (!inside) return;
    const p = Math.round(c) + 0.5;
    const color = m.color ?? theme.accent;
    ctx.save();
    ctx.setLineDash([5, 3]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (vertical) {
      ctx.moveTo(p, rect.y);
      ctx.lineTo(p, rect.y + rect.h);
    } else {
      ctx.moveTo(rect.x, p);
      ctx.lineTo(rect.x + rect.w, p);
    }
    ctx.stroke();
    ctx.restore();
    setFont(ctx, theme, 10, false);
    const w = ctx.measureText(m.label).width;
    const row = k % 3;
    const lx = vertical ? p + 4 : rect.x + rect.w - 4 - w;
    const ly = vertical ? rect.y + 2 + row * 13 : p - 13 - row * 13;
    ctx.fillStyle = withAlpha(theme.bg, 0.8);
    ctx.fillRect(lx - 2, ly, w + 4, 12);
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(m.label, lx, ly + 1);
  });

  // Category labels last so they sit over the grid.
  if (vertical) {
    drawBandAxis(ctx, band, categories, rect, theme, { highlight: activeIdx >= 0 ? activeIdx : null });
  } else {
    drawLeftCategoryLabels(ctx, band, categories, rect, theme, activeIdx);
  }
}

export function BarChart({
  categories,
  series,
  mode = "grouped",
  orientation = "vertical",
  markers,
  highlight,
  colorBySign = false,
  valueFormat,
  showValues = "auto",
  refLines,
  onSelectCategory,
  title,
  subtitle,
  controls,
  height,
  fill,
  source,
  asOf,
  note,
  exportName,
  emptyText,
  testId,
}: BarChartProps) {
  const theme = useVizTheme();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [hover, setHover] = useState(-1);
  const [pointer, setPointer] = useState({ x: 0, y: 0 });

  const model = useMemo(
    () => buildModel(categories, series, mode, orientation, hidden),
    [categories, series, mode, orientation, hidden],
  );
  const highlightIdx = resolveCategory(categories, highlight);
  const scene: Scene = {
    categories,
    model,
    orientation,
    mode,
    signColors: colorBySign || mode === "diverging",
    fmt: valueFormat,
    showValues,
    markers: markers ?? [],
    refLines: refLines ?? [],
    activeIdx: hover >= 0 ? hover : highlightIdx,
  };

  const { hostRef, canvasRef, size } = useCanvas(
    (ctx, s) => paintBars(ctx, s, scene, theme),
    [
      model,
      categories,
      series,
      mode,
      orientation,
      markers,
      highlight,
      colorBySign,
      valueFormat,
      showValues,
      refLines,
      hover,
      theme,
    ],
  );

  const toggleSeries = (id: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (model.reason) return;
    const p = localPoint(e, e.currentTarget);
    const geo = geometryFor(size, scene);
    const r = geo.rect;
    const inPlot = p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
    setPointer(p);
    setHover(inPlot ? geo.band.indexAt(orientation === "vertical" ? p.x : p.y) : -1);
  };

  const onClick = () => {
    if (hover >= 0 && onSelectCategory) onSelectCategory(hover);
  };

  const drawable = !model.reason;
  const shape = `${orientation} ${mode} bar chart`;
  const ariaLabel = `${shape}, ${categories.length} categories, ${series.length} series`;
  const emptyMsg = model.reason ? (emptyText ?? model.reason) : null;
  const legend: LegendItem[] | undefined =
    series.length > 1
      ? series.map((s, i) => ({
          id: s.id,
          label: s.label,
          color: s.color ?? seriesColor(theme, i),
          hidden: hidden.has(s.id),
        }))
      : undefined;

  const tooltipRows: TooltipRow[] = drawable
    ? model.visible.map((x) => ({
        label: x.series.label,
        value: formatBarValue(finiteOrNull(x.series.values[hover]), valueFormat),
        color: seriesHue(theme, x),
      }))
    : [];
  const tooltip =
    drawable && hover >= 0 && hover < categories.length ? (
      <VizTooltip
        x={pointer.x}
        y={pointer.y}
        hostWidth={size.width}
        hostHeight={size.height}
        title={categories[hover]}
        rows={tooltipRows}
      />
    ) : null;

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={controls}
      legend={legend}
      onToggleLegend={legend ? toggleSeries : undefined}
      onExportCsv={
        exportName && drawable
          ? () =>
              downloadCsv(
                fileSlug(exportName),
                ["category", ...model.visible.map((x) => x.series.label)],
                categories.map((c, i) => [c, ...model.visible.map((x) => finiteOrNull(x.series.values[i]))]),
                { source, asOf },
              )
          : undefined
      }
      onExportPng={
        exportName && drawable ? () => downloadCanvasPng(canvasRef.current, fileSlug(exportName)) : undefined
      }
      source={source}
      asOf={asOf}
      note={note}
      height={height}
      fill={fill}
      testId={testId}
    >
      <div
        ref={hostRef}
        className="viz-host"
        role="img"
        aria-label={ariaLabel}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(-1)}
        onClick={onClick}
      >
        {emptyMsg != null ? (
          <VizEmpty>{emptyMsg}</VizEmpty>
        ) : (
          <canvas ref={canvasRef} className="viz-canvas" />
        )}
        {tooltip}
      </div>
    </VizFrame>
  );
}
