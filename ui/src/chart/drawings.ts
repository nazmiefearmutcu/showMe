/**
 * showMe chart engine — drawing-tool primitives.
 *
 * Pure list helpers, a tool catalog, pixel-space geometry and a hit test.
 * The renderer paints the shapes `drawingShapes` returns and the hit test
 * measures against the SAME shapes, so what is clickable is always exactly
 * what is on screen. The React shell owns the interaction state machine
 * (tool selection, click-to-commit, select / drag / delete). Nothing here
 * touches the DOM, so every helper is unit-testable in isolation.
 *
 * Coordinates: anchors live in (bar index, price) space — the same space the
 * renderer already maps through the time/price scales. Horizontal lines need
 * only a price, so they survive time-range changes.
 *
 * Tool set (milestone 4): horizontal / vertical line, segment, ray, extended
 * line, horizontal ray / segment, price channel, parallel lines, Fibonacci
 * retracement, rectangle, circle, triangle, note and price tag.
 */

export type DrawingKind =
  | "hline"
  | "vline"
  | "trend"
  | "ray"
  | "line"
  | "hray"
  | "hsegment"
  | "channel"
  | "parallel"
  | "fib"
  | "rect"
  | "circle"
  | "triangle"
  | "note"
  | "tag";

export interface DrawPoint {
  /** Position against the bars currently loaded (fractional between bars). */
  index: number;
  price: number;
  /**
   * The moment the anchor sits on (epoch ms) — what is remembered across
   * reloads, paging and timeframes; `index` is recomputed from it. Absent
   * only on anchors saved before this existed and on a gesture in progress.
   */
  t?: number;
}

export interface Drawing {
  id: string;
  kind: DrawingKind;
  /** kind === "hline": the price level. */
  price?: number;
  /** First anchor (every kind except "hline"). */
  p1?: DrawPoint;
  /** Second anchor (two- and three-point kinds). */
  p2?: DrawPoint;
  /** Third anchor (channel / parallel / triangle). */
  p3?: DrawPoint;
  /** Label text (note / tag). */
  text?: string;
}

export type DrawTool = null | DrawingKind;

export type DrawToolGroup = "Lines" | "Channels" | "Fibonacci" | "Shapes" | "Annotations";

export interface DrawToolDef {
  id: DrawingKind;
  label: string;
  group: DrawToolGroup;
  /** Anchors the gesture collects before the drawing commits. */
  points: 1 | 2 | 3;
  /** Compact toolbar glyph. */
  glyph: string;
  /** One-line gesture hint (button title + canvas aria-label). */
  hint: string;
  /** True when the tool carries a text label typed in the toolbar. */
  needsText?: boolean;
}

export const DRAW_TOOLS: DrawToolDef[] = [
  {
    id: "hline",
    label: "Horizontal line",
    group: "Lines",
    points: 1,
    glyph: "─",
    hint: "click to place",
  },
  {
    id: "vline",
    label: "Vertical line",
    group: "Lines",
    points: 1,
    glyph: "│",
    hint: "click to place",
  },
  {
    id: "trend",
    label: "Trend segment",
    group: "Lines",
    points: 2,
    glyph: "╱",
    hint: "click two points",
  },
  {
    id: "ray",
    label: "Ray",
    group: "Lines",
    points: 2,
    glyph: "↗",
    hint: "click origin, then direction",
  },
  {
    id: "line",
    label: "Extended line",
    group: "Lines",
    points: 2,
    glyph: "⟋",
    hint: "click two points",
  },
  {
    id: "hray",
    label: "Horizontal ray",
    group: "Lines",
    points: 1,
    glyph: "⟶",
    hint: "click the origin",
  },
  {
    id: "hsegment",
    label: "Horizontal segment",
    group: "Lines",
    points: 2,
    glyph: "╌",
    hint: "click start, then end",
  },
  {
    id: "channel",
    label: "Price channel",
    group: "Channels",
    points: 3,
    glyph: "⫽",
    hint: "click two points, then the channel width",
  },
  {
    id: "parallel",
    label: "Parallel lines",
    group: "Channels",
    points: 3,
    glyph: "∥",
    hint: "click two points, then the second line",
  },
  {
    id: "fib",
    label: "Fibonacci retracement",
    group: "Fibonacci",
    points: 2,
    glyph: "FIB",
    hint: "click two anchors",
  },
  {
    id: "rect",
    label: "Rectangle",
    group: "Shapes",
    points: 2,
    glyph: "▭",
    hint: "click two corners",
  },
  {
    id: "circle",
    label: "Circle",
    group: "Shapes",
    points: 2,
    glyph: "◯",
    hint: "click the center, then the edge",
  },
  {
    id: "triangle",
    label: "Triangle",
    group: "Shapes",
    points: 3,
    glyph: "△",
    hint: "click three corners",
  },
  {
    id: "note",
    label: "Note",
    group: "Annotations",
    points: 1,
    glyph: "✎",
    hint: "type the text, then click a bar",
    needsText: true,
  },
  {
    id: "tag",
    label: "Price tag",
    group: "Annotations",
    points: 1,
    glyph: "⚑",
    hint: "type the label, then click a price",
    needsText: true,
  },
];

const TOOL_BY_ID = new Map<DrawingKind, DrawToolDef>(DRAW_TOOLS.map((t) => [t.id, t]));

export function drawToolById(id: string): DrawToolDef | undefined {
  return TOOL_BY_ID.get(id as DrawingKind);
}

export function isDrawingKind(v: unknown): v is DrawingKind {
  return typeof v === "string" && TOOL_BY_ID.has(v as DrawingKind);
}

/** Tool groups in catalog order (toolbar menu sections). */
export function drawToolGroups(): { group: DrawToolGroup; tools: DrawToolDef[] }[] {
  const out: { group: DrawToolGroup; tools: DrawToolDef[] }[] = [];
  for (const tool of DRAW_TOOLS) {
    const bucket = out.find((g) => g.group === tool.group);
    if (bucket) bucket.tools.push(tool);
    else out.push({ group: tool.group, tools: [tool] });
  }
  return out;
}

/** Canonical Fibonacci retracement ratios (0 = p2 anchor, 1 = p1 anchor). */
export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

/** Longest label a note / tag keeps (longer input is truncated). */
export const DRAWING_TEXT_MAX = 80;

/**
 * Fib level price for a ratio. Convention matches the drawing gesture:
 * the drag ends at p2, so 0 sits on p2 and 1 on p1 (TradingView grammar —
 * draw from the swing low up to the high and the levels retrace down).
 */
export function fibLevelPrice(p1: number, p2: number, ratio: number): number {
  return p2 + (p1 - p2) * ratio;
}

/** All canonical levels between two anchor prices; [] on non-finite input. */
export function fibLevels(p1: number, p2: number): { ratio: number; price: number }[] {
  if (!Number.isFinite(p1) || !Number.isFinite(p2)) return [];
  return FIB_RATIOS.map((ratio) => ({ ratio, price: fibLevelPrice(p1, p2, ratio) }));
}

let _seq = 0;
function nextId(): string {
  _seq += 1;
  return `drw-${_seq.toString(36)}-${Date.now().toString(36)}`;
}

function isFinitePoint(p: DrawPoint | undefined): p is DrawPoint {
  return !!p && Number.isFinite(p.index) && Number.isFinite(p.price);
}

function cleanText(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, DRAWING_TEXT_MAX);
}

/**
 * Build a drawing from collected anchors. Returns null when the anchors are
 * missing / non-finite for the tool, so a degenerate gesture never commits.
 * `id` is only overridden by the live preview.
 */
export function createDrawing(
  kind: DrawingKind,
  points: DrawPoint[],
  text?: string,
  id?: string,
): Drawing | null {
  const def = TOOL_BY_ID.get(kind);
  if (!def) return null;
  const pts = points.slice(0, def.points);
  if (pts.length < def.points || !pts.every(isFinitePoint)) return null;
  const base = { id: id ?? nextId(), kind };
  if (kind === "hline") return { ...base, price: pts[0].price };
  if (kind === "fib" && !Number.isFinite(fibLevelPrice(pts[0].price, pts[1].price, 0.5))) {
    return null;
  }
  const out: Drawing = { ...base, p1: { ...pts[0] } };
  if (def.points >= 2) out.p2 = { ...pts[1] };
  if (def.points >= 3) out.p3 = { ...pts[2] };
  if (kind === "hsegment" && out.p2) out.p2.price = pts[0].price;
  if (def.needsText) out.text = cleanText(text);
  return out;
}

/** Append a drawing built from `points`; degenerate input leaves the list as is. */
export function addDrawing(
  list: Drawing[],
  kind: DrawingKind,
  points: DrawPoint[],
  text?: string,
): Drawing[] {
  const drawing = createDrawing(kind, points, text);
  return drawing ? [...list, drawing] : list;
}

/** Append a horizontal line at `price`; non-finite prices are ignored. */
export function addHline(list: Drawing[], price: number): Drawing[] {
  return addDrawing(list, "hline", [{ index: 0, price }]);
}

/** Append a trendline through two (index, price) points; degenerate input is ignored. */
export function addTrend(list: Drawing[], p1: DrawPoint, p2: DrawPoint): Drawing[] {
  return addDrawing(list, "trend", [p1, p2]);
}

/** Append a Fibonacci retracement between two (index, price) anchors. */
export function addFib(list: Drawing[], p1: DrawPoint, p2: DrawPoint): Drawing[] {
  return addDrawing(list, "fib", [p1, p2]);
}

/** Remove by id; unknown ids leave the list contents untouched. */
export function removeDrawing(list: Drawing[], id: string): Drawing[] {
  return list.filter((d) => d.id !== id);
}

/** The renderer's "empty" list — a fresh array each call (never shared). */
export function clearDrawings(): Drawing[] {
  return [];
}

/**
 * Ghost drawing for the gesture in progress: the committed anchors plus the
 * live cursor point. Until a three-point tool has its second anchor the
 * preview is the base segment, so the user always sees the line they are
 * laying down. Null when nothing sensible can be shown yet.
 */
export function previewDrawing(
  kind: DrawingKind,
  committed: DrawPoint[],
  cursor: DrawPoint | null,
  text?: string,
): Drawing | null {
  const def = TOOL_BY_ID.get(kind);
  if (!def || !cursor || !isFinitePoint(cursor)) return null;
  const pts = [...committed, cursor];
  if (pts.length >= def.points) return createDrawing(kind, pts, text, "preview");
  if (pts.length === 2) return createDrawing("trend", pts, undefined, "preview");
  return null;
}

/** Anchors of a drawing in gesture order (hline has none). */
export function drawingPoints(d: Drawing): DrawPoint[] {
  const out: DrawPoint[] = [];
  if (isFinitePoint(d.p1)) out.push(d.p1);
  if (isFinitePoint(d.p2)) out.push(d.p2);
  if (isFinitePoint(d.p3)) out.push(d.p3);
  return out;
}

/**
 * Map every anchor (and the hline price) through `fn` — the shell uses this
 * to drag a drawing in PIXEL space, so a move looks rigid in log mode too.
 * A non-finite result leaves that anchor where it was.
 */
export function mapDrawingPoints(d: Drawing, fn: (p: DrawPoint) => DrawPoint): Drawing {
  const move = (p: DrawPoint | undefined): DrawPoint | undefined => {
    if (!isFinitePoint(p)) return p;
    const next = fn(p);
    return isFinitePoint(next) ? { index: next.index, price: next.price } : p;
  };
  const out: Drawing = { ...d };
  if (typeof d.price === "number" && Number.isFinite(d.price)) {
    const next = fn({ index: 0, price: d.price });
    if (Number.isFinite(next.price)) out.price = next.price;
  }
  if (d.p1) out.p1 = move(d.p1);
  if (d.p2) out.p2 = move(d.p2);
  if (d.p3) out.p3 = move(d.p3);
  if (out.kind === "hsegment" && out.p1 && out.p2)
    out.p2 = { ...out.p2, price: out.p1.price };
  return out;
}

/** Replace one anchor (1-based) — used when a single handle is dragged. */
export function setDrawingPoint(d: Drawing, which: 1 | 2 | 3, p: DrawPoint): Drawing {
  if (!isFinitePoint(p)) return d;
  const out: Drawing = { ...d };
  if (which === 1 && d.p1) out.p1 = { ...p };
  if (which === 2 && d.p2) out.p2 = { ...p };
  if (which === 3 && d.p3) out.p3 = { ...p };
  if (out.kind === "hsegment" && out.p1 && out.p2) {
    if (which === 2) out.p1 = { ...out.p1, price: p.price };
    else out.p2 = { ...out.p2, price: out.p1.price };
  }
  return out;
}

/* ── pixel-space geometry ───────────────────────────────────────────── */

export interface PixelBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Bounds used when the caller does not know the plot rectangle. */
export const UNBOUNDED: PixelBounds = { left: -1e6, right: 1e6, top: -1e6, bottom: 1e6 };

export type DrawingShape =
  | {
      type: "segment";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      dashed?: boolean;
      /** "minor" lines are painted lighter (fib inner levels, channel midline). */
      weight?: "main" | "minor";
    }
  | { type: "polygon"; points: [number, number][] }
  | { type: "circle"; cx: number; cy: number; r: number }
  | {
      type: "label";
      x: number;
      y: number;
      text: string;
      align: "left" | "right" | "center";
      boxed?: boolean;
    }
  | { type: "marker"; x: number; y: number };

type Segment = Extract<DrawingShape, { type: "segment" }>;

/**
 * Clip the infinite line through (x1,y1)-(x2,y2) to `b` (Liang–Barsky).
 * `forwardOnly` keeps the half that starts at (x1,y1) — a ray. Null when the
 * line misses the rectangle or the two points coincide.
 */
export function clipLine(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  b: PixelBounds,
  forwardOnly = false,
): { x1: number; y1: number; x2: number; y2: number } | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (![x1, y1, dx, dy].every(Number.isFinite) || (dx === 0 && dy === 0)) return null;
  let t0 = forwardOnly ? 0 : Number.NEGATIVE_INFINITY;
  let t1 = Number.POSITIVE_INFINITY;
  const edges: [number, number][] = [
    [-dx, x1 - b.left],
    [dx, b.right - x1],
    [-dy, y1 - b.top],
    [dy, b.bottom - y1],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) t0 = Math.max(t0, r);
    else t1 = Math.min(t1, r);
  }
  if (!(t0 <= t1) || !Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  return { x1: x1 + t0 * dx, y1: y1 + t0 * dy, x2: x1 + t1 * dx, y2: y1 + t1 * dy };
}

function infiniteSegment(
  a: [number, number],
  b: [number, number],
  bounds: PixelBounds,
  extra: Partial<Segment> = {},
): Segment[] {
  const c = clipLine(a[0], a[1], b[0], b[1], bounds);
  return c ? [{ type: "segment", ...c, ...extra }] : [];
}

/**
 * Second line of a channel: the base line shifted so it passes through p3.
 * The offset is taken in DATA space (price at p3's bar), so the pair stays
 * a true price channel under any zoom; a vertical base shifts along time.
 */
function parallelAnchors(
  p1: DrawPoint,
  p2: DrawPoint,
  p3: DrawPoint,
): [DrawPoint, DrawPoint] {
  const run = p2.index - p1.index;
  if (run === 0) {
    const shift = p3.index - p1.index;
    return [
      { index: p1.index + shift, price: p1.price },
      { index: p2.index + shift, price: p2.price },
    ];
  }
  const slope = (p2.price - p1.price) / run;
  const offset = p3.price - (p1.price + slope * (p3.index - p1.index));
  return [
    { index: p1.index, price: p1.price + offset },
    { index: p2.index, price: p2.price + offset },
  ];
}

/**
 * Everything a drawing paints, in pixel space. `toX` / `toY` are the live
 * axis mappers (price-mode aware). Unmappable anchors (e.g. a non-positive
 * price in log mode) yield no shapes — nothing is drawn rather than a lie.
 */
export function drawingShapes(
  d: Drawing,
  toX: (index: number) => number,
  toY: (price: number) => number,
  bounds: PixelBounds = UNBOUNDED,
): DrawingShape[] {
  if (!d) return [];
  const px = (p: DrawPoint | undefined): [number, number] | null => {
    if (!isFinitePoint(p)) return null;
    const x = toX(p.index);
    const y = toY(p.price);
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
  };

  if (d.kind === "hline") {
    if (typeof d.price !== "number" || !Number.isFinite(d.price)) return [];
    const y = toY(d.price);
    if (!Number.isFinite(y)) return [];
    return [
      { type: "segment", x1: bounds.left, y1: y, x2: bounds.right, y2: y, dashed: true },
    ];
  }

  const a = px(d.p1);
  if (!a) return [];

  if (d.kind === "vline") {
    return [
      {
        type: "segment",
        x1: a[0],
        y1: bounds.top,
        x2: a[0],
        y2: bounds.bottom,
        dashed: true,
      },
    ];
  }
  if (d.kind === "hray") {
    return [
      { type: "segment", x1: a[0], y1: a[1], x2: Math.max(a[0], bounds.right), y2: a[1] },
    ];
  }
  if (d.kind === "note") {
    const text = d.text || "Note";
    return [
      { type: "marker", x: a[0], y: a[1] },
      { type: "segment", x1: a[0], y1: a[1], x2: a[0], y2: a[1] - 26, weight: "minor" },
      { type: "label", x: a[0], y: a[1] - 34, text, align: "center", boxed: true },
    ];
  }
  if (d.kind === "tag") {
    const out: DrawingShape[] = [
      { type: "marker", x: a[0], y: a[1] },
      {
        type: "segment",
        x1: a[0],
        y1: a[1],
        x2: Math.max(a[0], bounds.right),
        y2: a[1],
        dashed: true,
        weight: "minor",
      },
    ];
    if (d.text)
      out.push({ type: "label", x: a[0] + 8, y: a[1] - 9, text: d.text, align: "left" });
    return out;
  }

  const b = px(d.p2);
  if (!b) return [];

  switch (d.kind) {
    case "trend":
      return [{ type: "segment", x1: a[0], y1: a[1], x2: b[0], y2: b[1] }];
    case "hsegment":
      return [{ type: "segment", x1: a[0], y1: a[1], x2: b[0], y2: a[1] }];
    case "ray": {
      const c = clipLine(a[0], a[1], b[0], b[1], bounds, true);
      return c ? [{ type: "segment", ...c }] : [];
    }
    case "line":
      return infiniteSegment(a, b, bounds);
    case "rect":
      return [
        {
          type: "polygon",
          points: [
            [a[0], a[1]],
            [b[0], a[1]],
            [b[0], b[1]],
            [a[0], b[1]],
          ],
        },
      ];
    case "circle": {
      const r = Math.hypot(b[0] - a[0], b[1] - a[1]);
      return r > 0 ? [{ type: "circle", cx: a[0], cy: a[1], r }] : [];
    }
    case "fib": {
      const p1 = d.p1 as DrawPoint;
      const p2 = d.p2 as DrawPoint;
      const loX = Math.min(a[0], b[0]);
      const hiX = Math.max(a[0], b[0]);
      const out: DrawingShape[] = [];
      for (const { ratio, price } of fibLevels(p1.price, p2.price)) {
        const y = toY(price);
        if (!Number.isFinite(y)) continue;
        out.push({
          type: "segment",
          x1: loX,
          y1: y,
          x2: hiX,
          y2: y,
          weight: ratio === 0 || ratio === 1 ? "main" : "minor",
        });
        out.push({
          type: "label",
          x: hiX + 4,
          y,
          text: `${(ratio * 100).toFixed(1)}% ${formatLevel(price)}`,
          align: "left",
        });
      }
      return out;
    }
    default:
      break;
  }

  const c = px(d.p3);
  if (!c) return [];

  if (d.kind === "triangle") {
    return [{ type: "polygon", points: [a, b, c] }];
  }
  if (d.kind === "parallel" || d.kind === "channel") {
    const [q1, q2] = parallelAnchors(
      d.p1 as DrawPoint,
      d.p2 as DrawPoint,
      d.p3 as DrawPoint,
    );
    const a2 = px(q1);
    const b2 = px(q2);
    const out: DrawingShape[] = [...infiniteSegment(a, b, bounds)];
    if (a2 && b2) {
      out.push(...infiniteSegment(a2, b2, bounds));
      if (d.kind === "channel") {
        out.push(
          ...infiniteSegment(
            [(a[0] + a2[0]) / 2, (a[1] + a2[1]) / 2],
            [(b[0] + b2[0]) / 2, (b[1] + b2[1]) / 2],
            bounds,
            { dashed: true, weight: "minor" },
          ),
        );
      }
    }
    return out;
  }
  return [];
}

function formatLevel(v: number): string {
  const abs = Math.abs(v);
  const digits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
  return v.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  });
}

/** Anchor handles in pixel space, in gesture order (1-based ids = index + 1). */
export function drawingHandles(
  d: Drawing,
  toX: (index: number) => number,
  toY: (price: number) => number,
): [number, number][] {
  const out: [number, number][] = [];
  for (const p of drawingPoints(d)) {
    const x = toX(p.index);
    const y = toY(d.kind === "hsegment" && d.p1 ? d.p1.price : p.price);
    if (Number.isFinite(x) && Number.isFinite(y)) out.push([x, y]);
  }
  return out;
}

function distanceToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * Pixel-space hit test. `toX`/`toY` are the live axis mappers (price mode
 * aware — callers pass the same mapper the renderer painted with), so the
 * hit region always matches what is on screen. Outlines are tested (a click
 * INSIDE a rectangle still pans the chart), horizontal lines span the plot.
 */
export function hitTestDrawing(
  drawing: Drawing,
  x: number,
  y: number,
  toX: (index: number) => number,
  toY: (price: number) => number,
  tolerancePx: number,
  bounds: PixelBounds = UNBOUNDED,
): boolean {
  if (!drawing || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  const tol = Number.isFinite(tolerancePx) && tolerancePx > 0 ? tolerancePx : 0;
  for (const shape of drawingShapes(drawing, toX, toY, bounds)) {
    if (shape.type === "segment") {
      if (distanceToSegment(x, y, shape.x1, shape.y1, shape.x2, shape.y2) <= tol)
        return true;
    } else if (shape.type === "polygon") {
      const pts = shape.points;
      for (let i = 0; i < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[(i + 1) % pts.length];
        if (distanceToSegment(x, y, x1, y1, x2, y2) <= tol) return true;
      }
    } else if (shape.type === "circle") {
      if (Math.abs(Math.hypot(x - shape.cx, y - shape.cy) - shape.r) <= tol) return true;
    } else if (shape.type === "marker") {
      if (Math.hypot(x - shape.x, y - shape.y) <= tol + 3) return true;
    }
  }
  return false;
}

/** 1-based id of the anchor handle under the pointer, or 0 when none is. */
export function hitTestHandle(
  drawing: Drawing,
  x: number,
  y: number,
  toX: (index: number) => number,
  toY: (price: number) => number,
  tolerancePx: number,
): 0 | 1 | 2 | 3 {
  const handles = drawingHandles(drawing, toX, toY);
  for (let i = 0; i < handles.length && i < 3; i++) {
    if (Math.hypot(x - handles[i][0], y - handles[i][1]) <= tolerancePx) {
      return (i + 1) as 1 | 2 | 3;
    }
  }
  return 0;
}

/* ── time anchoring ─────────────────────────────────────────────────── */

/**
 * Anchors are DRAWN by bar index but they BELONG to a moment in time. A bar
 * index only means something against one particular array of bars: the
 * newest-300 window slides as bars print, a reload fetches a different
 * window, older pages are spliced in front, and another timeframe has a
 * different bar for the same instant. A drawing remembered by index alone
 * therefore wandered a few bars every time the chart was reopened.
 *
 * So every anchor also carries `t`, the timestamp it sits on. `t` is the
 * truth; `index` is its projection onto the bars currently loaded:
 *
 *   - `stampPoints` / `stampDrawing` write `t` when the user places or
 *     moves an anchor;
 *   - `reindexDrawings` recomputes `index` from `t` whenever the bars
 *     change (reload, paging, new timeframe).
 *
 * Positions between bars are interpolated; positions outside the loaded
 * range are extrapolated with the typical bar spacing, so an anchor left of
 * the oldest loaded bar lands where that bar will be once it is paged in.
 */

/** The only part of a bar these helpers need. */
export interface TimedBar {
  t: number;
}

/** Typical spacing between consecutive bars (median of the newest gaps); 0 when unknown. */
export function barSpacingMs(bars: readonly TimedBar[]): number {
  const gaps: number[] = [];
  for (let i = bars.length - 1; i > 0 && gaps.length < 64; i--) {
    const gap = bars[i].t - bars[i - 1].t;
    if (Number.isFinite(gap) && gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return 0;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

/** Timestamp of a (possibly fractional, possibly out-of-range) bar index. */
export function indexToTime(bars: readonly TimedBar[], index: number): number | null {
  const n = bars.length;
  if (n === 0 || !Number.isFinite(index)) return null;
  const last = n - 1;
  if (index <= 0 || index >= last) {
    const edge = index <= 0 ? 0 : last;
    if (index === edge) return bars[edge].t;
    const spacing = barSpacingMs(bars);
    return spacing > 0 ? bars[edge].t + (index - edge) * spacing : null;
  }
  const i = Math.floor(index);
  return bars[i].t + (index - i) * (bars[i + 1].t - bars[i].t);
}

/** Bar index (fractional) of a timestamp against the loaded bars. */
export function timeToIndex(bars: readonly TimedBar[], t: number): number | null {
  const n = bars.length;
  if (n === 0 || !Number.isFinite(t)) return null;
  const last = n - 1;
  if (t <= bars[0].t || t >= bars[last].t) {
    const edge = t <= bars[0].t ? 0 : last;
    if (t === bars[edge].t) return edge;
    const spacing = barSpacingMs(bars);
    return spacing > 0 ? edge + (t - bars[edge].t) / spacing : null;
  }
  /* binary search: the last bar that opens at or before t */
  let lo = 0;
  let hi = last;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  const gap = bars[lo + 1].t - bars[lo].t;
  return gap > 0 ? lo + (t - bars[lo].t) / gap : lo;
}

function stampPoint(p: DrawPoint, bars: readonly TimedBar[]): DrawPoint {
  const t = indexToTime(bars, p.index);
  return t === null
    ? { index: p.index, price: p.price }
    : { index: p.index, price: p.price, t };
}

/** Anchors about to become a drawing: give each the time it sits on. */
export function stampPoints(points: DrawPoint[], bars: readonly TimedBar[]): DrawPoint[] {
  return points.map((p) => (isFinitePoint(p) ? stampPoint(p, bars) : p));
}

/** Re-derive every anchor's time from its index — after the user moved it. */
export function stampDrawing(d: Drawing, bars: readonly TimedBar[]): Drawing {
  if (bars.length === 0) return d;
  const out: Drawing = { ...d };
  if (isFinitePoint(d.p1)) out.p1 = stampPoint(d.p1, bars);
  if (isFinitePoint(d.p2)) out.p2 = stampPoint(d.p2, bars);
  if (isFinitePoint(d.p3)) out.p3 = stampPoint(d.p3, bars);
  return out;
}

/** Index differences below this are float noise, not a move. */
const INDEX_EPSILON = 1e-6;

function reindexPoint(
  p: DrawPoint | undefined,
  bars: readonly TimedBar[],
): DrawPoint | undefined {
  if (!isFinitePoint(p)) return p;
  if (typeof p.t !== "number" || !Number.isFinite(p.t)) {
    /* Saved before anchors carried a time: adopt the time it sits on now. */
    const stamped = stampPoint(p, bars);
    return stamped.t === undefined ? p : stamped;
  }
  const index = timeToIndex(bars, p.t);
  if (index === null || Math.abs(index - p.index) <= INDEX_EPSILON) return p;
  return { index, price: p.price, t: p.t };
}

/**
 * Project every drawing onto `bars`. Returns the SAME array when nothing
 * moved, so calling it on every bar update costs no re-render.
 */
export function reindexDrawings(list: Drawing[], bars: readonly TimedBar[]): Drawing[] {
  if (bars.length === 0 || list.length === 0) return list;
  let changed = false;
  const out = list.map((d) => {
    const p1 = reindexPoint(d.p1, bars);
    const p2 = reindexPoint(d.p2, bars);
    const p3 = reindexPoint(d.p3, bars);
    if (p1 === d.p1 && p2 === d.p2 && p3 === d.p3) return d;
    changed = true;
    const next: Drawing = { ...d };
    if (p1) next.p1 = p1;
    if (p2) next.p2 = p2;
    if (p3) next.p3 = p3;
    return next;
  });
  return changed ? out : list;
}

/**
 * Bars were spliced in front of the series: every index moves by `added`,
 * the anchors' times do not. (Keeps drawings still on the very frame the
 * page lands; `reindexDrawings` then finds nothing left to correct.)
 */
export function shiftDrawingIndices(d: Drawing, added: number): Drawing {
  if (!added || !Number.isFinite(added)) return d;
  const move = (p: DrawPoint | undefined): DrawPoint | undefined =>
    isFinitePoint(p) ? { ...p, index: p.index + added } : p;
  const out: Drawing = { ...d };
  if (d.p1) out.p1 = move(d.p1);
  if (d.p2) out.p2 = move(d.p2);
  if (d.p3) out.p3 = move(d.p3);
  return out;
}
