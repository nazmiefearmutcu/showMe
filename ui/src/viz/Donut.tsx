/**
 * showMe viz kit — allocation donut with a side legend.
 *
 * Slices are drawn as a ring (inner hole 55% of the radius, like the Fincept
 * allocation donut) with the total in the centre. Slices beyond `maxSlices`
 * fold into one "Other" slice so a long tail never becomes unreadable. The
 * footer reports concentration: the Herfindahl-Hirschman index (HHI, 0..10000),
 * the effective number of holdings (10000 / HHI) and the top-3 share. Hover
 * lifts a slice in the ring and in the legend; click selects it.
 */
import { useMemo, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { useCanvas, localPoint } from "./useCanvas";
import { useVizTheme, withAlpha, seriesColor, type VizTheme } from "./theme";
import { setFont } from "./axes";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { formatShare, formatSize, isSizeable } from "./treemap-layout";
import { formatCompact, isFiniteNumber } from "./format";
import { VizEmpty, VizFrame, VizTooltip } from "./VizFrame";
import "./Donut.css";

export interface DonutSlice {
  id: string;
  label: string;
  /** Size of the slice; must be finite and > 0 to be drawn. */
  value: number;
  color?: string;
}

export interface DonutArc {
  id: string;
  label: string;
  value: number;
  /** Share of the drawn total, 0..1. */
  share: number;
  /** Start and end angle in radians; the ring starts at 12 o'clock and runs clockwise. */
  start: number;
  end: number;
  /** Explicit colour from the slice, or null to take the series colour. */
  color: string | null;
}

export interface DonutProps {
  slices: DonutSlice[];
  /** Largest number of slices drawn; the rest are summed into "Other". Default 8. */
  maxSlices?: number;
  /** Label under the centre value. Default "Total". */
  centerLabel?: string;
  /** Text in the centre; default is the compact total of the drawn slices. */
  centerValue?: string;
  onSelect?: (id: string) => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  height?: number;
  fill?: boolean;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  exportName?: string;
  emptyText?: string;
  testId?: string;
}

export const OTHER_ID = "__other__";
const HOLE_RATIO = 0.55;
const LIFT_PX = 6;
const TWO_PI = Math.PI * 2;

/**
 * Slices that can be drawn. Non-positive or non-finite values are left out.
 * Sorted largest first unless `sort` is false (the caller already ordered them).
 */
function sortedValid(slices: readonly DonutSlice[], sort = true): DonutSlice[] {
  const valid = slices.filter((s) => isSizeable(s.value));
  return sort ? valid.sort((a, b) => b.value - a.value) : valid;
}

/**
 * Keeps the largest `maxSlices - 1` slices and sums the rest into one "Other"
 * slice that always comes last, whatever its size. Returns the slices largest
 * first when they already fit.
 */
export function aggregateOther(slices: readonly DonutSlice[], maxSlices: number, otherLabel = "Other"): DonutSlice[] {
  const valid = sortedValid(slices);
  const cap = isFiniteNumber(maxSlices) ? Math.max(1, Math.floor(maxSlices)) : valid.length;
  if (valid.length <= cap) return valid;
  const head = valid.slice(0, cap - 1);
  const rest = valid.slice(cap - 1);
  const restTotal = rest.reduce((acc, s) => acc + s.value, 0);
  return [...head, { id: OTHER_ID, label: otherLabel, value: restTotal }];
}

/**
 * Ring geometry: arcs from 12 o'clock clockwise, each share of the total.
 * Arcs follow the input order when `sort` is false, largest first otherwise.
 */
export function donutArcs(slices: readonly DonutSlice[], sort = true): DonutArc[] {
  const valid = sortedValid(slices, sort);
  const total = valid.reduce((acc, s) => acc + s.value, 0);
  if (!(total > 0)) return [];
  let angle = -Math.PI / 2;
  return valid.map((s) => {
    const share = s.value / total;
    const start = angle;
    const end = angle + share * TWO_PI;
    angle = end;
    return { id: s.id, label: s.label, value: s.value, share, start, end, color: s.color ?? null };
  });
}

/**
 * Herfindahl-Hirschman index of the weights: sum of squared shares on a 0..10000
 * scale (100% in one slice = 10000). Null when nothing positive is given.
 */
export function hhi(weights: readonly number[]): number | null {
  const valid = weights.filter((w) => isSizeable(w));
  const total = valid.reduce((acc, w) => acc + w, 0);
  if (!(total > 0)) return null;
  return valid.reduce((acc, w) => acc + Math.pow(w / total, 2), 0) * 10000;
}

/** Share of the largest `k` weights, 0..1 (default top 3). Null when nothing positive is given. */
export function topShare(weights: readonly number[], k = 3): number | null {
  const valid = weights.filter((w) => isSizeable(w)).sort((a, b) => b - a);
  const total = valid.reduce((acc, w) => acc + w, 0);
  if (!(total > 0)) return null;
  return valid.slice(0, Math.max(0, Math.floor(k))).reduce((acc, w) => acc + w, 0) / total;
}

export interface DonutGeometry {
  cx: number;
  cy: number;
  /** Outer radius. */
  R: number;
  /** Inner (hole) radius. */
  inner: number;
}

export function donutGeometry(size: { width: number; height: number }): DonutGeometry {
  const R = Math.max(0, Math.min(size.width, size.height) / 2 - LIFT_PX - 4);
  return { cx: size.width / 2, cy: size.height / 2, R, inner: R * HOLE_RATIO };
}

/** Index of the arc under a point, or -1 (outside the ring, in the hole, or no arcs). */
export function hitArc(arcs: readonly DonutArc[], geo: DonutGeometry, x: number, y: number): number {
  const dx = x - geo.cx;
  const dy = y - geo.cy;
  const d = Math.hypot(dx, dy);
  if (geo.R <= 0 || d < geo.inner || d > geo.R + LIFT_PX) return -1;
  const lo = -Math.PI / 2;
  let a = Math.atan2(dy, dx);
  while (a < lo) a += TWO_PI;
  while (a >= lo + TWO_PI) a -= TWO_PI;
  for (let i = 0; i < arcs.length; i++) {
    const arc = arcs[i];
    if (arc && a >= arc.start && a < arc.end) return i;
  }
  return -1;
}

function paintDonut(
  ctx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  arcs: readonly DonutArc[],
  active: number,
  theme: VizTheme,
  centerValue: string,
  centerLabel: string,
): void {
  const geo = donutGeometry(size);
  if (geo.R <= 0) return;
  arcs.forEach((arc, i) => {
    const lift = i === active ? LIFT_PX : 0;
    const mid = (arc.start + arc.end) / 2;
    const cx = geo.cx + Math.cos(mid) * lift;
    const cy = geo.cy + Math.sin(mid) * lift;
    ctx.beginPath();
    ctx.arc(cx, cy, geo.R, arc.start, arc.end);
    ctx.arc(cx, cy, geo.inner, arc.end, arc.start, true);
    ctx.closePath();
    ctx.fillStyle = arc.color ?? theme.text;
    ctx.fill();
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = 1;
    ctx.stroke();
  });
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  setFont(ctx, theme, 15, false);
  ctx.fillStyle = theme.text;
  ctx.fillText(centerValue, geo.cx, geo.cy - 6);
  setFont(ctx, theme, 10, true);
  ctx.fillStyle = theme.textMute;
  ctx.fillText(centerLabel, geo.cx, geo.cy + 10);
}

export function Donut({
  slices,
  maxSlices = 8,
  centerLabel = "Total",
  centerValue,
  onSelect,
  title,
  subtitle,
  height,
  fill,
  source,
  asOf,
  note,
  exportName,
  emptyText,
  testId,
}: DonutProps) {
  const theme = useVizTheme();
  const [active, setActive] = useState(-1);
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);

  const dropped = slices.length - sortedValid(slices).length;
  const display = useMemo(() => {
    const kept = aggregateOther(slices, maxSlices);
    const arcs = donutArcs(kept, false).map((a, i) => ({
      ...a,
      color: a.color ?? (a.id === OTHER_ID ? withAlpha(theme.text, 0.25) : seriesColor(theme, i)),
    }));
    const folded = sortedValid(slices).length - kept.filter((s) => s.id !== OTHER_ID).length;
    const total = arcs.reduce((acc, a) => acc + a.value, 0);
    const weights = sortedValid(slices).map((s) => s.value);
    return { arcs, folded, total, hhi: hhi(weights), top3: topShare(weights, 3) };
  }, [slices, maxSlices, theme]);

  const { hostRef, canvasRef, size } = useCanvas(
    (ctx, sz) => paintDonut(ctx, sz, display.arcs, active, theme, centerValue ?? formatSize(display.total), centerLabel),
    [display, active, theme, centerValue, centerLabel],
  );

  const hit = pointer ? hitArc(display.arcs, donutGeometry(size), pointer.x, pointer.y) : -1;
  const hovered = hit >= 0 ? display.arcs[hit] : undefined;
  const highlight = hit >= 0 ? hit : active;

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = localPoint(e, e.currentTarget);
    setPointer(p);
    setActive(hitArc(display.arcs, donutGeometry(size), p.x, p.y));
  };
  const onLeave = () => {
    setPointer(null);
    setActive(-1);
  };
  // Hit-test on click too: touch input may never send a pointer move first.
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!onSelect) return;
    const p = localPoint(e, e.currentTarget);
    const arc = display.arcs[hitArc(display.arcs, donutGeometry(size), p.x, p.y)];
    if (arc) onSelect(arc.id);
  };

  const exportCsv = () => {
    if (!exportName) return;
    const rows = display.arcs.map((a) => [a.id, a.label, a.value, a.share]);
    downloadCsv(fileSlug(exportName), ["id", "label", "value", "share"], rows, { source, asOf });
  };
  const exportPng = () => {
    if (!exportName) return;
    downloadCanvasPng(canvasRef.current, fileSlug(exportName));
  };

  const hasData = display.arcs.length > 0;
  const noteParts: string[] = [];
  if (display.hhi != null) {
    const effN = 10000 / display.hhi;
    const hhiText = Math.round(display.hhi).toLocaleString("en-US");
    const top3Text = formatShare(display.top3 ?? 0);
    noteParts.push(`HHI ${hhiText} (0–10,000) · effective N ${effN.toFixed(1)} · top-3 ${top3Text}`);
  }
  if (display.folded > 0) {
    noteParts.push(`${display.folded} smaller ${display.folded === 1 ? "slice" : "slices"} grouped as Other.`);
  }
  if (dropped > 0) noteParts.push(`${dropped} without a positive value left out.`);
  const frameNote =
    note != null || noteParts.length > 0 ? (
      <>
        {note}
        {note != null && noteParts.length > 0 ? " " : null}
        {noteParts.join(" ")}
      </>
    ) : undefined;

  // "Other" always sits last, so the largest named slice is the first one that is not Other.
  const first = display.arcs.find((a) => a.id !== OTHER_ID) ?? display.arcs[0];
  const ariaLabel =
    `Allocation donut of ${display.arcs.length} ${display.arcs.length === 1 ? "slice" : "slices"}` +
    (first ? `; largest ${first.label} at ${formatShare(first.share)}` : "");

  const reason =
    slices.length === 0
      ? "No allocation to show yet."
      : "No slice has a positive value to draw, so the allocation is unknown.";

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      onExportCsv={exportName && hasData ? exportCsv : undefined}
      onExportPng={exportName && hasData ? exportPng : undefined}
      source={source}
      asOf={asOf}
      note={frameNote}
      height={height}
      fill={fill}
      testId={testId ?? "donut"}
    >
      {!hasData ? (
        <VizEmpty>{emptyText ?? reason}</VizEmpty>
      ) : (
        <div className="donut">
          <div
            ref={hostRef}
            className="viz-host donut__plot"
            role="img"
            aria-label={ariaLabel}
            onPointerMove={onMove}
            onPointerLeave={onLeave}
            onClick={onClick}
          >
            <canvas ref={canvasRef} className="viz-canvas" />
            {pointer && hovered && (
              <VizTooltip
                x={pointer.x}
                y={pointer.y}
                hostWidth={size.width}
                hostHeight={size.height}
                title={hovered.label}
                rows={[
                  { label: "Share", value: formatShare(hovered.share) },
                  { label: "Value", value: formatCompact(hovered.value) },
                ]}
              />
            )}
          </div>
          <ul className="donut__legend" aria-label="Allocation slices">
            {display.arcs.map((a, i) => {
              const label = (
                <>
                  <span className="donut__swatch" style={{ background: a.color ?? undefined }} />
                  <span className="donut__label">{a.label}</span>
                  <span className="donut__share">{formatShare(a.share)}</span>
                </>
              );
              return (
                // Focus highlights the slice like hover does, so the legend works from the keyboard.
                <li
                  key={`${a.id}-${i}`}
                  className={`donut__row${highlight === i ? " is-active" : ""}`}
                  onMouseEnter={() => setActive(i)}
                  onMouseLeave={() => setActive(-1)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(-1)}
                >
                  {onSelect ? (
                    <button type="button" onClick={() => onSelect(a.id)}>
                      {label}
                    </button>
                  ) : (
                    <span className="donut__static" tabIndex={0}>
                      {label}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </VizFrame>
  );
}
