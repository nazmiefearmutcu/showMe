/**
 * showMe viz kit — one surface, four reads: 3D, heat grid, lines and table.
 *
 * A segmented switch moves between the views over the same SurfaceData grid.
 * The 3D view is Surface3D; Heat paints the grid coloured by z with axis labels
 * and a hover readout; Lines plots one line per y row or per x column (toggle
 * with a legend that hides series); Table lists every value with sticky headers,
 * formatted numbers and "—" for gaps. CSV exports the full grid in every view.
 */
import {
  useEffect,
  useMemo,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { drawBandAxis, drawValueAxis, plotRect, setFont, type Rect } from "./axes";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { isFiniteNumber } from "./format";
/* Explicit extension: on case-insensitive file systems "./Surface3D" would resolve to surface3d.ts. */
import { ColorBar, Surface3D } from "./Surface3D.tsx";
import {
  LINES_GUTTERS,
  axisTicks,
  colorBarLabels,
  crosshairRows,
  formatAxisValue,
  formatSurfaceValue,
  lineSeries,
  nearestPoint,
  nearestXIndex,
  prepareSurface,
  rampCss,
  surfaceCsv,
  viewProblem,
  zRampIndex,
  type LineMode,
  type LineSeries,
  type PointHit,
  type SurfaceData,
  type SurfaceModel,
} from "./surface-math";
import { bandScale, niceDomain, valueScale, type Domain } from "./ticks";
import { luminance, seriesColor, useVizTheme, withAlpha, type VizTheme } from "./theme";
import { localPoint, useCanvas, type CanvasSize } from "./useCanvas";
import { Segmented, VizEmpty, VizFrame, VizTooltip, type LegendItem, type TooltipRow } from "./VizFrame";
import "./Surface3D.css";

export type SurfaceViewId = "3d" | "heat" | "lines" | "table";

/** A grid cell picked in any view; it stays selected when the view changes. */
export interface SurfaceSelection {
  iy: number;
  ix: number;
}

export interface SurfaceViewProps {
  data: SurfaceData;
  /** Views offered in the switch, in order (default: all four). */
  views?: SurfaceViewId[];
  defaultView?: SurfaceViewId;
  /**
   * Views the data cannot carry, each with the reason a reader sees. They stay in
   * the switch, disabled and titled with the reason, instead of disappearing.
   */
  unsupported?: Partial<Record<SurfaceViewId, string>>;
  title?: ReactNode;
  subtitle?: ReactNode;
  height?: number;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  exportName?: string;
  emptyText?: string;
  testId?: string;
}

const ALL_VIEWS: SurfaceViewId[] = ["3d", "heat", "lines", "table"];
const VIEW_LABELS: Record<SurfaceViewId, string> = {
  "3d": "3D",
  heat: "Heat",
  lines: "Lines",
  table: "Table",
};
const LEGEND_LIMIT = 24;
const LINE_HIT_RADIUS = 14;
const MARKER_LIMIT = 60;

interface ViewProps {
  data: SurfaceData;
  title?: ReactNode;
  subtitle?: ReactNode;
  height: number;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  exportName?: string;
  emptyText?: string;
  testId?: string;
  controls: ReactNode;
  /** The cell picked in any view (kept across view switches). */
  selected: SurfaceSelection | null;
  /** Picks a cell; picking the selected cell again clears it. */
  onSelect: (cell: SurfaceSelection) => void;
}

function csvExporter(p: ViewProps): (() => void) | undefined {
  if (!p.exportName || viewProblem(p.data)) return undefined;
  const exportName = p.exportName;
  return () => {
    const csv = surfaceCsv(p.data);
    downloadCsv(fileSlug(exportName, "surface"), csv.header, csv.rows, {
      source: p.source,
      asOf: p.asOf,
      note: csv.note,
    });
  };
}

function pngExporter(p: ViewProps, canvas: { current: HTMLCanvasElement | null }): (() => void) | undefined {
  if (!p.exportName || viewProblem(p.data)) return undefined;
  const exportName = p.exportName;
  return () => downloadCanvasPng(canvas.current, fileSlug(exportName, "view"));
}

/** Labels for the x axis of the heat grid, one per column. */
function columnLabels(data: SurfaceData): string[] {
  if (data.xTickLabels && data.xTickLabels.length === data.x.length) return data.xTickLabels;
  return data.x.map((v) => formatAxisValue(v));
}

function rowLabel(data: SurfaceData, iy: number): string {
  return data.yTickLabels?.[iy] ?? formatAxisValue(data.y[iy]);
}

/* ----------------------------------------------------------------- heat */

interface HeatHover {
  iy: number;
  ix: number;
  px: number;
  py: number;
}

/** Plot rect of the heat grid: y labels left, colour bar right, x labels below. */
function heatRect(size: CanvasSize): Rect {
  return plotRect(size, { left: 64, right: 64, top: 8, bottom: 24 });
}

function drawHeat(
  ctx: CanvasRenderingContext2D,
  size: CanvasSize,
  data: SurfaceData,
  model: SurfaceModel,
  theme: VizTheme,
  hover: HeatHover | null,
  selected: SurfaceSelection | null,
): void {
  const rect = heatRect(size);
  const { rows, cols } = model;
  const xb = bandScale(cols, [rect.x, rect.x + rect.w], 0);
  const yb = bandScale(rows, [rect.y, rect.y + rect.h], 0);
  for (let iy = 0; iy < rows; iy++) {
    const top = yb.x(rows - 1 - iy);
    for (let ix = 0; ix < cols; ix++) {
      const v = iy * cols + ix;
      ctx.fillStyle =
        model.valid[v] === 1 ? rampCss(zRampIndex(model.zv[v], model.colorZ)) : withAlpha(theme.text, 0.05);
      ctx.fillRect(xb.x(ix), top, xb.step + 0.5, yb.step + 0.5);
    }
  }
  if (selected && selected.iy < rows && selected.ix < cols) {
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 2.5;
    ctx.strokeRect(
      xb.x(selected.ix) + 1.25,
      yb.x(rows - 1 - selected.iy) + 1.25,
      xb.step - 2.5,
      yb.step - 2.5,
    );
  }
  if (hover) {
    ctx.strokeStyle = theme.text;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(xb.x(hover.ix) + 0.5, yb.x(rows - 1 - hover.iy) + 0.5, xb.step - 1, yb.step - 1);
  }
  drawBandAxis(ctx, xb, columnLabels(data), rect, theme, { highlight: hover?.ix ?? null });
  setFont(ctx, theme, 10);
  ctx.fillStyle = theme.textMute;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const every = Math.max(1, Math.ceil(12 / Math.max(1, yb.step)));
  for (let b = 0; b < rows; b += every) {
    const iy = rows - 1 - b;
    ctx.fillText(rowLabel(data, iy), rect.x - 6, yb.center(b));
  }
}

function HeatView(props: ViewProps) {
  const theme = useVizTheme();
  const problem = useMemo(() => viewProblem(props.data), [props.data]);
  const model = useMemo(() => (problem ? null : prepareSurface(props.data)), [props.data, problem]);
  const [hover, setHover] = useState<HeatHover | null>(null);
  useEffect(() => {
    setHover(null);
  }, [props.data]);
  const hoverIy = hover?.iy ?? -1;
  const hoverIx = hover?.ix ?? -1;
  const selIy = props.selected?.iy ?? -1;
  const selIx = props.selected?.ix ?? -1;
  const { hostRef, canvasRef, size } = useCanvas(
    (ctx: CanvasRenderingContext2D, s: CanvasSize) => {
      if (!model) return;
      const current = hoverIy >= 0 && hoverIx >= 0 ? { iy: hoverIy, ix: hoverIx, px: 0, py: 0 } : null;
      const sel = selIy >= 0 && selIx >= 0 ? { iy: selIy, ix: selIx } : null;
      drawHeat(ctx, s, props.data, model, theme, current, sel);
    },
    [model, props.data, theme, hoverIy, hoverIx, selIy, selIx],
  );
  const showEmpty = problem != null || model == null;
  const message = props.emptyText ?? problem ?? "No finite values to draw.";

  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!model) return;
    const p = localPoint(e, e.currentTarget);
    const rect = heatRect(size);
    if (p.x < rect.x || p.x > rect.x + rect.w || p.y < rect.y || p.y > rect.y + rect.h) {
      setHover(null);
      return;
    }
    const xb = bandScale(model.cols, [rect.x, rect.x + rect.w], 0);
    const yb = bandScale(model.rows, [rect.y, rect.y + rect.h], 0);
    const ix = xb.indexAt(p.x);
    const b = yb.indexAt(p.y);
    if (ix < 0 || b < 0) {
      setHover(null);
      return;
    }
    setHover({ iy: model.rows - 1 - b, ix, px: p.x, py: p.y });
  };

  const rows: TooltipRow[] | null =
    hover && model
      ? [
          { label: props.data.xLabel, value: columnLabels(props.data)[hover.ix] ?? "—" },
          { label: props.data.yLabel, value: rowLabel(props.data, hover.iy) },
          {
            label: props.data.zLabel,
            value: formatSurfaceValue(props.data.z[hover.iy]?.[hover.ix] ?? null, props.data.zFormat),
          },
        ]
      : null;

  return (
    <VizFrame
      title={props.title}
      subtitle={props.subtitle}
      controls={props.controls}
      onExportCsv={csvExporter(props)}
      onExportPng={model ? pngExporter(props, canvasRef) : undefined}
      source={props.source}
      asOf={props.asOf}
      note={props.note}
      height={props.height}
      testId={props.testId}
    >
      <div
        ref={hostRef}
        className="viz-host surface-host"
        role="img"
        aria-label={
          model
            ? `Heat grid of ${props.data.zLabel} by ${props.data.yLabel} and ${props.data.xLabel}, ` +
              `${model.cols} by ${model.rows}`
            : `Heat grid: ${message}`
        }
        tabIndex={showEmpty ? -1 : 0}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
        onClick={() => {
          if (hover && model) props.onSelect({ iy: hover.iy, ix: hover.ix });
        }}
      >
        <canvas ref={canvasRef} className="viz-canvas" style={showEmpty ? { display: "none" } : undefined} />
        {showEmpty && <VizEmpty>{message}</VizEmpty>}
        {!showEmpty && model && (
          <ColorBar {...colorBarLabels(model, props.data.zFormat)} />
        )}
        {!showEmpty && hover && rows && (
          <VizTooltip x={hover.px} y={hover.py} hostWidth={size.width} hostHeight={size.height} rows={rows} />
        )}
      </div>
    </VizFrame>
  );
}

/* ---------------------------------------------------------------- lines */

/** Domains for the line view: x follows the series axis, y the z range rounded to nice ticks. */
function lineDomains(model: SurfaceModel, mode: LineMode): { x: Domain; y: Domain } {
  return { x: mode === "row" ? model.bounds.x : model.bounds.y, y: niceDomain(model.bounds.z) };
}

function pointText(data: SurfaceData, mode: LineMode, index: number): string {
  if (mode === "row") return data.xTickLabels?.[index] ?? formatAxisValue(data.x[index]);
  return data.yTickLabels?.[index] ?? formatAxisValue(data.y[index]);
}

/**
 * The line view's crosshair: the nearest shared x index, plus the nearest plotted
 * point (for the ring and for a click). The crosshair lists every visible series.
 */
interface LinesHover {
  xIndex: number;
  px: number;
  py: number;
  nearest: PointHit | null;
}

/** Rows listed in the crosshair tooltip before the rest are summarised. */
const CROSSHAIR_ROWS = 14;

/** Rotated title for the line view's value axis: the z label with its unit suffix. */
function valueTitle(data: SurfaceData): string {
  const suffix = data.zFormat?.suffix?.trim();
  return suffix ? `${data.zLabel} (${suffix})` : data.zLabel;
}

function drawLines(
  ctx: CanvasRenderingContext2D,
  size: CanvasSize,
  data: SurfaceData,
  model: SurfaceModel,
  series: readonly LineSeries[],
  hidden: ReadonlySet<string>,
  mode: LineMode,
  theme: VizTheme,
  hover: LinesHover | null,
  selected: SurfaceSelection | null,
): void {
  const rect = plotRect(size, LINES_GUTTERS);
  const doms = lineDomains(model, mode);
  const xScale = valueScale(doms.x, [rect.x, rect.x + rect.w]);
  const yScale = valueScale(doms.y, [rect.y + rect.h, rect.y]);
  const fmt = data.zFormat;
  drawValueAxis(ctx, yScale, rect, theme, {
    side: "right",
    multiplier: fmt?.multiplier,
    suffix: fmt?.suffix,
  });

  /* Rotated value title down the left gutter, read bottom to top. */
  setFont(ctx, theme, 10);
  ctx.save();
  ctx.fillStyle = theme.textMute;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.translate(10, rect.y + rect.h / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(valueTitle(data), 0, 0);
  ctx.restore();

  setFont(ctx, theme, 10);
  ctx.fillStyle = theme.textMute;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  let lastRight = Number.NEGATIVE_INFINITY;
  for (const t of axisTicks(data, model.bounds, mode === "row" ? "x" : "y")) {
    const x = xScale.toPx(t.value);
    if (x < rect.x - 1 || x > rect.x + rect.w + 1) continue;
    const w = ctx.measureText(t.label).width;
    if (x - w / 2 < lastRight + 8) continue;
    lastRight = x + w / 2;
    ctx.fillText(t.label, x, rect.y + rect.h + 6);
  }
  ctx.fillStyle = theme.text;
  ctx.fillText(mode === "row" ? data.xLabel : data.yLabel, rect.x + rect.w / 2, rect.y + rect.h + 22);

  series.forEach((s, si) => {
    if (hidden.has(s.id)) return;
    const color = seriesColor(theme, si);
    const finite = s.ys.filter((v) => v != null).length;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let pen = false;
    s.ys.forEach((yv, pi) => {
      const xv = s.xs[pi];
      if (yv == null || !Number.isFinite(yv) || !Number.isFinite(xv)) {
        pen = false;
        return;
      }
      const px = xScale.toPx(xv);
      const py = yScale.toPx(yv);
      if (pen) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
      pen = true;
    });
    ctx.stroke();
    if (finite <= MARKER_LIMIT) {
      ctx.fillStyle = color;
      s.ys.forEach((yv, pi) => {
        const xv = s.xs[pi];
        if (yv == null || !Number.isFinite(yv) || !Number.isFinite(xv)) return;
        ctx.beginPath();
        ctx.arc(xScale.toPx(xv), yScale.toPx(yv), 2, 0, Math.PI * 2);
        ctx.fill();
      });
    }
    ctx.restore();
  });

  /* Selected cell: a ring on its point, so the pick survives the switch to this view. */
  if (selected) {
    const { s: si, i: pi } = selectedPoint(selected, mode);
    const s: LineSeries | undefined = series[si];
    const xv = s?.xs[pi];
    const yv = s?.ys[pi];
    if (s && !hidden.has(s.id) && isFiniteNumber(xv) && isFiniteNumber(yv)) {
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(xScale.toPx(xv), yScale.toPx(yv), 6, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  /* Crosshair: one vertical rule at the hovered x, a dot on every visible series there. */
  if (hover) {
    const xs = series[0]?.xs ?? [];
    const xv = xs[hover.xIndex];
    if (isFiniteNumber(xv)) {
      const cx = xScale.toPx(xv);
      ctx.save();
      ctx.strokeStyle = theme.textMute;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx + 0.5, rect.y);
      ctx.lineTo(cx + 0.5, rect.y + rect.h);
      ctx.stroke();
      ctx.restore();
      series.forEach((s, si) => {
        if (hidden.has(s.id)) return;
        const yv = s.ys[hover.xIndex];
        if (!isFiniteNumber(yv)) return;
        ctx.beginPath();
        ctx.fillStyle = theme.bg;
        ctx.arc(cx, yScale.toPx(yv), 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = seriesColor(theme, si);
        ctx.lineWidth = 1.5;
        ctx.stroke();
      });
    }
  }
}

/** Series index and point index of a grid cell in the line view (rows are series in row mode). */
function selectedPoint(sel: SurfaceSelection, mode: LineMode): { s: number; i: number } {
  return mode === "row" ? { s: sel.iy, i: sel.ix } : { s: sel.ix, i: sel.iy };
}

function LinesView(props: ViewProps) {
  const theme = useVizTheme();
  const problem = useMemo(() => viewProblem(props.data), [props.data]);
  const model = useMemo(() => (problem ? null : prepareSurface(props.data)), [props.data, problem]);
  /* One line per row needs at least two columns; a single-column grid
     (e.g. ATM-only vol by tenor) reads as one line down the rows. */
  const [mode, setMode] = useState<LineMode>(() => (props.data.x.length < 2 ? "column" : "row"));
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const series = useMemo(() => (problem ? [] : lineSeries(props.data, mode)), [props.data, mode, problem]);
  const [hover, setHover] = useState<LinesHover | null>(null);
  useEffect(() => {
    setHover(null);
  }, [props.data]);
  const hoverKey = hover ? `${hover.xIndex}:${hover.nearest?.series ?? -1}:${hover.nearest?.index ?? -1}` : "";
  const selIy = props.selected?.iy ?? -1;
  const selIx = props.selected?.ix ?? -1;
  const axisName = mode === "row" ? props.data.xLabel : props.data.yLabel;
  const unitName = mode === "row" ? "rows" : "columns";

  const { hostRef, canvasRef, size } = useCanvas(
    (ctx: CanvasRenderingContext2D, s: CanvasSize) => {
      if (!model) return;
      const sel = selIy >= 0 && selIx >= 0 ? { iy: selIy, ix: selIx } : null;
      drawLines(ctx, s, props.data, model, series, hidden, mode, theme, hover, sel);
    },
    [model, series, hidden, mode, theme, hoverKey, selIy, selIx],
  );

  const showEmpty = problem != null || model == null;
  const message = props.emptyText ?? problem ?? "No finite values to draw.";

  const legend: LegendItem[] | undefined =
    series.length > 0 && series.length <= LEGEND_LIMIT
      ? series.map((s, i) => ({
          id: s.id,
          label: s.label,
          color: seriesColor(theme, i),
          hidden: hidden.has(s.id),
        }))
      : undefined;

  const toggleSeries = (id: string) => {
    setHover(null);
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!model) return;
    const p = localPoint(e, e.currentTarget);
    const rect = plotRect(size, LINES_GUTTERS);
    const doms = lineDomains(model, mode);
    const xScale = valueScale(doms.x, [rect.x, rect.x + rect.w]);
    const yScale = valueScale(doms.y, [rect.y + rect.h, rect.y]);
    if (p.x < rect.x - LINE_HIT_RADIUS || p.x > rect.x + rect.w + LINE_HIT_RADIUS) {
      setHover(null);
      return;
    }
    const xIndex = nearestXIndex(series[0]?.xs ?? [], xScale, p.x);
    if (xIndex < 0) {
      setHover(null);
      return;
    }
    const nearest = nearestPoint(series, hidden, xScale, yScale, p.x, p.y, LINE_HIT_RADIUS);
    setHover({ xIndex, px: p.x, py: p.y, nearest });
  };

  /* One row per visible series at the hovered x; a hover can outlive the data it read, so bounds are checked. */
  const crossRows = hover && model ? crosshairRows(series, hidden, hover.xIndex) : [];
  const crossTitle =
    hover && series[0] && hover.xIndex < series[0].xs.length
      ? `${mode === "row" ? props.data.xLabel : props.data.yLabel}: ${pointText(props.data, mode, hover.xIndex)}`
      : undefined;
  const hoverRows: TooltipRow[] | null =
    hover && crossRows.length > 0
      ? crossRows.slice(0, CROSSHAIR_ROWS).map((r) => ({
          label: r.label,
          value: formatSurfaceValue(r.value, props.data.zFormat),
          color: seriesColor(theme, r.series),
        }))
      : null;
  if (hoverRows && crossRows.length > CROSSHAIR_ROWS) {
    hoverRows.push({ label: "More", value: `${crossRows.length - CROSSHAIR_ROWS} more series` });
  }

  const modeControl = (
    <Segmented<LineMode>
      options={[
        { id: "row", label: "By row", title: `One line per ${props.data.yLabel}` },
        { id: "column", label: "By column", title: `One line per ${props.data.xLabel}` },
      ]}
      value={mode}
      onChange={(m) => {
        setMode(m);
        setHover(null);
        setHidden(new Set());
      }}
      ariaLabel="Line direction"
    />
  );

  return (
    <VizFrame
      title={props.title}
      subtitle={props.subtitle}
      controls={
        <>
          {props.controls}
          {modeControl}
        </>
      }
      legend={legend}
      onToggleLegend={legend ? toggleSeries : undefined}
      onExportCsv={csvExporter(props)}
      onExportPng={model ? pngExporter(props, canvasRef) : undefined}
      source={props.source}
      asOf={props.asOf}
      note={props.note}
      height={props.height}
      testId={props.testId}
    >
      <div
        ref={hostRef}
        className="viz-host surface-host"
        role="img"
        aria-label={
          model
            ? `Lines of ${props.data.zLabel} by ${axisName}, ${series.length} ${unitName}`
            : `Lines: ${message}`
        }
        tabIndex={showEmpty ? -1 : 0}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
        onClick={() => {
          const hit = hover?.nearest;
          if (!hit) return;
          props.onSelect(
            mode === "row" ? { iy: hit.series, ix: hit.index } : { iy: hit.index, ix: hit.series },
          );
        }}
      >
        <canvas ref={canvasRef} className="viz-canvas" style={showEmpty ? { display: "none" } : undefined} />
        {showEmpty && <VizEmpty>{message}</VizEmpty>}
        {!showEmpty && hover && hoverRows && (
          <VizTooltip
            x={hover.px}
            y={hover.py}
            hostWidth={size.width}
            hostHeight={size.height}
            title={crossTitle}
            rows={hoverRows}
          />
        )}
      </div>
    </VizFrame>
  );
}

/* ---------------------------------------------------------------- table */

function cellText(v: number | null | undefined, data: SurfaceData): string {
  return formatSurfaceValue(v, data.zFormat);
}

/** Text colour with the better contrast on a cell fill, from the theme's background and text. */
function inkOn(fill: string, theme: VizTheme): string {
  const l = luminance(fill);
  const ratio = (other: number) => (Math.max(l, other) + 0.05) / (Math.min(l, other) + 0.05);
  return ratio(luminance(theme.bg)) >= ratio(luminance(theme.text)) ? theme.bg : theme.text;
}

function TableView(props: ViewProps) {
  const theme = useVizTheme();
  const problem = useMemo(() => viewProblem(props.data), [props.data]);
  const model = useMemo(() => (problem ? null : prepareSurface(props.data)), [props.data, problem]);
  const message = props.emptyText ?? problem ?? "No finite values to draw.";
  const data = props.data;
  const xHead = columnLabels(data);
  const ariaLabel =
    `Grid of ${data.zLabel}: ${data.y.length} ${data.yLabel} rows by ` +
    `${data.x.length} ${data.xLabel} columns`;

  return (
    <VizFrame
      title={props.title}
      subtitle={props.subtitle}
      controls={props.controls}
      onExportCsv={csvExporter(props)}
      source={props.source}
      asOf={props.asOf}
      note={props.note}
      height={props.height}
      testId={props.testId}
    >
      <div
        className="viz-host"
        role="region"
        aria-label={model ? ariaLabel : `Table: ${message}`}
        tabIndex={0}
      >
        {!model && <VizEmpty>{message}</VizEmpty>}
        {model && (
          <div className="surface-table-wrap">
            <table className="surface-table">
              <caption className="surface-table__caption">{ariaLabel}</caption>
              <thead>
                <tr>
                  <th scope="col">{`${data.yLabel} \\ ${data.xLabel}`}</th>
                  {xHead.map((h, ix) => (
                    <th scope="col" key={`x-${ix}`}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.y.map((_, iy) => (
                  <tr key={`y-${iy}`}>
                    <th scope="row">{rowLabel(data, iy)}</th>
                    {data.x.map((_, ix) => {
                      const v =
                        model.valid[iy * model.cols + ix] === 1 ? model.zv[iy * model.cols + ix] : null;
                      const picked = props.selected?.iy === iy && props.selected?.ix === ix;
                      const onPick = () => props.onSelect({ iy, ix });
                      if (v == null) {
                        return (
                          <td
                            key={`c-${ix}`}
                            className={`is-gap${picked ? " is-selected" : ""}`}
                            aria-label="no value"
                            aria-current={picked ? "true" : undefined}
                            onClick={onPick}
                          >
                            —
                          </td>
                        );
                      }
                      const fill = rampCss(zRampIndex(v, model.colorZ));
                      return (
                        <td
                          key={`c-${ix}`}
                          className={picked ? "is-selected" : undefined}
                          style={{ background: fill, color: inkOn(fill, theme) }}
                          aria-current={picked ? "true" : undefined}
                          onClick={onPick}
                        >
                          {cellText(v, data)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </VizFrame>
  );
}

/* ------------------------------------------------------------- switch */

/** Why a view cannot be drawn for this grid: the caller's reason first, then the grid's own shape. */
function reasonsFor(
  data: SurfaceData,
  views: readonly SurfaceViewId[],
  unsupported: Partial<Record<SurfaceViewId, string>> | undefined,
): Partial<Record<SurfaceViewId, string>> {
  const out: Partial<Record<SurfaceViewId, string>> = {};
  /* A grid with a single row or column is a curve, not a surface: 3D and heat would only paint stripes. */
  const degenerate = data.x.length < 2 || data.y.length < 2;
  for (const v of views) {
    const given = unsupported?.[v];
    if (given) out[v] = given;
    else if (degenerate && (v === "3d" || v === "heat")) {
      out[v] = "Needs at least 2 rows and 2 columns; this grid is a single curve.";
    }
  }
  return out;
}

/** Selection readout for the note: which cell is picked and what it reads. */
function selectionText(data: SurfaceData, sel: SurfaceSelection): string | null {
  const row = data.y[sel.iy];
  const col = data.x[sel.ix];
  if (row === undefined || col === undefined) return null;
  const value = formatSurfaceValue(data.z[sel.iy]?.[sel.ix] ?? null, data.zFormat);
  const rowText = data.yTickLabels?.[sel.iy] ?? formatAxisValue(row);
  const colText = data.xTickLabels?.[sel.ix] ?? formatAxisValue(col);
  return `Selected: ${data.yLabel} ${rowText}, ${data.xLabel} ${colText} = ${value}. Select the cell again to clear.`;
}

export function SurfaceView({
  data,
  views = ALL_VIEWS,
  defaultView,
  unsupported,
  title,
  subtitle,
  height = 320,
  source,
  asOf,
  note,
  exportName,
  emptyText,
  testId,
}: SurfaceViewProps) {
  const offered = useMemo<SurfaceViewId[]>(() => {
    const unique = views.filter((v, i) => ALL_VIEWS.includes(v) && views.indexOf(v) === i);
    return unique.length > 0 ? unique : ALL_VIEWS;
  }, [views]);
  const reasons = useMemo(() => reasonsFor(data, offered, unsupported), [data, offered, unsupported]);
  /* Every offered view stays in the switch; the ones the grid cannot carry are disabled and titled with why. */
  const enabled = offered.filter((v) => !reasons[v]);
  const [picked, setPicked] = useState<SurfaceViewId | null>(null);
  const [selected, setSelected] = useState<SurfaceSelection | null>(null);
  useEffect(() => {
    setSelected(null);
  }, [data]);
  const fallback = defaultView && enabled.includes(defaultView) ? defaultView : enabled[0];
  const active: SurfaceViewId | undefined = picked && enabled.includes(picked) ? picked : fallback;

  const onSelect = (cell: SurfaceSelection) => {
    setSelected((prev) => (prev && prev.iy === cell.iy && prev.ix === cell.ix ? null : cell));
  };
  const selectionNote = selected ? selectionText(data, selected) : null;
  const shownNote =
    selectionNote == null ? note : (
      <>
        {note}
        {note != null ? " " : null}
        <span className="viz-selection">{selectionNote}</span>
      </>
    );

  const switcher = (
    <Segmented<SurfaceViewId>
      options={offered.map((id) => ({
        id,
        label: VIEW_LABELS[id],
        disabled: reasons[id] != null,
        title: reasons[id] ?? undefined,
      }))}
      value={active ?? offered[0]}
      onChange={setPicked}
      ariaLabel="Surface view"
    />
  );

  if (active === undefined) {
    const why = offered.map((v) => `${VIEW_LABELS[v]}: ${reasons[v] ?? "unavailable"}`).join(" ");
    return (
      <VizFrame
        title={title}
        subtitle={subtitle}
        controls={switcher}
        source={source}
        asOf={asOf}
        note={note}
        height={height}
        testId={testId}
      >
        <div className="viz-host">
          <VizEmpty>{emptyText ?? `No view can draw this grid. ${why}`}</VizEmpty>
        </div>
      </VizFrame>
    );
  }

  const shared = {
    data,
    title,
    subtitle,
    height,
    source,
    asOf,
    note: shownNote,
    exportName,
    emptyText,
    testId,
    controls: switcher,
    selected,
    onSelect,
  };
  if (active === "3d") {
    return (
      <Surface3D
        data={data}
        title={title}
        subtitle={subtitle}
        controls={switcher}
        height={height}
        source={source}
        asOf={asOf}
        note={shownNote}
        exportName={exportName}
        emptyText={emptyText}
        testId={testId}
        selected={selected}
        onSelect={onSelect}
      />
    );
  }
  if (active === "heat") return <HeatView {...shared} />;
  if (active === "lines") return <LinesView {...shared} />;
  return <TableView {...shared} />;
}
