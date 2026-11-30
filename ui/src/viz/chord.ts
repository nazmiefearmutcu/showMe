/**
 * showMe viz kit — chord-diagram geometry for bilateral trade flows.
 *
 * Pure math, no DOM. Angles follow the d3 convention: 0 points to 12 o'clock
 * and increases clockwise, so `polar(r, a)` gives x = r·sin a, y = -r·cos a.
 * The ring is split into one arc per group (country); each group's arc is
 * proportional to its total (outflow + inflow), subdivided into one slot per
 * partner and direction. A ribbon joins the outflow slot of i→j to the
 * inflow slot of j←i. Diagonal cells (domestic) and non-finite or negative
 * values are not flows and are never drawn.
 */

import { resolveCssColor, withAlpha } from "./theme";

export type ChordMatrix = readonly (readonly (number | null)[])[];

export interface Arc {
  start: number;
  end: number;
}

export interface ChordGroup extends Arc {
  index: number;
  /** Total outflow from this group to every other group. */
  out: number;
  /** Total inflow into this group from every other group. */
  in: number;
  /** out + in: the quantity the arc length is proportional to. */
  total: number;
}

export interface ChordRibbon {
  from: number;
  to: number;
  value: number;
  /** Slot in the `from` group's arc. */
  source: Arc;
  /** Slot in the `to` group's arc. */
  target: Arc;
}

export interface ChordLayout {
  /** Indexed like the matrix rows (groups[i] is group i). */
  groups: ChordGroup[];
  /** Largest flows first, so small ribbons paint on top. */
  ribbons: ChordRibbon[];
  /** Sum of all flows (each counted once). */
  total: number;
}

export const TAU = Math.PI * 2;

/** Sanitised flow i → j: finite and positive, otherwise 0 (diagonal is always 0). */
export function flowValue(matrix: ChordMatrix, i: number, j: number): number {
  if (i === j) return 0;
  const v = matrix[i]?.[j];
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Laying order: 0..n-1, or starting at `focus` so that group comes first at 12 o'clock. */
export function layingOrder(n: number, focus: number | null | undefined): number[] {
  const order = Array.from({ length: n }, (_, i) => i);
  if (focus == null || focus < 0 || focus >= n) return order;
  return [...order.slice(focus), ...order.slice(0, focus)];
}

export function chordLayout(matrix: ChordMatrix, padAngle = 0.03, focus: number | null = null): ChordLayout {
  const n = matrix.length;
  if (n === 0) return { groups: [], ribbons: [], total: 0 };
  const flow = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => flowValue(matrix, i, j)),
  );
  const outTotal = flow.map((row) => row.reduce((a, b) => a + b, 0));
  const inTotal = Array.from({ length: n }, (_, j) => flow.reduce((a, row) => a + row[j], 0));
  const totals = outTotal.map((o, i) => o + inTotal[i]);
  const grand = totals.reduce((a, b) => a + b, 0);
  const total = outTotal.reduce((a, b) => a + b, 0);

  const pad = Math.max(0, Math.min(padAngle, TAU / (2 * n)));
  const budget = TAU - n * pad;
  const k = grand > 0 ? budget / grand : 0;

  const emptySlots = (): Arc[][] =>
    Array.from({ length: n }, () => Array.from({ length: n }, () => ({ start: 0, end: 0 })));
  const slotOut = emptySlots();
  const slotIn = emptySlots();
  const groups: ChordGroup[] = new Array<ChordGroup>(n);
  const order = layingOrder(n, focus);

  let cursor = 0;
  for (const g of order) {
    const start = cursor;
    for (const p of order) {
      if (p === g) continue;
      // Outflow g → p, then inflow p → g, both inside g's arc.
      const outEnd = cursor + flow[g][p] * k;
      slotOut[g][p] = { start: cursor, end: outEnd };
      cursor = outEnd;
      const inEnd = cursor + flow[p][g] * k;
      slotIn[g][p] = { start: cursor, end: inEnd };
      cursor = inEnd;
    }
    cursor = start + totals[g] * k;
    groups[g] = { index: g, start, end: cursor, out: outTotal[g], in: inTotal[g], total: totals[g] };
    cursor += pad;
  }

  const ribbons: ChordRibbon[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (flow[i][j] <= 0) continue;
      ribbons.push({
        from: i,
        to: j,
        value: flow[i][j],
        source: slotOut[i][j],
        target: slotIn[j][i],
      });
    }
  }
  ribbons.sort((a, b) => b.value - a.value || a.from - b.from || a.to - b.to);
  return { groups, ribbons, total };
}

/** Point on a circle of radius r at d3 angle a. */
export function polar(r: number, a: number): { x: number; y: number } {
  return { x: r * Math.sin(a), y: -r * Math.cos(a) };
}

export type PathSeg =
  | { kind: "move"; x: number; y: number }
  | { kind: "arc"; r: number; start: number; end: number }
  | { kind: "quad"; cx: number; cy: number; x: number; y: number };

/**
 * Outline of a ribbon: source arc, quadratic Bézier through the centre to the
 * target arc, target arc, and a Bézier back to the start. Canvas painters
 * map `arc` to ctx.arc with angle - π/2.
 */
export function ribbonSegments(ribbon: ChordRibbon, radius: number): PathSeg[] {
  const s0 = polar(radius, ribbon.source.start);
  const t0 = polar(radius, ribbon.target.start);
  return [
    { kind: "move", x: s0.x, y: s0.y },
    { kind: "arc", r: radius, start: ribbon.source.start, end: ribbon.source.end },
    { kind: "quad", cx: 0, cy: 0, x: t0.x, y: t0.y },
    { kind: "arc", r: radius, start: ribbon.target.start, end: ribbon.target.end },
    { kind: "quad", cx: 0, cy: 0, x: s0.x, y: s0.y },
  ];
}

/** Flatten a ribbon outline into a closed polygon for hit testing. */
export function segmentsPolygon(segs: readonly PathSeg[], samples = 16): { x: number; y: number }[] {
  const pts: { x: number; y: number }[] = [];
  let cur = { x: 0, y: 0 };
  for (const seg of segs) {
    if (seg.kind === "move") {
      cur = { x: seg.x, y: seg.y };
      pts.push(cur);
    } else if (seg.kind === "arc") {
      for (let i = 0; i <= samples; i++) {
        cur = polar(seg.r, seg.start + ((seg.end - seg.start) * i) / samples);
        pts.push(cur);
      }
    } else {
      const p0 = cur;
      for (let i = 1; i <= samples; i++) {
        const t = i / samples;
        const u = 1 - t;
        cur = {
          x: u * u * p0.x + 2 * u * t * seg.cx + t * t * seg.x,
          y: u * u * p0.y + 2 * u * t * seg.cy + t * t * seg.y,
        };
        pts.push(cur);
      }
    }
  }
  return pts;
}

/** Even-odd ray casting. */
export function pointInPolygon(x: number, y: number, poly: readonly { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Index of the topmost ribbon (last painted) containing the point, or -1. */
export function ribbonAt(layout: ChordLayout, radius: number, x: number, y: number): number {
  for (let i = layout.ribbons.length - 1; i >= 0; i--) {
    const poly = segmentsPolygon(ribbonSegments(layout.ribbons[i], radius));
    if (pointInPolygon(x, y, poly)) return i;
  }
  return -1;
}

/** Group whose arc contains the point (annulus between inner and outer radius), or -1. */
export function groupAt(layout: ChordLayout, x: number, y: number, inner: number, outer: number): number {
  const r = Math.hypot(x, y);
  if (r < inner || r > outer) return -1;
  const a = normaliseAngle(Math.atan2(x, -y));
  for (const g of layout.groups) {
    if (g.end > g.start && a >= g.start && a < g.end) return g.index;
  }
  return -1;
}

export function normaliseAngle(a: number): number {
  const m = a % TAU;
  return m < 0 ? m + TAU : m;
}

export interface GroupLabel {
  x: number;
  y: number;
  /** Canvas rotation (radians) so the text reads outward and never upside down. */
  rotation: number;
  align: "left" | "right";
}

/** Where a group's label sits: just outside the ring, rotated radially. */
export function groupLabel(g: Arc, radius: number): GroupLabel {
  const mid = (g.start + g.end) / 2;
  const p = polar(radius, mid);
  const rightHalf = Math.sin(mid) >= 0;
  return {
    x: p.x,
    y: p.y,
    rotation: rightHalf ? mid - Math.PI / 2 : mid + Math.PI / 2,
    align: rightHalf ? "left" : "right",
  };
}

/** Whether an arc is wide enough (in pixels at `radius`) to carry its label. */
export function arcVisible(g: Arc, radius: number, minPx = 8): boolean {
  return (g.end - g.start) * radius >= minPx;
}

/**
 * Fill colour of one ribbon. A caller colour (a `var(--token)` or a plain colour, resolved for canvas)
 * replaces the default series colour; a ribbon is dimmed when another group is hovered.
 */
export function ribbonFill(custom: string | null | undefined, base: string, active: boolean): string {
  const color = custom ? resolveCssColor(custom) : base;
  return withAlpha(color, active ? 0.5 : 0.06);
}
