/**
 * showMe viz kit — chord diagram for bilateral trade flows.
 *
 * Groups (countries) sit on a ring; each arc is sized by that group's total
 * trade (outflow + inflow). A ribbon joins the outflow of i→j to the inflow
 * on j's arc, so every flow is one visible band. Hover a group to highlight
 * its ribbons with a tooltip of totals and top partners; hover a ribbon to
 * read both directions of that pair. Click a group to select it (for
 * example to make it the focus). CSV exports the full matrix.
 */
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  arcVisible,
  chordLayout,
  groupAt,
  ribbonFill,
  groupLabel,
  polar,
  ribbonAt,
  ribbonSegments,
  type ChordLayout,
  type PathSeg,
} from "./chord";
import { setFont } from "./axes";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { formatCompact, formatPct } from "./format";
import { seriesColor, useVizTheme, withAlpha, type VizTheme } from "./theme";
import { useCanvas, localPoint, type CanvasSize } from "./useCanvas";
import { VizEmpty, VizFrame, VizTooltip } from "./VizFrame";
import "./ChordDiagram.css";

export interface ChordDiagramProps {
  /** One label per group; matrix row and column i belong to labels[i]. */
  labels: string[];
  /** matrix[i][j] is the flow from i to j (non-negative; null means no data). */
  matrix: (number | null)[][];
  /** Group drawn first, at 12 o'clock (the reporter, for trade flows). */
  focus?: number;
  /**
   * Optional colour for the ribbon between groups `from` and `to` (a CSS colour or `var(--token)`).
   * Null or undefined keeps the default series colour of the `from` group.
   */
  ribbonColor?: (from: number, to: number) => string | null | undefined;
  valueFormat?: (v: number) => string;
  onSelect?: (index: number) => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  controls?: ReactNode;
  height?: number;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  exportName?: string;
  emptyText?: string;
  testId?: string;
}

const PAD_ANGLE = 0.03;
const LABEL_GUTTER = 64;
const RIBBON_WIDTH = 12;
const LABEL_MAX_CHARS = 16;
const LABEL_MIN_PX = 14;
const TOP_PARTNERS = 3;
/** Arrow keys and the direction each one steps around the ring. */
const STEP_KEYS: Record<string, number> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

type HoverTarget = { kind: "group"; index: number } | { kind: "ribbon"; index: number };

interface TipState {
  target: HoverTarget;
  x: number;
  y: number;
}

function radii(size: CanvasSize): { outer: number; inner: number } {
  const outer = Math.max(12, Math.min(size.width, size.height) / 2 - LABEL_GUTTER);
  return { outer, inner: Math.max(6, outer - RIBBON_WIDTH) };
}

function applySeg(ctx: CanvasRenderingContext2D, seg: PathSeg): void {
  if (seg.kind === "move") ctx.moveTo(seg.x, seg.y);
  else if (seg.kind === "arc") ctx.arc(0, 0, seg.r, seg.start - Math.PI / 2, seg.end - Math.PI / 2, false);
  else ctx.quadraticCurveTo(seg.cx, seg.cy, seg.x, seg.y);
}

function truncate(text: string): string {
  return text.length > LABEL_MAX_CHARS ? `${text.slice(0, LABEL_MAX_CHARS - 1)}…` : text;
}

function isHighlighted(hover: HoverTarget | null, from: number, to: number, index: number): boolean {
  if (!hover) return true;
  if (hover.kind === "group") return from === hover.index || to === hover.index;
  return index === hover.index;
}

function paintChord(
  ctx: CanvasRenderingContext2D,
  size: CanvasSize,
  theme: VizTheme,
  layout: ChordLayout,
  labels: readonly string[],
  hover: HoverTarget | null,
  ribbonColor?: (from: number, to: number) => string | null | undefined,
): void {
  const { outer, inner } = radii(size);
  ctx.save();
  ctx.translate(size.width / 2, size.height / 2);

  layout.ribbons.forEach((r, idx) => {
    const active = isHighlighted(hover, r.from, r.to, idx);
    ctx.beginPath();
    for (const seg of ribbonSegments(r, inner)) applySeg(ctx, seg);
    ctx.closePath();
    ctx.fillStyle = ribbonFill(ribbonColor?.(r.from, r.to), seriesColor(theme, r.from), active);
    ctx.fill();
    if (hover?.kind === "ribbon" && hover.index === idx) {
      ctx.strokeStyle = theme.text;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  });

  layout.groups.forEach((g) => {
    if (g.end <= g.start) return;
    const hl = hover?.kind === "group" ? hover.index === g.index : true;
    ctx.beginPath();
    ctx.arc(0, 0, outer, g.start - Math.PI / 2, g.end - Math.PI / 2, false);
    ctx.arc(0, 0, inner, g.end - Math.PI / 2, g.start - Math.PI / 2, true);
    ctx.closePath();
    ctx.fillStyle = withAlpha(seriesColor(theme, g.index), hl ? 0.95 : 0.3);
    ctx.fill();
  });

  setFont(ctx, theme, 10, false);
  ctx.textBaseline = "middle";
  layout.groups.forEach((g) => {
    if (!arcVisible(g, outer, LABEL_MIN_PX)) return;
    const lab = groupLabel(g, outer + 8);
    const hl = hover?.kind === "group" && hover.index === g.index;
    ctx.save();
    ctx.translate(lab.x, lab.y);
    ctx.rotate(lab.rotation);
    ctx.textAlign = lab.align;
    ctx.fillStyle = hl ? theme.text : theme.textMute;
    ctx.fillText(truncate(labels[g.index] ?? String(g.index)), 0, 0);
    ctx.restore();
  });
  ctx.restore();
}

export function ChordDiagram({
  labels,
  matrix,
  focus,
  ribbonColor,
  valueFormat,
  onSelect,
  title,
  subtitle,
  controls,
  height,
  source,
  asOf,
  note,
  exportName,
  emptyText,
  testId,
}: ChordDiagramProps) {
  const theme = useVizTheme();
  const fmt = useCallback((v: number) => (valueFormat ? valueFormat(v) : formatCompact(v)), [valueFormat]);

  const layout = useMemo(() => chordLayout(matrix, PAD_ANGLE, focus ?? null), [matrix, focus]);
  const hasNull = useMemo(() => matrix.some((row) => row.some((v) => v == null)), [matrix]);

  const hoverRef = useRef<HoverTarget | null>(null);
  const [tip, setTip] = useState<TipState | null>(null);

  const paint = (ctx: CanvasRenderingContext2D, size: CanvasSize) => {
    paintChord(ctx, size, theme, layout, labels, hoverRef.current, ribbonColor);
  };
  const { hostRef, canvasRef, size, repaint } = useCanvas(paint, [layout, labels, theme, ribbonColor]);

  const liveRef = useRef({ size, onSelect, layout, labels, matrix });
  liveRef.current = { size, onSelect, layout, labels, matrix };

  /** Hit test a host-relative point: group ring first, then ribbons. */
  const targetAt = (px: number, py: number): HoverTarget | null => {
    const { size: sz, layout: lay } = liveRef.current;
    const x = px - sz.width / 2;
    const y = py - sz.height / 2;
    const { outer, inner } = radii(sz);
    const gi = groupAt(lay, x, y, inner, outer);
    if (gi >= 0) return { kind: "group", index: gi };
    const ri = ribbonAt(lay, inner, x, y);
    if (ri >= 0) return { kind: "ribbon", index: ri };
    return null;
  };

  const sameTarget = (a: HoverTarget | null, b: HoverTarget | null) =>
    a === b || (a !== null && b !== null && a.kind === b.kind && a.index === b.index);

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = localPoint(e, e.currentTarget);
    const target = targetAt(p.x, p.y);
    if (!sameTarget(target, hoverRef.current)) {
      hoverRef.current = target;
      repaint();
    }
    setTip(target ? { target, x: p.x, y: p.y } : null);
  };

  const onPointerLeave = () => {
    hoverRef.current = null;
    setTip(null);
    repaint();
  };

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const p = localPoint(e, e.currentTarget);
    const target = targetAt(p.x, p.y);
    if (target?.kind === "group") liveRef.current.onSelect?.(target.index);
  };

  /** Keyboard: arrows step through the groups around the ring, Enter selects, Escape clears. */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const { size: sz, layout: lay } = liveRef.current;
    if (e.key === "Enter" && hoverRef.current?.kind === "group") {
      e.preventDefault();
      liveRef.current.onSelect?.(hoverRef.current.index);
    } else if (e.key === "Escape") {
      hoverRef.current = null;
      setTip(null);
      repaint();
    } else if (STEP_KEYS[e.key] !== undefined) {
      const ring = lay.groups.filter((g) => g.end > g.start).sort((a, b) => a.start - b.start);
      if (ring.length === 0) return;
      e.preventDefault();
      const hovered = hoverRef.current;
      const cur = hovered?.kind === "group" ? ring.findIndex((g) => g.index === hovered.index) : -1;
      const dir = STEP_KEYS[e.key];
      const pos = cur < 0 ? (dir > 0 ? 0 : ring.length - 1) : (cur + dir + ring.length) % ring.length;
      const g = ring[pos];
      if (!g) return;
      const target: HoverTarget = { kind: "group", index: g.index };
      hoverRef.current = target;
      const { outer, inner } = radii(sz);
      const anchor = polar((inner + outer) / 2, (g.start + g.end) / 2);
      setTip({ target, x: anchor.x + sz.width / 2, y: anchor.y + sz.height / 2 });
      repaint();
    }
  };

  const tooltip = (() => {
    if (!tip) return null;
    const { labels: lab, matrix: m, layout: lay } = liveRef.current;
    const name = (i: number) => lab[i] ?? String(i);
    if (tip.target.kind === "group") {
      const g = lay.groups[tip.target.index];
      if (!g) return null;
      const i = g.index;
      const partners = lay.groups
        .filter((o) => o.index !== i)
        .map((o) => ({
          index: o.index,
          out: lay.ribbons.find((r) => r.from === i && r.to === o.index)?.value ?? 0,
        }))
        .map((p) => ({ ...p, back: lay.ribbons.find((r) => r.from === p.index && r.to === i)?.value ?? 0 }))
        .filter((p) => p.out + p.back > 0)
        .sort((a, b) => b.out + b.back - (a.out + a.back) || a.index - b.index)
        .slice(0, TOP_PARTNERS);
      return {
        title: name(i),
        rows: [
          { label: "Total out", value: fmt(g.out) },
          { label: "Total in", value: fmt(g.in) },
          ...partners.map((p) => ({
            label: name(p.index),
            value: `${fmt(p.out)} out · ${fmt(p.back)} in`,
          })),
        ],
      };
    }
    const r = lay.ribbons[tip.target.index];
    if (!r) return null;
    const reverse = m[r.to]?.[r.from];
    const hasReverse = typeof reverse === "number" && Number.isFinite(reverse) && reverse >= 0;
    return {
      title: `${name(r.from)} → ${name(r.to)}`,
      rows: [
        { label: `${name(r.from)} → ${name(r.to)}`, value: fmt(r.value) },
        {
          label: `${name(r.to)} → ${name(r.from)}`,
          value: hasReverse ? fmt(reverse) : "no data",
        },
        { label: "Share of flows", value: formatPct(lay.total > 0 ? r.value / lay.total : 0, 1, false) },
      ],
    };
  })();

  const isEmpty = layout.total === 0;
  let reason = "All reported flows are zero.";
  if (labels.length === 0) reason = "No countries to chart.";
  else if (hasNull) reason = "No reported flows between these countries.";

  const exportCsv = () => {
    if (!exportName) return;
    const { labels: lab, matrix: m } = liveRef.current;
    const header = ["from/to", ...lab];
    const rows = lab.map((name, i) => [name, ...lab.map((_, j) => m[i]?.[j] ?? null)]);
    downloadCsv(fileSlug(exportName), header, rows, {
      source,
      asOf,
      note: typeof note === "string" ? note : null,
    });
  };

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={controls}
      onExportCsv={exportName ? exportCsv : undefined}
      onExportPng={exportName ? () => downloadCanvasPng(canvasRef.current, fileSlug(exportName)) : undefined}
      source={source}
      asOf={asOf}
      note={note}
      height={height}
      testId={testId}
    >
      <div
        ref={hostRef}
        className="viz-host viz-chord"
        role="img"
        aria-label={`Trade flow chord diagram: ${labels.length} countries, total flow ${fmt(layout.total)}`}
        tabIndex={0}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        {isEmpty ? (
          <VizEmpty>{emptyText ?? reason}</VizEmpty>
        ) : (
          <>
            <canvas ref={canvasRef} className="viz-canvas" />
            {tip && tooltip && (
              <VizTooltip
                x={tip.x}
                y={tip.y}
                hostWidth={size.width}
                hostHeight={size.height}
                title={tooltip.title}
                rows={tooltip.rows}
              />
            )}
          </>
        )}
      </div>
    </VizFrame>
  );
}
