/**
 * showMe viz kit — deterministic force-directed layout for relationship maps.
 *
 * Pure math, no DOM. Every node pair repels (charge), every edge is a spring
 * whose rest length shrinks as its weight grows, nodes are pulled gently to
 * the centre, overlapping nodes are pushed apart by their radii, and the
 * whole system cools geometrically. Initial placement comes from a PRNG
 * seeded by the node ids, so the same input always yields the same picture.
 */

export interface ForceNodeInput {
  id: string;
  weight?: number;
}

export interface ForceEdgeInput {
  source: string;
  target: string;
  weight?: number;
}

export interface ForceNode {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Drawn radius in layout units, driven by weight. */
  radius: number;
  /** Raw node weight (0 when absent). */
  weight: number;
  /** Pinned nodes do not move: the centre node and nodes the user dragged. */
  fixed: boolean;
}

export interface ForceLink {
  /** Index of the edge in the array the simulation was built from. */
  index: number;
  source: number;
  target: number;
  /** Rest length: heavier edges pull their ends closer. */
  length: number;
  /** Edge weight normalised to [0, 1] against the heaviest edge. */
  weight: number;
}

export interface ForceSim {
  nodes: ForceNode[];
  links: ForceLink[];
  width: number;
  height: number;
  /** Cooling factor applied to every force; decays toward zero. */
  alpha: number;
  /** Index of the pinned centre node, or -1. */
  centerIndex: number;
}

export interface ForceOptions {
  width: number;
  height: number;
  /** Synchronous settling steps (default 300). */
  iterations?: number;
  /** Node pinned at the centre of the layout area. */
  centerId?: string | null;
}

export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Pan and zoom relative to the fitted view; zoom 1 with no pan shows everything. */
export interface ViewState {
  zoom: number;
  panX: number;
  panY: number;
}

/** screen = world * k + (tx, ty) */
export interface Projection {
  k: number;
  tx: number;
  ty: number;
}

export const DEFAULT_VIEW: ViewState = { zoom: 1, panX: 0, panY: 0 };
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 8;
/** Breathing room (px) between the graph and the canvas edge when fitted. */
export const FIT_PAD = 48;
export const ALPHA_MIN = 0.001;
/** Energy below which a settling layout counts as still. */
export const ENERGY_EPS = 1e-4;
export const DEFAULT_ITERATIONS = 300;

const REPULSION = 2400;
const COLLIDE_PAD = 6;
const SPRING = 0.12;
const GRAVITY = 0.02;
const VELOCITY_DECAY = 0.6;
const ALPHA_DECAY = 0.0228;
const LINK_MIN_LENGTH = 60;
const LINK_LENGTH_RANGE = 120;
const NODE_MIN_RADIUS = 5;
const NODE_RADIUS_RANGE = 9;

/** FNV-1a hash of a string to an unsigned 32-bit seed. */
export function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Small seeded PRNG (mulberry32); returns values in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Positive finite weight, else the fallback. */
function positiveOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Weight as a share of the heaviest value, clamped to [0, 1]. */
export function weightRatio(value: number, max: number): number {
  if (!(max > 0) || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value / max));
}

/**
 * Build the simulation: unique nodes (first id wins), edges whose endpoints
 * exist and are not self-loops, positions seeded by id. A `centerId` that
 * matches no node is ignored.
 */
export function createSim(
  nodesIn: readonly ForceNodeInput[],
  edgesIn: readonly ForceEdgeInput[],
  opts: ForceOptions,
): ForceSim {
  const width = Number.isFinite(opts.width) ? Math.max(1, opts.width) : 1;
  const height = Number.isFinite(opts.height) ? Math.max(1, opts.height) : 1;
  const indexOf = new Map<string, number>();
  const unique: ForceNodeInput[] = [];
  for (const n of nodesIn) {
    if (indexOf.has(n.id)) continue;
    indexOf.set(n.id, unique.length);
    unique.push(n);
  }
  const weights = unique.map((n) => positiveOr(n.weight, 0));
  const maxWeight = weights.reduce((m, w) => Math.max(m, w), 0);
  const rng = mulberry32(hashSeed(unique.map((n) => n.id).join("\u0001")));
  const cx = width / 2;
  const cy = height / 2;
  const span = Math.min(width, height) / 2;
  const centerIndex = opts.centerId != null ? (indexOf.get(opts.centerId) ?? -1) : -1;

  const nodes: ForceNode[] = unique.map((n, i) => {
    const angle = rng() * Math.PI * 2;
    const r = (0.35 + 0.5 * rng()) * span;
    const share = maxWeight > 0 ? weights[i] / maxWeight : 0;
    const isCenter = i === centerIndex;
    return {
      id: n.id,
      x: isCenter ? cx : cx + Math.cos(angle) * r,
      y: isCenter ? cy : cy + Math.sin(angle) * r,
      vx: 0,
      vy: 0,
      radius: NODE_MIN_RADIUS + NODE_RADIUS_RANGE * Math.sqrt(share),
      weight: weights[i],
      fixed: isCenter,
    };
  });

  const valid: { index: number; s: number; t: number; w: number }[] = [];
  edgesIn.forEach((e, index) => {
    const s = indexOf.get(e.source);
    const t = indexOf.get(e.target);
    if (s === undefined || t === undefined || s === t) return;
    valid.push({ index, s, t, w: positiveOr(e.weight, 1) });
  });
  const maxEdge = valid.reduce((m, e) => Math.max(m, e.w), 0);
  const links: ForceLink[] = valid.map((e) => {
    const share = weightRatio(e.w, maxEdge);
    return {
      index: e.index,
      source: e.s,
      target: e.t,
      length: LINK_MIN_LENGTH + LINK_LENGTH_RANGE * (1 - share),
      weight: share,
    };
  });

  return { nodes, links, width, height, alpha: 1, centerIndex };
}

/**
 * One cooling step. Returns the kinetic energy after the step (sum of squared
 * velocities); near zero means the layout has settled.
 */
export function step(sim: ForceSim): number {
  const { nodes, links, width, height, alpha } = sim;
  const n = nodes.length;
  if (n === 0 || alpha <= 0) return 0;
  const cx = width / 2;
  const cy = height / 2;
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < n; j++) {
      const b = nodes[j];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let d2 = dx * dx + dy * dy;
      if (d2 < 1e-9) {
        // Coincident nodes: split them along a fixed, index-derived direction.
        const ang = (i * 0.618 + j * 0.382) * Math.PI * 2;
        dx = Math.cos(ang);
        dy = Math.sin(ang);
        d2 = 1;
      }
      const d = Math.sqrt(d2);
      const ux = dx / d;
      const uy = dy / d;
      const rep = (REPULSION * alpha) / Math.max(d2, 1);
      fx[i] -= ux * rep;
      fy[i] -= uy * rep;
      fx[j] += ux * rep;
      fy[j] += uy * rep;

      const minD = a.radius + b.radius + COLLIDE_PAD;
      if (d < minD) {
        const push = (minD - d) / 2;
        if (!a.fixed && !b.fixed) {
          a.x -= ux * push;
          a.y -= uy * push;
          b.x += ux * push;
          b.y += uy * push;
        } else if (!a.fixed) {
          a.x -= ux * push * 2;
          a.y -= uy * push * 2;
        } else if (!b.fixed) {
          b.x += ux * push * 2;
          b.y += uy * push * 2;
        }
      }
    }
  }

  for (const l of links) {
    const a = nodes[l.source];
    const b = nodes[l.target];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.max(Math.sqrt(dx * dx + dy * dy), 1e-6);
    const k = (d - l.length) * SPRING * alpha;
    const ux = (dx / d) * k;
    const uy = (dy / d) * k;
    fx[l.source] += ux;
    fy[l.source] += uy;
    fx[l.target] -= ux;
    fy[l.target] -= uy;
  }

  let energy = 0;
  for (let i = 0; i < n; i++) {
    const a = nodes[i];
    if (a.fixed) {
      a.vx = 0;
      a.vy = 0;
      continue;
    }
    fx[i] += (cx - a.x) * GRAVITY * alpha;
    fy[i] += (cy - a.y) * GRAVITY * alpha;
    a.vx = (a.vx + fx[i]) * VELOCITY_DECAY;
    a.vy = (a.vy + fy[i]) * VELOCITY_DECAY;
    a.x = Math.min(width - a.radius, Math.max(a.radius, a.x + a.vx));
    a.y = Math.min(height - a.radius, Math.max(a.radius, a.y + a.vy));
    energy += a.vx * a.vx + a.vy * a.vy;
  }
  sim.alpha = alpha * (1 - ALPHA_DECAY);
  return energy;
}

/** True when the simulation has cooled or its last step barely moved anything. */
export function isSettled(sim: ForceSim, energy: number): boolean {
  return sim.alpha < ALPHA_MIN || energy < ENERGY_EPS;
}

/** Create a simulation and run it synchronously for `iterations` steps. */
export function layout(
  nodes: readonly ForceNodeInput[],
  edges: readonly ForceEdgeInput[],
  opts: ForceOptions,
): ForceSim {
  const sim = createSim(nodes, edges, opts);
  const iterations = Math.max(0, Math.floor(opts.iterations ?? DEFAULT_ITERATIONS));
  for (let i = 0; i < iterations; i++) {
    const energy = step(sim);
    if (isSettled(sim, energy)) break;
  }
  return sim;
}

/** Index of the topmost node within `slop` layout units of (x, y), or -1. */
export function nodeAt(nodes: readonly ForceNode[], x: number, y: number, slop = 0): number {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    const r = n.radius + slop;
    const dx = n.x - x;
    const dy = n.y - y;
    if (dx * dx + dy * dy <= r * r) return i;
  }
  return -1;
}

/** Bounding box of node centres widened by their radii (empty input gives a unit box). */
export function boundsOf(nodes: readonly { x: number; y: number; radius: number }[]): Bounds {
  if (nodes.length === 0) return { x0: 0, y0: 0, x1: 1, y1: 1 };
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (const n of nodes) {
    x0 = Math.min(x0, n.x - n.radius);
    y0 = Math.min(y0, n.y - n.radius);
    x1 = Math.max(x1, n.x + n.radius);
    y1 = Math.max(y1, n.y + n.radius);
  }
  return { x0, y0, x1, y1 };
}

export function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
}

/**
 * Projection for a canvas of `size`: fit the bounds with padding, then apply
 * zoom about the canvas centre and the pan offset.
 */
export function projection(
  bounds: Bounds,
  size: { width: number; height: number },
  view: ViewState,
): Projection {
  const W = Math.max(1, size.width);
  const H = Math.max(1, size.height);
  const bw = Math.max(1, bounds.x1 - bounds.x0);
  const bh = Math.max(1, bounds.y1 - bounds.y0);
  const s = Math.max(0.05, Math.min((W - 2 * FIT_PAD) / bw, (H - 2 * FIT_PAD) / bh));
  const ox = (W - bw * s) / 2 - bounds.x0 * s;
  const oy = (H - bh * s) / 2 - bounds.y0 * s;
  const z = clampZoom(view.zoom);
  const cx = W / 2;
  const cy = H / 2;
  return {
    k: s * z,
    tx: cx * (1 - z) + ox * z + view.panX,
    ty: cy * (1 - z) + oy * z + view.panY,
  };
}

export function toWorld(p: Projection, sx: number, sy: number): { x: number; y: number } {
  return { x: (sx - p.tx) / p.k, y: (sy - p.ty) / p.k };
}

export function toScreen(p: Projection, x: number, y: number): { x: number; y: number } {
  return { x: x * p.k + p.tx, y: y * p.k + p.ty };
}
