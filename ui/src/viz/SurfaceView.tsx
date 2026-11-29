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
/* Explicit extension: on case-insensitive file systems "./Surface3D" would resolve to surface3d.ts. */
import { ColorBar, Surface3D } from "./Surface3D.tsx";
import {
  axisTicks,
  colorBarLabels,
  formatAxisValue,
  formatSurfaceValue,
  lineSeries,
  nearestPoint,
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

export interface SurfaceViewProps {
  data: SurfaceData;
  /** Views offered in the switch, in order (default: all four). */
  views?: SurfaceViewId[];
  defaultView?: SurfaceViewId;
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
  const { hostRef, canvasRef, size } = useCanvas(
    (ctx: CanvasRenderingContext2D, s: CanvasSize) => {
      if (!model) return;
      const current = hoverIy >= 0 && hoverIx >= 0 ? { iy: hoverIy, ix: hoverIx, px: 0, py: 0 } : null;
      drawHeat(ctx, s, props.data, model, theme, current);
    },
    [model, props.data, theme, hoverIy, hoverIx],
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

interface LinesHover {
  hit: PointHit;
  px: number;
  py: number;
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
): void {
  const rect = plotRect(size, { left: 8, right: 64, top: 8, bottom: 40 });
  const doms = lineDomains(model, mode);
  const xScale = valueScale(doms.x, [rect.x, rect.x + rect.w]);
  const yScale = valueScale(doms.y, [rect.y + rect.h, rect.y]);
  const fmt = data.zFormat;
  drawValueAxis(ctx, yScale, rect, theme, {
    side: "right",
    multiplier: fmt?.multiplier,
    suffix: fmt?.suffix,
  });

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

  if (hover) {
    /* The hit can outlive the series it named (data or mode changed): skip, never throw. */
    const s: LineSeries | undefined = series[hover.hit.series];
    const xv = s?.xs[hover.hit.index];
    const yv = s?.ys[hover.hit.index];
    if (xv != null && yv != null && Number.isFinite(xv) && Number.isFinite(yv)) {
      ctx.strokeStyle = theme.text;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(xScale.toPx(xv), yScale.toPx(yv), 4.5, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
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
  const hoverKey = hover ? `${hover.hit.series}:${hover.hit.index}` : "";
  const axisName = mode === "row" ? props.data.xLabel : props.data.yLabel;
  const unitName = mode === "row" ? "rows" : "columns";

  const { hostRef, canvasRef, size } = useCanvas(
    (ctx: CanvasRenderingContext2D, s: CanvasSize) => {
      if (!model) return;
      drawLines(ctx, s, props.data, model, series, hidden, mode, theme, hover);
    },
    [model, series, hidden, mode, theme, hoverKey],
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
    const rect = plotRect(size, { left: 8, right: 64, top: 8, bottom: 40 });
    const doms = lineDomains(model, mode);
    const xScale = valueScale(doms.x, [rect.x, rect.x + rect.w]);
    const yScale = valueScale(doms.y, [rect.y + rect.h, rect.y]);
    const hit = nearestPoint(series, hidden, xScale, yScale, p.x, p.y, LINE_HIT_RADIUS);
    setHover(hit ? { hit, px: p.x, py: p.y } : null);
  };

  /* A hover can name a series that a data or mode change has removed: show nothing then. */
  const hovered: LineSeries | undefined = hover && model ? series[hover.hit.series] : undefined;
  const hoverRows: TooltipRow[] | null =
    hover && hovered
      ? [
          {
            label: mode === "row" ? props.data.xLabel : props.data.yLabel,
            value: pointText(props.data, mode, hover.hit.index),
          },
          {
            label: props.data.zLabel,
            value: formatSurfaceValue(hovered.ys[hover.hit.index] ?? null, props.data.zFormat),
            color: seriesColor(theme, hover.hit.series),
          },
        ]
      : null;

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
      >
        <canvas ref={canvasRef} className="viz-canvas" style={showEmpty ? { display: "none" } : undefined} />
        {showEmpty && <VizEmpty>{message}</VizEmpty>}
        {!showEmpty && hover && hoverRows && (
          <VizTooltip
            x={hover.px}
            y={hover.py}
            hostWidth={size.width}
            hostHeight={size.height}
            title={hovered?.label}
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
                      if (v == null) {
                        return (
                          <td key={`c-${ix}`} className="is-gap" aria-label="no value">
                            —
                          </td>
                        );
                      }
                      const fill = rampCss(zRampIndex(v, model.colorZ));
                      return (
                        <td key={`c-${ix}`} style={{ background: fill, color: inkOn(fill, theme) }}>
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

export function SurfaceView({
  data,
  views = ALL_VIEWS,
  defaultView,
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
  /* A grid with a single row or column is a curve, not a surface: 3D and
     heat would only paint stripes, so they are not offered. */
  const degenerate = data.x.length < 2 || data.y.length < 2;
  const available = useMemo<SurfaceViewId[]>(() => {
    const unique = views.filter((v, i) => ALL_VIEWS.includes(v) && views.indexOf(v) === i);
    const base = unique.length > 0 ? unique : ALL_VIEWS;
    const curveViews = base.filter((v) => v === "lines" || v === "table");
    return degenerate && curveViews.length > 0 ? curveViews : base;
  }, [views, degenerate]);
  const [picked, setPicked] = useState<SurfaceViewId | null>(null);
  const fallback = defaultView && available.includes(defaultView) ? defaultView : available[0];
  const active: SurfaceViewId = picked && available.includes(picked) ? picked : fallback;

  const switcher = (
    <Segmented<SurfaceViewId>
      options={available.map((id) => ({ id, label: VIEW_LABELS[id] }))}
      value={active}
      onChange={setPicked}
      ariaLabel="Surface view"
    />
  );

  const shared = {
    data,
    title,
    subtitle,
    height,
    source,
    asOf,
    note,
    exportName,
    emptyText,
    testId,
    controls: switcher,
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
        note={note}
        exportName={exportName}
        emptyText={emptyText}
        testId={testId}
      />
    );
  }
  if (active === "heat") return <HeatView {...shared} />;
  if (active === "lines") return <LinesView {...shared} />;
  return <TableView {...shared} />;
}
