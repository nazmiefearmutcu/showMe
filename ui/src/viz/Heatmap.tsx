/**
 * showMe viz kit — matrix heatmap (monthly-return calendars, correlation
 * matrices, any rows × columns grid of values).
 *
 * Canvas cells with a diverging or sequential colour scale, column and row
 * labels that thin themselves, emphasised columns (a "Year" total) set off by
 * a separator, a highlighted cell, hover tooltips, keyboard navigation
 * (arrows move, Enter selects) and a footer colour scale. A hidden table
 * mirrors every value for screen readers, since the canvas itself is an image.
 */
import {
  useMemo,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { setFont } from "./axes";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import {
  COLUMN_SEPARATOR_PX,
  estimateTextWidth,
  formatHeatValue,
  heatCellAt,
  heatColor,
  heatDomain,
  heatGeometry,
  labelStride,
  normalizeGrid,
  showCellLabels,
  type CellLabelMode,
  type HeatDomain,
  type HeatGeometry,
  type HeatScale,
  type ValueFormat,
} from "./heatmap-math";
import { luminance, useVizTheme, withAlpha, type VizTheme } from "./theme";
import { localPoint, useCanvas, type CanvasSize } from "./useCanvas";
import { VizEmpty, VizFrame, VizTooltip } from "./VizFrame";
import "./heatmap.css";

export interface HeatmapProps {
  rows: string[];
  cols: string[];
  /** values[row][col]; null (or non-finite) is a gap, drawn empty and never as zero. */
  values: (number | null)[][];
  /** "diverging" (default) centres on zero; "sequential" runs min → max. */
  scale?: HeatScale;
  domain?: HeatDomain;
  valueFormat?: ValueFormat;
  /** Print values in cells: "auto" only where they fit (default). */
  cellLabels?: CellLabelMode;
  /** Columns drawn after a separator, e.g. a "Year" total column. */
  emphasizeCols?: string[];
  highlightCell?: [number, number];
  onSelectCell?: (r: number, c: number) => void;
  /** Footer gradient bar with the domain's min and max. */
  colorLegend?: boolean;
  title?: ReactNode;
  subtitle?: ReactNode;
  controls?: ReactNode;
  height?: number;
  fill?: boolean;
  source?: string;
  asOf?: string;
  note?: ReactNode;
  /** Enables CSV and PNG export; the value is the file-name stem. */
  exportName?: string;
  /** Replaces the automatic reason shown when nothing can be drawn. */
  emptyText?: string;
  testId?: string;
}

interface Cell {
  r: number;
  c: number;
}

interface HoverState extends Cell {
  x: number;
  y: number;
}

interface HeatModel {
  rows: string[];
  cols: string[];
  grid: (number | null)[][];
  domain: HeatDomain | null;
  scale: HeatScale;
  theme: VizTheme;
  valueFormat: ValueFormat | undefined;
  cellLabels: CellLabelMode;
  gapBefore: boolean[];
  rowLabelWidth: number;
  highlight: Cell | null;
  hover: Cell | null;
  focus: Cell | null;
}

const HEADER_PX = 18;

function geometryFor(size: CanvasSize, m: HeatModel): HeatGeometry {
  return heatGeometry(size, m.rows.length, m.cols.length, {
    rowLabelWidth: m.rowLabelWidth,
    colLabelHeight: HEADER_PX,
    gapBefore: m.gapBefore,
  });
}

function clampIndex(i: number, n: number): number {
  return Math.max(0, Math.min(n - 1, i));
}

function inGrid(cell: Cell, rows: number, cols: number): boolean {
  return cell.r >= 0 && cell.r < rows && cell.c >= 0 && cell.c < cols;
}

/** Label ink for a cell: dark on strong or light fills, light otherwise. */
function inkFor(v: number, m: HeatModel, fill: string): string {
  const d = m.domain;
  if (!d) return m.theme.text;
  if (m.scale === "diverging") {
    const reach = Math.max(Math.abs(d.min), Math.abs(d.max)) || 1;
    return Math.abs(v) / reach >= 0.6 ? m.theme.bg : m.theme.text;
  }
  return luminance(fill) > 0.35 ? m.theme.bg : m.theme.text;
}

function strokeCell(
  ctx: CanvasRenderingContext2D,
  geo: HeatGeometry,
  cell: Cell,
  color: string,
  width: number,
  dash: number[],
): void {
  const x = geo.colX[cell.c] ?? geo.left;
  const y = geo.top + cell.r * geo.cellH;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(dash);
  ctx.strokeRect(x + width / 2, y + width / 2, geo.cellW - 1 - width, geo.cellH - 1 - width);
  ctx.restore();
}

function paintHeatmap(ctx: CanvasRenderingContext2D, size: CanvasSize, m: HeatModel): void {
  const { theme } = m;
  const domain = m.domain;
  const geo = geometryFor(size, m);
  if (!domain || geo.rows === 0 || geo.cols === 0 || geo.cellW <= 0 || geo.cellH <= 0) return;

  setFont(ctx, theme, 10);
  const colWidth = m.cols.reduce((mx, label) => Math.max(mx, ctx.measureText(label).width), 0);
  const colStride = labelStride(geo.cellW, colWidth + 8);
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  ctx.fillStyle = theme.textMute;
  m.cols.forEach((label, c) => {
    if (c % colStride !== 0) return;
    ctx.fillText(label, (geo.colX[c] ?? geo.left) + geo.cellW / 2, geo.top - 5);
  });

  const rowStride = labelStride(geo.cellH, 12);
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  m.rows.forEach((label, r) => {
    if (r % rowStride !== 0) return;
    ctx.fillText(label, geo.left - 6, geo.top + r * geo.cellH + geo.cellH / 2);
  });

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let r = 0; r < geo.rows; r++) {
    for (let c = 0; c < geo.cols; c++) {
      const x = geo.colX[c] ?? geo.left;
      const y = geo.top + r * geo.cellH;
      const w = geo.cellW - 1;
      const h = geo.cellH - 1;
      const v = m.grid[r]?.[c];
      if (v == null) {
        ctx.fillStyle = withAlpha(theme.text, 0.03);
        ctx.fillRect(x, y, w, h);
        continue;
      }
      const fill = heatColor(v, m.scale, domain, theme);
      ctx.fillStyle = fill;
      ctx.fillRect(x, y, w, h);
      const text = formatHeatValue(v, m.valueFormat);
      if (showCellLabels(m.cellLabels, geo.cellW, geo.cellH, estimateTextWidth(text))) {
        ctx.fillStyle = inkFor(v, m, fill);
        ctx.fillText(text, x + w / 2, y + h / 2);
      }
    }
  }

  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  for (let c = 1; c < geo.cols; c++) {
    if (!m.gapBefore[c]) continue;
    const x = Math.round((geo.colX[c] ?? geo.left) - COLUMN_SEPARATOR_PX / 2) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, geo.top);
    ctx.lineTo(x, geo.bottom);
    ctx.stroke();
  }
  if (m.highlight) strokeCell(ctx, geo, m.highlight, theme.accent, 2, []);
  if (m.focus) strokeCell(ctx, geo, m.focus, theme.text, 1, [3, 2]);
  if (m.hover) strokeCell(ctx, geo, m.hover, withAlpha(theme.text, 0.85), 1, []);
}

function legendGradient(domain: HeatDomain, scale: HeatScale, theme: VizTheme): string {
  const stops = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const v = domain.min + f * (domain.max - domain.min);
    return `${heatColor(v, scale, domain, theme)} ${Math.round(f * 100)}%`;
  });
  return `linear-gradient(to right, ${stops.join(", ")})`;
}

export function Heatmap(props: HeatmapProps) {
  const {
    rows,
    cols,
    values,
    scale = "diverging",
    domain,
    valueFormat,
    cellLabels = "auto",
    emphasizeCols = [],
    highlightCell,
    onSelectCell,
    colorLegend = false,
    title,
    subtitle,
    controls,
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
  const nRows = rows.length;
  const nCols = cols.length;
  const grid = useMemo(() => normalizeGrid(rows, cols, values), [rows, cols, values]);
  const domainMin = domain?.min;
  const domainMax = domain?.max;
  const resolved = useMemo(
    () =>
      heatDomain(
        grid.flat(),
        scale,
        domainMin !== undefined && domainMax !== undefined ? { min: domainMin, max: domainMax } : undefined,
      ),
    [grid, scale, domainMin, domainMax],
  );
  const valueCount = useMemo(() => grid.flat().filter((v) => v != null).length, [grid]);
  const gapBefore = cols.map((label, i) => i > 0 && emphasizeCols.includes(label));
  const rowLabelWidth = rows.reduce((mx, label) => Math.max(mx, estimateTextWidth(label)), 0);
  const hl: Cell | null =
    highlightCell && inGrid({ r: highlightCell[0], c: highlightCell[1] }, nRows, nCols)
      ? { r: highlightCell[0], c: highlightCell[1] }
      : null;

  const [hover, setHover] = useState<HoverState | null>(null);
  const [focus, setFocus] = useState<Cell | null>(null);

  const model: HeatModel = {
    rows,
    cols,
    grid,
    domain: resolved,
    scale,
    theme,
    valueFormat,
    cellLabels,
    gapBefore,
    rowLabelWidth,
    highlight: hl,
    // Hover and focus can outlive a shrink of the data: only paint cells that still exist.
    hover: hover && inGrid(hover, nRows, nCols) ? { r: hover.r, c: hover.c } : null,
    focus: focus && inGrid(focus, nRows, nCols) ? focus : null,
  };
  const { hostRef, canvasRef, size } = useCanvas((ctx, sz) => paintHeatmap(ctx, sz, model), [model]);
  const geo = geometryFor(size, model);

  const locate = (e: { clientX: number; clientY: number; currentTarget: Element }) => {
    const p = localPoint(e, e.currentTarget);
    return { cell: heatCellAt(geo, p.x, p.y), x: p.x, y: p.y };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const { cell, x, y } = locate(e);
    setHover(cell ? { r: cell.r, c: cell.c, x, y } : null);
  };
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const { cell } = locate(e);
    if (!cell) return;
    setFocus(cell);
    onSelectCell?.(cell.r, cell.c);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (nRows === 0 || nCols === 0) return;
    const start = focus ?? hl ?? { r: 0, c: 0 };
    const cur: Cell = { r: clampIndex(start.r, nRows), c: clampIndex(start.c, nCols) };
    let next = cur;
    switch (e.key) {
      case "ArrowUp":
        next = { r: clampIndex(cur.r - 1, nRows), c: cur.c };
        break;
      case "ArrowDown":
        next = { r: clampIndex(cur.r + 1, nRows), c: cur.c };
        break;
      case "ArrowLeft":
        next = { r: cur.r, c: clampIndex(cur.c - 1, nCols) };
        break;
      case "ArrowRight":
        next = { r: cur.r, c: clampIndex(cur.c + 1, nCols) };
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        setFocus(cur);
        onSelectCell?.(cur.r, cur.c);
        return;
      default:
        return;
    }
    e.preventDefault();
    setFocus(next);
  };

  const reason =
    nRows === 0 || nCols === 0
      ? "No rows or columns to plot."
      : resolved == null
        ? "Every cell is a gap: there is no finite value to colour."
        : null;
  const emptyMessage = reason ? (emptyText ?? reason) : null;

  const hoverCell = hover && inGrid(hover, nRows, nCols) ? hover : null;
  const hoverValue = hoverCell ? (grid[hoverCell.r]?.[hoverCell.c] ?? null) : null;
  const focusText =
    focus && grid[focus.r]
      ? `${rows[focus.r] ?? ""} · ${cols[focus.c] ?? ""}: ${formatHeatValue(
          grid[focus.r][focus.c],
          valueFormat,
        )}`
      : "";

  const onExportCsv = exportName
    ? () => {
        downloadCsv(
          fileSlug(exportName),
          ["Row", ...cols],
          rows.map((label, r) => [label, ...(grid[r] ?? [])]),
          { source, asOf },
        );
      }
    : undefined;
  const onExportPng = exportName
    ? () => {
        downloadCanvasPng(canvasRef.current, fileSlug(exportName, "heatmap"));
      }
    : undefined;

  const legendMin = resolved ? formatHeatValue(resolved.min, valueFormat) : "";
  const legendMax = resolved ? formatHeatValue(resolved.max, valueFormat) : "";
  const legend =
    colorLegend && resolved ? (
      <div
        className="viz-heat-legend"
        role="img"
        aria-label={`Colour scale from ${legendMin} to ${legendMax}`}
      >
        <span>{formatHeatValue(resolved.min, valueFormat)}</span>
        <span
          className="viz-heat-legend__bar"
          aria-hidden="true"
          style={{ background: legendGradient(resolved, scale, theme) }}
        />
        <span>{formatHeatValue(resolved.max, valueFormat)}</span>
      </div>
    ) : null;
  const footerNote =
    legend || note != null ? (
      <>
        {legend}
        {note}
      </>
    ) : undefined;

  const ariaTitle = typeof title === "string" ? title : "Heatmap";

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={controls}
      onExportCsv={onExportCsv}
      onExportPng={onExportPng}
      source={source}
      asOf={asOf}
      note={footerNote}
      height={height}
      fill={fill}
      testId={testId}
    >
      <div
        ref={hostRef}
        className="viz-host viz-heat"
        role="img"
        aria-label={`${ariaTitle}: ${nRows} rows by ${nCols} columns, ${valueCount} values`}
        tabIndex={0}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(null)}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <canvas ref={canvasRef} className="viz-canvas" aria-hidden="true" />
        {hoverCell && (
          <VizTooltip
            x={hover?.x ?? 0}
            y={hover?.y ?? 0}
            hostWidth={size.width}
            hostHeight={size.height}
            title={rows[hoverCell.r]}
            rows={[
              {
                label: cols[hoverCell.c] ?? "",
                value: formatHeatValue(hoverValue, valueFormat),
                color:
                  hoverValue != null && resolved ? heatColor(hoverValue, scale, resolved, theme) : undefined,
              },
            ]}
          />
        )}
        {emptyMessage && <VizEmpty>{emptyMessage}</VizEmpty>}
      </div>
      {!emptyMessage && (
        <>
          <table className="viz-sr-only">
            <caption>{ariaTitle}</caption>
            <thead>
              <tr>
                <th scope="col">Row</th>
                {cols.map((label, c) => (
                  <th key={c} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((label, r) => (
                <tr key={r}>
                  <th scope="row">{label}</th>
                  {cols.map((_, c) => (
                    <td key={c}>{formatHeatValue(grid[r]?.[c], valueFormat)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <span className="viz-sr-only" aria-live="polite">
            {focusText}
          </span>
        </>
      )}
    </VizFrame>
  );
}
