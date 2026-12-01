/**
 * Canvas geometry and view helpers for the Workflow Editor (pure, no React).
 *
 * World coordinates are the graph's node x/y. The viewport maps world to
 * screen as: screen = world * k + (tx, ty).
 */
import type { NodeDef, NodeInstance, PortSpec, WorkflowGraph } from "./types";
import type { NodeRunInfo, NodeState } from "./execute";

export const NODE_WIDTH = 184;
export const NODE_HEADER_HEIGHT = 26;
export const PORT_START_Y = 38;
export const PORT_GAP = 20;
export const NODE_MIN_HEIGHT = 56;
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 2.5;

export interface Viewport {
  tx: number;
  ty: number;
  k: number;
}

export const DEFAULT_VIEWPORT: Viewport = { tx: 0, ty: 0, k: 1 };

export interface Point {
  x: number;
  y: number;
}

export function nodeHeight(def: NodeDef | undefined): number {
  const ports = Math.max(def?.inputs.length ?? 0, def?.outputs.length ?? 0);
  return Math.max(NODE_MIN_HEIGHT, PORT_START_Y + ports * PORT_GAP + 10);
}

/** World position of a port's connector dot. Inputs sit on the left edge, outputs on the right. */
export function portPosition(
  node: Pick<NodeInstance, "x" | "y">,
  def: NodeDef | undefined,
  side: "in" | "out",
  portId: string,
): Point | null {
  const ports: readonly PortSpec[] =
    side === "in" ? (def?.inputs ?? []) : (def?.outputs ?? []);
  const index = ports.findIndex((port) => port.id === portId);
  if (index < 0) return null;
  return {
    x: side === "in" ? node.x : node.x + NODE_WIDTH,
    y: node.y + PORT_START_Y + index * PORT_GAP,
  };
}

/** Cubic path from an output dot to an input dot, bowing horizontally. */
export function edgePath(from: Point, to: Point): string {
  const span = Math.max(40, Math.abs(to.x - from.x) / 2);
  return `M ${from.x} ${from.y} C ${from.x + span} ${from.y}, ${to.x - span} ${to.y}, ${to.x} ${to.y}`;
}

export function screenToWorld(view: Viewport, sx: number, sy: number): Point {
  return { x: (sx - view.tx) / view.k, y: (sy - view.ty) / view.k };
}

export function clampZoom(k: number): number {
  if (!Number.isFinite(k)) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, k));
}

/** Zoom keeping the world point under the cursor fixed on screen. */
export function zoomAt(view: Viewport, sx: number, sy: number, factor: number): Viewport {
  const k = clampZoom(view.k * factor);
  const world = screenToWorld(view, sx, sy);
  return { k, tx: sx - world.x * k, ty: sy - world.y * k };
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** World bounds of all nodes, or null for an empty graph. */
export function graphBounds(
  graph: WorkflowGraph,
  defs: ReadonlyMap<string, NodeDef>,
): Bounds | null {
  if (graph.nodes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of graph.nodes) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + NODE_WIDTH);
    maxY = Math.max(maxY, node.y + nodeHeight(defs.get(node.kind)));
  }
  return { minX, minY, maxX, maxY };
}

/** Viewport that fits the given world bounds into a screen of width x height. */
export function fitViewport(
  bounds: Bounds | null,
  width: number,
  height: number,
  padding = 40,
): Viewport {
  if (!bounds || width <= 0 || height <= 0) return DEFAULT_VIEWPORT;
  const spanX = Math.max(1, bounds.maxX - bounds.minX);
  const spanY = Math.max(1, bounds.maxY - bounds.minY);
  const k = clampZoom(
    Math.min((width - padding * 2) / spanX, (height - padding * 2) / spanY, 1),
  );
  return {
    k,
    tx: padding - bounds.minX * k + (width - padding * 2 - spanX * k) / 2,
    ty: padding - bounds.minY * k + (height - padding * 2 - spanY * k) / 2,
  };
}

/** Palette entries grouped by their group label. Built-in logic groups come first. */
export interface PaletteGroup {
  group: string;
  defs: NodeDef[];
}

const GROUP_ORDER = ["Transform", "Logic", "Alerts", "Trading"];

export function groupPalette(defs: Iterable<NodeDef>, query: string): PaletteGroup[] {
  const needle = query.trim().toLowerCase();
  const byGroup = new Map<string, NodeDef[]>();
  for (const def of defs) {
    if (needle !== "") {
      const haystack =
        `${def.label} ${def.kind} ${def.group} ${def.description}`.toLowerCase();
      if (!haystack.includes(needle)) continue;
    }
    const list = byGroup.get(def.group) ?? [];
    list.push(def);
    byGroup.set(def.group, list);
  }
  const rank = (group: string): number => {
    const index = GROUP_ORDER.indexOf(group);
    return index >= 0 ? index : GROUP_ORDER.length;
  };
  return [...byGroup.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([group, list]) => ({
      group,
      defs: list.sort((a, b) => a.label.localeCompare(b.label)),
    }));
}

/** Short, bounded text preview of a node output. Gaps (null) are shown as gaps, never as zero. */
export function previewOutput(value: unknown, maxChars = 1200): string {
  if (value === undefined) return "no output yet";
  if (value === null) return "null (gap, no data)";
  if (Array.isArray(value)) {
    const head = value.slice(0, 5);
    const text = JSON.stringify(head, null, 2) ?? "[]";
    const suffix =
      value.length > head.length ? `\n... ${value.length - head.length} more rows` : "";
    return truncate(
      `${value.length} row${value.length === 1 ? "" : "s"}\n${text}${suffix}`,
      maxChars,
    );
  }
  const text = JSON.stringify(value, null, 2) ?? String(value);
  return truncate(text, maxChars);
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... truncated` : text;
}

export interface StateStyle {
  label: string;
  tone: "neutral" | "positive" | "negative" | "accent" | "warn" | "muted";
}

export function stateStyle(state: NodeState | undefined): StateStyle {
  switch (state) {
    case "running":
      return { label: "running", tone: "accent" };
    case "ok":
      return { label: "ok", tone: "positive" };
    case "error":
      return { label: "error", tone: "negative" };
    case "skipped":
      return { label: "skipped", tone: "warn" };
    default:
      return { label: "idle", tone: "muted" };
  }
}

/** Node ids that a run-from-node would re-run: the node and everything downstream of it. */
export function downstreamIds(graph: WorkflowGraph, nodeId: string): Set<string> {
  const out = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = out.get(edge.from) ?? [];
    list.push(edge.to);
    out.set(edge.from, list);
  }
  const seen = new Set<string>([nodeId]);
  const queue = [nodeId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const next of out.get(current) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

/** Outputs for run-from-node: every node's last known output, keyed by node id. */
export function cachedOutputsFrom(
  outputs: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  return { ...outputs };
}

export function runInfoOrIdle(
  nodes: Record<string, NodeRunInfo> | undefined,
  nodeId: string,
): NodeRunInfo {
  return (
    nodes?.[nodeId] ?? {
      state: "idle",
      reason: null,
      error: null,
      startedAt: null,
      endedAt: null,
    }
  );
}

/** Nearest input port within `radius` world units of a point, or null. */
export function nearestInputPort(
  graph: WorkflowGraph,
  defs: ReadonlyMap<string, NodeDef>,
  point: Point,
  radius: number,
): { node: string; port: string } | null {
  let best: { node: string; port: string } | null = null;
  let bestDistance = radius;
  for (const node of graph.nodes) {
    const def = defs.get(node.kind);
    for (const port of def?.inputs ?? []) {
      const at = portPosition(node, def, "in", port.id);
      if (!at) continue;
      const distance = Math.hypot(at.x - point.x, at.y - point.y);
      if (distance <= bestDistance) {
        bestDistance = distance;
        best = { node: node.id, port: port.id };
      }
    }
  }
  return best;
}
