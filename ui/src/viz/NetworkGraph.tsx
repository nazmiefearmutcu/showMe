/**
 * showMe viz kit — relationship map: holders, peers, officers, supply chain.
 *
 * Nodes are laid out by a deterministic force simulation (force.ts) in a fixed
 * world space, then fitted to the canvas. Interaction: drag a node to move and
 * pin it, drag the background to pan, wheel to zoom, double-click the
 * background to reset the view. Hover highlights a node and its neighbours.
 * Labels are placed greedily and never overlap. CSV exports the edge list.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { setFont } from "./axes";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { formatCompact } from "./format";
import {
  DEFAULT_VIEW,
  boundsOf,
  clampZoom,
  isSettled,
  layout,
  nodeAt,
  projection,
  step,
  toScreen,
  toWorld,
  type Bounds,
  type ForceSim,
  type ViewState,
} from "./force";
import { seriesColor, useVizTheme, withAlpha, type VizTheme } from "./theme";
import { useCanvas, localPoint, type CanvasSize } from "./useCanvas";
import { VizEmpty, VizFrame, VizTooltip, type LegendItem } from "./VizFrame";
import "./NetworkGraph.css";

export interface NetworkNode {
  id: string;
  label: string;
  type: string;
  weight?: number;
  sublabel?: string;
}

export interface NetworkEdge {
  source: string;
  target: string;
  weight?: number;
  label?: string;
  type?: string;
}

export interface NetworkGraphProps {
  nodes: NetworkNode[];
  edges: NetworkEdge[];
  /** Colour per node type; missing types take the theme's series colours. */
  typeColors?: Record<string, string>;
  /** Node pinned at the centre of the map (the company or fund in focus). */
  centerId?: string;
  onSelect?: (id: string) => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  controls?: ReactNode;
  height?: number;
  fill?: boolean;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  /** Enables CSV (edge list) and PNG export; the value names the files. */
  exportName?: string;
  emptyText?: string;
  testId?: string;
}

/** Fixed layout space; the canvas fits it regardless of pixel size. */
const WORLD = { width: 1000, height: 700 };
const SETTLE_FRAMES = 60;
const SETTLE_MS = 1000;
const REHEAT_ALPHA = 0.25;
const CLICK_SLOP_PX = 4;
const HIT_SLOP_PX = 4;
const WHEEL_SENSITIVITY = 0.0015;
const TAU = Math.PI * 2;
const EDGE_MIN_PX = 0.8;
const EDGE_RANGE_PX = 2.4;
const LABEL_MAX_CHARS = 22;
const LABEL_OTHERS = 18;
const LABEL_H = 14;
const NODE_ALPHA_ACTIVE = 0.85;
const NODE_ALPHA_DIM = 0.15;
/** Arrow keys and the direction each one steps through the nodes. */
const ARROW_STEP: Record<string, number> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

interface GraphModel {
  sim: ForceSim;
  bounds: Bounds;
  neighbours: Set<number>[];
  degree: number[];
  /** Node indices, heaviest first (label priority). */
  heavy: number[];
}

interface NodeMeta {
  label: string;
  type: string;
  sublabel?: string;
  weight: number;
}

interface LinkMeta {
  color?: string;
  label?: string;
}

interface DragState {
  mode: "node" | "pan";
  index: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
}

interface TipState {
  index: number;
  x: number;
  y: number;
}

/** Layout depends on structure only (ids, weights, endpoints, order, centre). */
function structureKey(
  nodes: readonly NetworkNode[],
  edges: readonly NetworkEdge[],
  centerId?: string,
): string {
  const n = nodes.map((x) => `${x.id}\u0001${x.weight ?? ""}`).join("\u0002");
  const e = edges.map((x) => `${x.source}\u0001${x.target}\u0001${x.weight ?? ""}`).join("\u0002");
  return `${centerId ?? ""}\u0003${n}\u0003${e}`;
}

function buildModel(
  nodes: readonly NetworkNode[],
  edges: readonly NetworkEdge[],
  centerId?: string,
): GraphModel {
  const sim = layout(nodes, edges, { ...WORLD, centerId });
  const n = sim.nodes.length;
  const neighbours = Array.from({ length: n }, () => new Set<number>());
  const degree = new Array<number>(n).fill(0);
  for (const l of sim.links) {
    neighbours[l.source].add(l.target);
    neighbours[l.target].add(l.source);
    degree[l.source] += 1;
    degree[l.target] += 1;
  }
  const heavy = sim.nodes.map((_, i) => i).sort((a, b) => sim.nodes[b].weight - sim.nodes[a].weight || a - b);
  return { sim, bounds: boundsOf(sim.nodes), neighbours, degree, heavy };
}

function buildMeta(
  nodes: readonly NetworkNode[],
  simNodes: readonly { id: string; weight: number }[],
): NodeMeta[] {
  const byId = new Map<string, NetworkNode>();
  for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  return simNodes.map((sn) => {
    const m = byId.get(sn.id);
    return {
      label: m?.label || sn.id,
      type: m?.type || "node",
      sublabel: m?.sublabel,
      weight: sn.weight,
    };
  });
}

interface Rect4 {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function overlaps(a: Rect4, b: Rect4): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function truncateLabel(text: string): string {
  return text.length > LABEL_MAX_CHARS ? `${text.slice(0, LABEL_MAX_CHARS - 1)}…` : text;
}

function ring(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
  width: number,
): void {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

interface PaintState {
  theme: VizTheme;
  model: GraphModel;
  meta: NodeMeta[];
  links: LinkMeta[];
  nodeColor: (i: number) => string;
  view: ViewState;
  hover: number;
}

function paintNetwork(ctx: CanvasRenderingContext2D, size: CanvasSize, s: PaintState): void {
  const { theme, model } = s;
  const { nodes, links, centerIndex } = model.sim;
  const proj = projection(model.bounds, size, s.view);
  const pts = nodes.map((nd) => toScreen(proj, nd.x, nd.y));
  const h = s.hover >= 0 && s.hover < nodes.length ? s.hover : -1;
  const nb = h >= 0 ? model.neighbours[h] : undefined;
  const isActive = (i: number) => h < 0 || i === h || (nb?.has(i) ?? false);

  ctx.lineCap = "round";
  links.forEach((l, li) => {
    const a = pts[l.source];
    const b = pts[l.target];
    const touches = h >= 0 && (l.source === h || l.target === h);
    const both = h >= 0 && isActive(l.source) && isActive(l.target);
    const base = s.links[li]?.color ?? theme.text;
    const alpha = touches ? 0.9 : both ? 0.25 : h >= 0 ? 0.05 : 0.35;
    ctx.strokeStyle = touches ? withAlpha(theme.accent, alpha) : withAlpha(base, alpha);
    ctx.lineWidth = EDGE_MIN_PX + EDGE_RANGE_PX * l.weight + (touches ? 0.6 : 0);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  });

  nodes.forEach((nd, i) => {
    const p = pts[i];
    ctx.beginPath();
    ctx.arc(p.x, p.y, nd.radius, 0, TAU);
    ctx.fillStyle = withAlpha(s.nodeColor(i), isActive(i) ? NODE_ALPHA_ACTIVE : NODE_ALPHA_DIM);
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = withAlpha(theme.bg, 0.8);
    ctx.stroke();
    if (i === centerIndex) ring(ctx, p.x, p.y, nd.radius + 3, theme.accent, 1.5);
    if (i === h) ring(ctx, p.x, p.y, nd.radius + 4.5, theme.text, 1.5);
  });

  // Labels: centre, hovered node, its neighbours, then the heaviest nodes.
  // Greedy placement: a label is skipped when it would overlap one already placed.
  setFont(ctx, theme, 11, false);
  ctx.textBaseline = "middle";
  const placed: Rect4[] = [];
  const candidates: number[] = [];
  const seen = new Set<number>();
  const take = (i: number) => {
    if (i >= 0 && i < nodes.length && !seen.has(i)) {
      seen.add(i);
      candidates.push(i);
    }
  };
  take(centerIndex);
  take(h);
  if (nb) [...nb].sort((a, b) => a - b).forEach(take);
  let extra = 0;
  for (const i of model.heavy) {
    if (extra >= LABEL_OTHERS) break;
    if (seen.has(i)) continue;
    take(i);
    extra += 1;
  }
  for (const i of candidates) {
    const p = pts[i];
    const r = nodes[i].radius;
    const text = truncateLabel(s.meta[i]?.label ?? nodes[i].id);
    const tw = ctx.measureText(text).width;
    const rightX = p.x + r + 5;
    const x = rightX + tw + 2 <= size.width ? rightX : p.x - r - 5 - tw;
    const rect: Rect4 = { x0: x - 2, y0: p.y - LABEL_H / 2, x1: x + tw + 2, y1: p.y + LABEL_H / 2 };
    if (rect.x0 < 0 || rect.x1 > size.width || rect.y0 < 0 || rect.y1 > size.height) continue;
    if (placed.some((q) => overlaps(q, rect))) continue;
    placed.push(rect);
    ctx.textAlign = "left";
    ctx.fillStyle = isActive(i) ? theme.text : theme.textMute;
    ctx.fillText(text, x, p.y);
  }

  // Edge labels appear only for the hovered node's edges.
  if (h >= 0) {
    links.forEach((l, li) => {
      const label = s.links[li]?.label;
      if (!label || !(l.source === h || l.target === h)) return;
      const a = pts[l.source];
      const b = pts[l.target];
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const text = truncateLabel(label);
      const tw = ctx.measureText(text).width;
      const half = tw / 2 + 3;
      const rect: Rect4 = { x0: mx - half, y0: my - LABEL_H / 2, x1: mx + half, y1: my + LABEL_H / 2 };
      if (placed.some((q) => overlaps(q, rect))) return;
      placed.push(rect);
      ctx.fillStyle = withAlpha(theme.bg, 0.85);
      ctx.fillRect(rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
      ctx.textAlign = "center";
      ctx.fillStyle = theme.textMute;
      ctx.fillText(text, mx, my);
    });
  }
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

export function NetworkGraph({
  nodes,
  edges,
  typeColors,
  centerId,
  onSelect,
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
}: NetworkGraphProps) {
  const theme = useVizTheme();

  // Layout is rebuilt only when the structure changes; a parent re-rendering
  // with equal data keeps the same positions, including user-pinned nodes.
  const structure = structureKey(nodes, edges, centerId);
  const modelRef = useRef<{ key: string; model: GraphModel } | null>(null);
  let cached = modelRef.current;
  if (cached === null || cached.key !== structure) {
    cached = { key: structure, model: buildModel(nodes, edges, centerId) };
    modelRef.current = cached;
  }
  const model = cached.model;

  const meta = useMemo(() => buildMeta(nodes, model.sim.nodes), [nodes, model]);
  const types = useMemo(() => {
    const seen = new Set<string>();
    for (const n of nodes) seen.add(n.type);
    return Array.from(seen);
  }, [nodes]);
  const colorOf = useCallback(
    (type: string) => typeColors?.[type] ?? seriesColor(theme, Math.max(0, types.indexOf(type))),
    [typeColors, theme, types],
  );
  const linkMeta = useMemo<LinkMeta[]>(
    () =>
      model.sim.links.map((l) => {
        const e = edges[l.index];
        const color = e?.type ? typeColors?.[e.type] : undefined;
        return { color, label: e?.label };
      }),
    [model, edges, typeColors],
  );

  const viewRef = useRef<ViewState>(DEFAULT_VIEW);
  const hoverRef = useRef(-1);
  const dragRef = useRef<DragState | null>(null);
  const kickRef = useRef<() => void>(() => undefined);
  const [tip, setTip] = useState<TipState | null>(null);

  const paint = (ctx: CanvasRenderingContext2D, size: CanvasSize) => {
    paintNetwork(ctx, size, {
      theme,
      model,
      meta,
      links: linkMeta,
      nodeColor: (i) => colorOf(meta[i]?.type ?? "node"),
      view: viewRef.current,
      hover: hoverRef.current,
    });
  };
  const { hostRef, canvasRef, size, repaint } = useCanvas(paint, [model, meta, linkMeta, colorOf, theme]);

  // Live values for native and pointer handlers, so they never see stale props.
  const liveRef = useRef({ model, size, onSelect, edges });
  liveRef.current = { model, size, onSelect, edges };

  // A relayout renumbers the nodes, so any hover index from the old layout is stale.
  useEffect(() => {
    hoverRef.current = -1;
    setTip(null);
  }, [model]);

  const refreshTip = useCallback(() => {
    const { model: m, size: sz } = liveRef.current;
    const idx = hoverRef.current;
    if (idx < 0 || idx >= m.sim.nodes.length) {
      setTip(null);
      return;
    }
    const proj = projection(m.bounds, sz, viewRef.current);
    const node = m.sim.nodes[idx];
    const s = toScreen(proj, node.x, node.y);
    setTip({ index: idx, x: s.x, y: s.y });
  }, []);

  const redraw = useCallback(() => {
    refreshTip();
    repaint();
  }, [refreshTip, repaint]);

  // Short settle after each (re)layout or drag: at most ~1 s, stops when the
  // energy is low. No endless animation.
  useEffect(() => {
    let frame: number | null = null;
    let frames = 0;
    let started = 0;
    const tick = () => {
      frame = null;
      const energy = step(model.sim);
      frames += 1;
      repaint();
      const keepGoing =
        !isSettled(model.sim, energy) && frames < SETTLE_FRAMES && now() - started < SETTLE_MS;
      if (keepGoing) frame = requestAnimationFrame(tick);
    };
    const kick = () => {
      if (frame !== null || typeof requestAnimationFrame !== "function") return;
      frames = 0;
      started = now();
      frame = requestAnimationFrame(tick);
    };
    kickRef.current = kick;
    kick();
    return () => {
      kickRef.current = () => undefined;
      if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      frame = null;
    };
  }, [model, repaint]);

  // Wheel zoom needs a non-passive listener so the page does not scroll.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { size: sz } = liveRef.current;
      const p = localPoint(e, host);
      const v = viewRef.current;
      const zoom = clampZoom(v.zoom * Math.exp(-e.deltaY * WHEEL_SENSITIVITY));
      const ratio = zoom / v.zoom;
      const cx = sz.width / 2;
      const cy = sz.height / 2;
      const rx = p.x - cx;
      const ry = p.y - cy;
      viewRef.current = {
        zoom,
        panX: rx - (rx - v.panX) * ratio,
        panY: ry - (ry - v.panY) * ratio,
      };
      redraw();
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [hostRef, redraw]);

  const worldAt = (e: { clientX: number; clientY: number }, host: Element) => {
    const { model: m, size: sz } = liveRef.current;
    const p = localPoint(e, host);
    const proj = projection(m.bounds, sz, viewRef.current);
    return { p, proj, w: toWorld(proj, p.x, p.y), model: m };
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const host = e.currentTarget;
    const { p, proj, w, model: m } = worldAt(e, host);
    const idx = nodeAt(m.sim.nodes, w.x, w.y, HIT_SLOP_PX / proj.k);
    const onNode = idx >= 0 && idx !== m.sim.centerIndex;
    dragRef.current = {
      mode: onNode ? "node" : "pan",
      index: onNode ? idx : -1,
      startX: p.x,
      startY: p.y,
      lastX: p.x,
      lastY: p.y,
      moved: false,
    };
    if (typeof host.setPointerCapture === "function") host.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const host = e.currentTarget;
    const { p, proj, w, model: m } = worldAt(e, host);
    const drag = dragRef.current;
    if (drag) {
      if (!drag.moved && Math.hypot(p.x - drag.startX, p.y - drag.startY) <= CLICK_SLOP_PX) return;
      drag.moved = true;
      if (drag.mode === "pan") {
        viewRef.current = {
          ...viewRef.current,
          panX: viewRef.current.panX + (p.x - drag.lastX),
          panY: viewRef.current.panY + (p.y - drag.lastY),
        };
      } else {
        const node = m.sim.nodes[drag.index];
        if (node) {
          node.x = w.x;
          node.y = w.y;
          node.vx = 0;
          node.vy = 0;
          node.fixed = true;
          m.sim.alpha = Math.max(m.sim.alpha, REHEAT_ALPHA);
          kickRef.current();
        }
      }
      drag.lastX = p.x;
      drag.lastY = p.y;
      redraw();
      return;
    }
    const idx = nodeAt(m.sim.nodes, w.x, w.y, HIT_SLOP_PX / proj.k);
    if (idx !== hoverRef.current) {
      hoverRef.current = idx;
      redraw();
    }
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const host = e.currentTarget;
    const drag = dragRef.current;
    dragRef.current = null;
    if (typeof host.releasePointerCapture === "function") {
      try {
        host.releasePointerCapture(e.pointerId);
      } catch {
        // The capture was already released by the browser.
      }
    }
    if (drag && drag.mode === "node" && !drag.moved) {
      const { model: m, onSelect: select } = liveRef.current;
      const node = m.sim.nodes[drag.index];
      if (node) select?.(node.id);
    }
  };

  const onPointerLeave = () => {
    if (dragRef.current) return;
    if (hoverRef.current !== -1) {
      hoverRef.current = -1;
      redraw();
    }
  };

  const onDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    const { proj, w, model: m } = worldAt(e, e.currentTarget);
    if (nodeAt(m.sim.nodes, w.x, w.y, HIT_SLOP_PX / proj.k) >= 0) return;
    viewRef.current = DEFAULT_VIEW;
    redraw();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter") {
      const idx = hoverRef.current;
      const { model: m, onSelect: select } = liveRef.current;
      const node = idx >= 0 ? m.sim.nodes[idx] : undefined;
      if (node) {
        e.preventDefault();
        select?.(node.id);
      }
    } else if (e.key === "Escape") {
      hoverRef.current = -1;
      redraw();
    } else if (ARROW_STEP[e.key] !== undefined) {
      // Arrow keys walk the nodes heaviest first and hover the one reached, so Enter selects it.
      const m = liveRef.current.model;
      const count = m.heavy.length;
      if (count === 0) return;
      e.preventDefault();
      const cur = hoverRef.current;
      const pos = m.heavy.indexOf(cur);
      const dir = ARROW_STEP[e.key];
      const next = pos < 0 ? (dir > 0 ? 0 : count - 1) : (pos + dir + count) % count;
      hoverRef.current = m.heavy[next] ?? -1;
      redraw();
    } else if (e.key === "0") {
      viewRef.current = DEFAULT_VIEW;
      redraw();
    }
  };

  const counts = new Map<string, number>();
  for (const m of meta) counts.set(m.type, (counts.get(m.type) ?? 0) + 1);
  const legend: LegendItem[] = types.map((t) => ({
    id: t,
    label: t,
    color: colorOf(t),
    value: String(counts.get(t) ?? 0),
  }));

  const exportCsv = () => {
    if (!exportName) return;
    const { model: m, edges: es } = liveRef.current;
    const rows = m.sim.links.map((l) => {
      const e = es[l.index];
      return [e?.source ?? "", e?.target ?? "", e?.type ?? "", e?.weight ?? "", e?.label ?? ""];
    });
    downloadCsv(fileSlug(exportName), ["source", "target", "type", "weight", "label"], rows, {
      source,
      asOf,
      note: typeof note === "string" ? note : null,
    });
  };

  const hoverIdx = tip?.index ?? -1;
  const hoverNode = hoverIdx >= 0 ? model.sim.nodes[hoverIdx] : undefined;
  const hoverMeta = hoverIdx >= 0 ? meta[hoverIdx] : undefined;
  const tipRows =
    hoverNode && hoverMeta
      ? [
          { label: "Type", value: hoverMeta.type, color: colorOf(hoverMeta.type) },
          ...(hoverMeta.sublabel ? [{ label: "Detail", value: hoverMeta.sublabel }] : []),
          { label: "Weight", value: hoverMeta.weight > 0 ? formatCompact(hoverMeta.weight) : "—" },
          { label: "Links", value: String(model.degree[hoverIdx] ?? 0) },
        ]
      : [];

  const isEmpty = nodes.length === 0;
  const linkCount = model.sim.links.length;

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={controls}
      legend={legend.length > 0 ? legend : undefined}
      onExportCsv={exportName ? exportCsv : undefined}
      onExportPng={exportName ? () => downloadCanvasPng(canvasRef.current, fileSlug(exportName)) : undefined}
      source={source}
      asOf={asOf}
      note={note}
      height={height}
      fill={fill}
      testId={testId}
    >
      <div
        ref={hostRef}
        className="viz-host viz-graph"
        role="img"
        aria-label={`Relationship map: ${nodes.length} nodes, ${linkCount} links`}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerLeave}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
      >
        {isEmpty ? (
          <VizEmpty>{emptyText ?? "No nodes to map: the relationship data is empty."}</VizEmpty>
        ) : (
          <>
            <canvas ref={canvasRef} className="viz-canvas" />
            {tip && hoverNode && (
              <VizTooltip
                x={tip.x}
                y={tip.y}
                hostWidth={size.width}
                hostHeight={size.height}
                title={hoverMeta?.label}
                rows={tipRows}
              />
            )}
          </>
        )}
      </div>
    </VizFrame>
  );
}
