/**
 * showMe viz kit — pure geometry and data prep for the surface views.
 *
 * One SurfaceData grid (z[iy][ix]) feeds the 3D surface, the heat grid, the
 * line chart and the table. Everything here is DOM-free: normalisation into a
 * unit cube, a rotate / tilt / zoom projection with light perspective, quads
 * that skip any cell touching a missing value, painter's ordering by depth,
 * Lambert shading from a fixed light, point-in-quad picking, axis ticks for the
 * box's three visible edges, and the CSV grid. Missing values stay missing:
 * nothing is coerced to zero.
 */
import { isFiniteNumber } from "./format";
import { extent, linearTicks, type Domain, type ValueScale } from "./ticks";
import { sequentialColor } from "./theme";

export interface SurfaceZFormat {
  /** Appended to z labels and tooltips ("%", "bp"). */
  suffix?: string;
  /** Multiply z before printing (100 for ratios shown as %). */
  multiplier?: number;
  /** Fixed decimals for z; derived from the tick step when omitted. */
  decimals?: number;
}

/** A surface grid: z[iy][ix] is the value at (x[ix], y[iy]); null marks a gap. */
export interface SurfaceData {
  x: number[];
  y: number[];
  z: (number | null)[][];
  xLabel: string;
  yLabel: string;
  zLabel: string;
  xTickLabels?: string[];
  yTickLabels?: string[];
  zFormat?: SurfaceZFormat;
}

export type ViewPreset = "iso" | "top" | "front" | "side";

/** Camera: azimuth turns the grid around the vertical axis, elevation tilts it, zoom scales it. */
export interface SurfaceCamera {
  azimuth: number;
  elevation: number;
  zoom: number;
}

export const VIEW_PRESETS: Record<ViewPreset, SurfaceCamera> = {
  iso: { azimuth: 0.55, elevation: 0.5, zoom: 1.25 },
  top: { azimuth: 0, elevation: 1.55, zoom: 1.25 },
  front: { azimuth: 0, elevation: 0.12, zoom: 1.25 },
  side: { azimuth: Math.PI / 2, elevation: 0.12, zoom: 1.25 },
};

export const ZOOM_MIN = 0.4;
export const ZOOM_MAX = 4;
export const ELEVATION_MIN = 0.05;
export const ELEVATION_MAX = 1.55;

/** Max quad count per axis before sampling; a 60 × 60 grid is drawn at full resolution. */
export const MAX_CELLS_PER_AXIS = 120;

const PERSPECTIVE = 0.15;
const AMBIENT = 0.55;

function clamp(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
}

function normalise3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

/* Fixed light from the upper left, in front of the viewer (view space: right, up, away). */
const LIGHT = normalise3(-0.4, 0.8, -0.45);

/** Keep a camera inside the ranges the controls allow; azimuth wraps into (-π, π]. */
export function clampCamera(cam: SurfaceCamera): SurfaceCamera {
  const tau = Math.PI * 2;
  const wrapped = ((((cam.azimuth + Math.PI) % tau) + tau) % tau) - Math.PI;
  return {
    azimuth: Number.isFinite(wrapped) ? wrapped : 0,
    elevation: clamp(cam.elevation, ELEVATION_MIN, ELEVATION_MAX),
    zoom: clamp(cam.zoom, ZOOM_MIN, ZOOM_MAX),
  };
}

/* ---------------------------------------------------------------- data checks */

function vertexOk(data: SurfaceData, iy: number, ix: number): boolean {
  const row = data.z[iy];
  const z: unknown = row ? row[ix] : null;
  return isFiniteNumber(z) && isFiniteNumber(data.x[ix]) && isFiniteNumber(data.y[iy]);
}

/** True when every vertex of the inclusive index rectangle holds finite x, y and z. */
function rectOk(data: SurfaceData, ia: number, ib: number, ja: number, jb: number): boolean {
  for (let iy = ia; iy <= ib; iy++) {
    for (let ix = ja; ix <= jb; ix++) {
      if (!vertexOk(data, iy, ix)) return false;
    }
  }
  return true;
}

/**
 * Number of 3D cells the surface will actually build: 2 × 2 blocks of the sampled
 * lattice (the same lattice buildQuads uses) whose vertices are all finite. Counting
 * on the full grid would promise cells that decimation then drops, leaving a blank view.
 */
export function usableCellCount(data: SurfaceData): number {
  const iys = sampleIndices(data.y.length);
  const ixs = sampleIndices(data.x.length);
  let n = 0;
  for (let a = 0; a + 1 < iys.length; a++) {
    for (let b = 0; b + 1 < ixs.length; b++) {
      if (rectOk(data, iys[a], iys[a + 1], ixs[b], ixs[b + 1])) n++;
    }
  }
  return n;
}

/** Shape and emptiness problems shared by every view, or null. */
export function gridProblem(data: SurfaceData): string | null {
  if (data.x.length === 0 || data.y.length === 0) return "No surface loaded: the grid has no x or y values.";
  if (data.z.length !== data.y.length || data.z.some((row) => row.length !== data.x.length)) {
    return "Grid shape mismatch: z needs one row per y value and one column per x value.";
  }
  return null;
}

/**
 * Why the flat views (heat, lines, table) have nothing to plot, or null. A single row
 * or a grid with no complete 2 × 2 block still has values to show, so only shape and
 * a total absence of finite values count here.
 */
export function viewProblem(data: SurfaceData): string | null {
  const shape = gridProblem(data);
  if (shape) return shape;
  return anyFiniteVertex(data) ? null : "No finite values to draw: every z value is missing.";
}

function anyFiniteVertex(data: SurfaceData): boolean {
  for (let iy = 0; iy < data.y.length; iy++) {
    for (let ix = 0; ix < data.x.length; ix++) {
      if (vertexOk(data, iy, ix)) return true;
    }
  }
  return false;
}

/** Why the 3D surface cannot be drawn at all, or null when it can. */
export function surfaceProblem(data: SurfaceData): string | null {
  const shape = gridProblem(data);
  if (shape) return shape;
  if (data.x.length < 2 || data.y.length < 2) return "A surface needs at least two x and two y values.";
  if (usableCellCount(data) === 0) {
    return "No complete cell: every 2 × 2 block of z contains a missing value.";
  }
  return null;
}

/* ------------------------------------------------------------------ model */

export interface SurfaceBounds {
  x: Domain;
  y: Domain;
  z: Domain;
}

/** Normalised grid. Vertex id = iy * cols + ix (row-major). */
export interface SurfaceModel {
  rows: number;
  cols: number;
  bounds: SurfaceBounds;
  /** 1 where x, y and z are all finite at that vertex; 0 otherwise. */
  valid: Uint8Array;
  /** Raw z per vertex (NaN where missing). */
  zv: Float64Array;
  /** Unit-cube coordinates: cx = x (right), cy = z (up), cz = y (depth). NaN where missing. */
  cx: Float64Array;
  cy: Float64Array;
  cz: Float64Array;
  /**
   * Colour domain. Equal to bounds.z unless a few extreme cells (deep-OTM
   * wings, a stale quote) would squash every other cell into one colour —
   * then the 2nd–98th percentile, with the clipped side(s) flagged so the
   * legend can say "≤ / ≥". Heights always use the true bounds.z.
   */
  colorZ: Domain;
  colorClipped: { low: boolean; high: boolean };
}

/** Outlier-robust colour domain for a set of finite values (exported for tests). */
export function robustColorDomain(values: readonly number[]): { domain: Domain; low: boolean; high: boolean } | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const min = v[0];
  const max = v[v.length - 1];
  if (v.length < 20) return { domain: { min, max }, low: false, high: false };
  const q = (p: number) => {
    const i = (v.length - 1) * p;
    const lo = Math.floor(i);
    const hi = Math.ceil(i);
    return v[lo] + (v[hi] - v[lo]) * (i - lo);
  };
  const p2 = q(0.02);
  const p98 = q(0.98);
  const core = p98 - p2;
  if (!(core > 0)) return { domain: { min, max }, low: false, high: false };
  const high = max - p98 > 0.5 * core;
  const low = p2 - min > 0.5 * core;
  return { domain: { min: low ? p2 : min, max: high ? p98 : max }, low, high };
}

/** Map a value onto [-1, 1]; a flat domain maps to 0 (centred). */
export function cubeCoord(v: number, d: Domain): number {
  const span = d.max - d.min;
  return span > 0 ? ((v - d.min) / span) * 2 - 1 : 0;
}

/** z values at vertices whose x and y are finite too: the only ones any view can show. */
function drawableZ(data: SurfaceData): number[] {
  const out: number[] = [];
  for (let iy = 0; iy < data.y.length; iy++) {
    for (let ix = 0; ix < data.x.length; ix++) {
      const z = data.z[iy][ix];
      if (vertexOk(data, iy, ix) && isFiniteNumber(z)) out.push(z);
    }
  }
  return out;
}

/** Normalise the grid into the unit cube. Null when no finite value exists. */
export function prepareSurface(data: SurfaceData): SurfaceModel | null {
  const xs = extent(data.x);
  const ys = extent(data.y);
  const zs = extent(drawableZ(data));
  if (!xs || !ys || !zs) return null;
  const rows = data.y.length;
  const cols = data.x.length;
  const n = rows * cols;
  const model: SurfaceModel = {
    rows,
    cols,
    bounds: { x: xs, y: ys, z: zs },
    valid: new Uint8Array(n),
    zv: new Float64Array(n).fill(Number.NaN),
    cx: new Float64Array(n).fill(Number.NaN),
    cy: new Float64Array(n).fill(Number.NaN),
    cz: new Float64Array(n).fill(Number.NaN),
    colorZ: zs,
    colorClipped: { low: false, high: false },
  };
  for (let iy = 0; iy < rows; iy++) {
    for (let ix = 0; ix < cols; ix++) {
      const v = iy * cols + ix;
      const z = data.z[iy][ix];
      if (!vertexOk(data, iy, ix) || !isFiniteNumber(z)) continue;
      model.valid[v] = 1;
      model.zv[v] = z;
      model.cx[v] = cubeCoord(data.x[ix], xs);
      model.cy[v] = cubeCoord(z, zs);
      model.cz[v] = cubeCoord(data.y[iy], ys);
    }
  }
  const robust = robustColorDomain(Array.from(model.zv));
  if (robust) {
    model.colorZ = robust.domain;
    model.colorClipped = { low: robust.low, high: robust.high };
  }
  return model;
}

/** Legend label for the colour domain ends ("≥ 120%" when clipped). */
export function colorBarLabels(model: SurfaceModel, fmt: SurfaceData["zFormat"]): { min: string; max: string } {
  const min = formatSurfaceValue(model.colorZ.min, fmt);
  const max = formatSurfaceValue(model.colorZ.max, fmt);
  return {
    min: model.colorClipped.low ? `≤ ${min}` : min,
    max: model.colorClipped.high ? `≥ ${max}` : max,
  };
}

/* ------------------------------------------------------------ projection */

export interface Layout {
  /** Screen centre of the cube. */
  cx: number;
  cy: number;
  /** Pixels per cube unit, zoom included. */
  scale: number;
}

export function layoutFor(width: number, height: number, cam: SurfaceCamera): Layout {
  return { cx: width * 0.46, cy: height * 0.52, scale: Math.min(width, height) * 0.34 * cam.zoom };
}

/** Six floats per point: screen x, screen y, depth, view x, view y, view z. */
export interface Projected {
  count: number;
  data: Float64Array;
}

export function createProjected(count: number): Projected {
  return { count, data: new Float64Array(count * 6) };
}

interface Trig {
  ca: number;
  sa: number;
  ce: number;
  se: number;
}

function trigOf(cam: SurfaceCamera): Trig {
  return {
    ca: Math.cos(cam.azimuth),
    sa: Math.sin(cam.azimuth),
    ce: Math.cos(cam.elevation),
    se: Math.sin(cam.elevation),
  };
}

/** Depth of a cube point from the viewer; larger is farther away. */
function depthOf(x: number, y: number, z: number, t: Trig): number {
  const z1 = x * t.sa + z * t.ca;
  return z1 * t.ce - y * t.se;
}

function projectCore(
  x: number,
  y: number,
  z: number,
  t: Trig,
  layout: Layout,
  out: Float64Array,
  o: number,
): void {
  const x1 = x * t.ca - z * t.sa;
  const z1 = x * t.sa + z * t.ca;
  const vy = y * t.ce + z1 * t.se;
  const depth = z1 * t.ce - y * t.se;
  const s = layout.scale / (1 + depth * PERSPECTIVE);
  out[o] = layout.cx + x1 * s;
  out[o + 1] = layout.cy - vy * s;
  out[o + 2] = depth;
  out[o + 3] = x1;
  out[o + 4] = vy;
  out[o + 5] = depth;
}

/** Project every vertex. Reuses `reuse` when it has the same vertex count. */
export function projectGrid(
  model: SurfaceModel,
  cam: SurfaceCamera,
  layout: Layout,
  reuse?: Projected,
): Projected {
  const n = model.rows * model.cols;
  const out = reuse && reuse.count === n ? reuse : createProjected(n);
  const t = trigOf(cam);
  const d = out.data;
  for (let v = 0; v < n; v++) {
    const o = v * 6;
    if (model.valid[v] === 1) {
      projectCore(model.cx[v], model.cy[v], model.cz[v], t, layout, d, o);
    } else {
      for (let k = 0; k < 6; k++) d[o + k] = Number.NaN;
    }
  }
  return out;
}

const scratch = new Float64Array(6);

/** Project one cube point to screen space (box edges, tick marks). */
export function projectPoint(
  x: number,
  y: number,
  z: number,
  cam: SurfaceCamera,
  layout: Layout,
): { sx: number; sy: number; depth: number } {
  projectCore(x, y, z, trigOf(cam), layout, scratch, 0);
  return { sx: scratch[0], sy: scratch[1], depth: scratch[2] };
}

/** The floor corner farthest from the viewer; its edges carry the axes. */
export function backCorner(cam: SurfaceCamera): { x: number; z: number } {
  const t = trigOf(cam);
  let best = { x: -1, z: -1 };
  let bestDepth = Number.NEGATIVE_INFINITY;
  for (const x of [-1, 1]) {
    for (const z of [-1, 1]) {
      const d = depthOf(x, -1, z, t);
      if (d > bestDepth) {
        bestDepth = d;
        best = { x, z };
      }
    }
  }
  return best;
}

/* ----------------------------------------------------------------- quads */

/** Quads in ring order (4 vertex ids each), with depth, shade, mean value and draw order. */
export interface SurfaceQuads {
  count: number;
  verts: Int32Array;
  depth: Float64Array;
  shade: Float64Array;
  /** Mean raw z of the four corners. */
  value: Float64Array;
  /** Quad indices in the first `count` slots, sorted farthest first for painter's drawing. */
  order: Uint32Array;
}

/** Grid indices kept when decimating: every step-th, always including the last. */
export function sampleIndices(n: number, maxCells = MAX_CELLS_PER_AXIS): number[] {
  if (n <= 0) return [];
  if (n === 1) return [0];
  if (n - 1 <= maxCells) return Array.from({ length: n }, (_, i) => i);
  const step = Math.ceil((n - 1) / maxCells);
  const out: number[] = [];
  for (let i = 0; i < n - 1; i += step) out.push(i);
  out.push(n - 1);
  return out;
}

function blockComplete(model: SurfaceModel, ia: number, ib: number, ja: number, jb: number): boolean {
  for (let i = ia; i <= ib; i++) {
    for (let j = ja; j <= jb; j++) {
      if (model.valid[i * model.cols + j] !== 1) return false;
    }
  }
  return true;
}

function quadShade(d: Float64Array, v0: number, v1: number, v2: number, v3: number): number {
  /* Diagonals in view space: v0 → v2 and v1 → v3. */
  const ax = d[v2 * 6 + 3] - d[v0 * 6 + 3];
  const ay = d[v2 * 6 + 4] - d[v0 * 6 + 4];
  const az = d[v2 * 6 + 5] - d[v0 * 6 + 5];
  const bx = d[v3 * 6 + 3] - d[v1 * 6 + 3];
  const by = d[v3 * 6 + 4] - d[v1 * 6 + 4];
  const bz = d[v3 * 6 + 5] - d[v1 * 6 + 5];
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-12) return 0.8;
  /* Two-sided: a surface seen from below is lit the same way. */
  const lambert = Math.abs(nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]) / len;
  return clamp(AMBIENT + (1 - AMBIENT) * lambert, AMBIENT, 1);
}

/**
 * Build the drawable quads. A quad is skipped when any vertex it covers is missing.
 * Pass the previous frame's quads as `reuse` to refill its buffers when the grid's
 * cell count is unchanged (no per-frame allocation in the paint path).
 */
export function buildQuads(
  model: SurfaceModel,
  proj: Projected,
  maxCells = MAX_CELLS_PER_AXIS,
  reuse?: SurfaceQuads,
): SurfaceQuads {
  const iys = sampleIndices(model.rows, maxCells);
  const ixs = sampleIndices(model.cols, maxCells);
  const cap = Math.max(0, iys.length - 1) * Math.max(0, ixs.length - 1);
  const r = reuse && reuse.depth.length === cap ? reuse : null;
  const verts = r ? r.verts : new Int32Array(cap * 4);
  const depth = r ? r.depth : new Float64Array(cap);
  const shade = r ? r.shade : new Float64Array(cap);
  const value = r ? r.value : new Float64Array(cap);
  const order = r ? r.order : new Uint32Array(cap);
  const cols = model.cols;
  const d = proj.data;
  let count = 0;
  for (let a = 0; a + 1 < iys.length; a++) {
    const ia = iys[a];
    const ib = iys[a + 1];
    for (let b = 0; b + 1 < ixs.length; b++) {
      const ja = ixs[b];
      const jb = ixs[b + 1];
      if (!blockComplete(model, ia, ib, ja, jb)) continue;
      const v0 = ia * cols + ja;
      const v1 = ia * cols + jb;
      const v2 = ib * cols + jb;
      const v3 = ib * cols + ja;
      const q = count * 4;
      verts[q] = v0;
      verts[q + 1] = v1;
      verts[q + 2] = v2;
      verts[q + 3] = v3;
      depth[count] = (d[v0 * 6 + 2] + d[v1 * 6 + 2] + d[v2 * 6 + 2] + d[v3 * 6 + 2]) / 4;
      value[count] = (model.zv[v0] + model.zv[v1] + model.zv[v2] + model.zv[v3]) / 4;
      shade[count] = quadShade(d, v0, v1, v2, v3);
      count++;
    }
  }
  /* Only the first `count` slots are live; sort that view in place, farthest first. */
  const live = order.subarray(0, count);
  for (let k = 0; k < count; k++) live[k] = k;
  live.sort((p, q) => depth[q] - depth[p]);
  return { count, verts, depth, shade, value, order };
}

function pointInQuad(px: number, py: number, quads: SurfaceQuads, quad: number, proj: Projected): boolean {
  let inside = false;
  const d = proj.data;
  const base = quad * 4;
  for (let e = 0, j = 3; e < 4; j = e, e++) {
    const i = quads.verts[base + e] * 6;
    const k = quads.verts[base + j] * 6;
    const xi = d[i];
    const yi = d[i + 1];
    const xj = d[k];
    const yj = d[k + 1];
    const straddles = yi > py !== yj > py;
    if (straddles && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Index of the quad under a screen point, nearest first; -1 when none. */
export function pickQuad(quads: SurfaceQuads, proj: Projected, px: number, py: number): number {
  for (let k = quads.count - 1; k >= 0; k--) {
    const q = quads.order[k];
    if (pointInQuad(px, py, quads, q, proj)) return q;
  }
  return -1;
}

/** Vertex id of the corner of quad `quad` nearest to a screen point. */
export function nearestCorner(
  quads: SurfaceQuads,
  proj: Projected,
  quad: number,
  px: number,
  py: number,
): number {
  let best = quads.verts[quad * 4];
  let bestD = Number.POSITIVE_INFINITY;
  for (let e = 0; e < 4; e++) {
    const v = quads.verts[quad * 4 + e];
    const dx = proj.data[v * 6] - px;
    const dy = proj.data[v * 6 + 1] - py;
    const dist = dx * dx + dy * dy;
    if (dist < bestD) {
      bestD = dist;
      best = v;
    }
  }
  return best;
}

/* ------------------------------------------------------------- colour */

const RAMP_SIZE = 256;
let rampTableCache: Uint8Array | null = null;

function parseRgb(css: string): [number, number, number] {
  const m = css.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 256-entry RGB lookup built once from sequentialColor (3 bytes per entry). */
export function rampTable(): Uint8Array {
  if (!rampTableCache) {
    const table = new Uint8Array(RAMP_SIZE * 3);
    for (let i = 0; i < RAMP_SIZE; i++) {
      const [r, g, b] = parseRgb(sequentialColor(i / (RAMP_SIZE - 1)));
      table[i * 3] = r;
      table[i * 3 + 1] = g;
      table[i * 3 + 2] = b;
    }
    rampTableCache = table;
  }
  return rampTableCache;
}

/** Table index for t in [0, 1]; non-finite t maps to 0. */
export function rampIndex(t: number): number {
  if (!Number.isFinite(t)) return 0;
  return Math.round(clamp(t, 0, 1) * (RAMP_SIZE - 1));
}

/** CSS colour for a ramp index, optionally darkened by a shade factor. */
export function rampCss(index: number, shade = 1): string {
  const table = rampTable();
  const i = clamp(index, 0, RAMP_SIZE - 1) * 3;
  const k = clamp(shade, 0, 1);
  return `rgb(${Math.round(table[i] * k)}, ${Math.round(table[i + 1] * k)}, ${Math.round(table[i + 2] * k)})`;
}

/** Ramp index for a raw z value over the surface's z domain (flat domains sit mid-ramp). */
export function zRampIndex(z: number, zDomain: Domain): number {
  const span = zDomain.max - zDomain.min;
  return rampIndex(span > 0 ? (z - zDomain.min) / span : 0.5);
}

/** CSS linear-gradient for a colour bar, low at the bottom. */
export function rampGradient(stops = 8): string {
  const parts: string[] = [];
  for (let s = 0; s < stops; s++) {
    const t = s / Math.max(1, stops - 1);
    parts.push(`${rampCss(rampIndex(t))} ${Math.round(t * 100)}%`);
  }
  return `linear-gradient(to top, ${parts.join(", ")})`;
}

/* ------------------------------------------------------------- formatting */

/** Decimals that keep neighbouring ticks distinct for a nice step (1, 2, 2.5, 5 × 10^k). */
export function tickDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 2;
  const exp = Math.floor(Math.log10(step) + 1e-9);
  const mantissa = step / Math.pow(10, exp);
  const extra = Math.abs(mantissa - Math.round(mantissa)) > 1e-6 ? 1 : 0;
  return Math.min(8, Math.max(0, -exp + extra));
}

/** Plain en-US number with fixed decimals; -0 prints as 0. */
export function formatPlain(v: number, decimals: number): string {
  const n = v === 0 ? 0 : v;
  return n.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** z value with the grid's zFormat: multiplier, decimals and suffix. "—" for a gap. */
export function formatSurfaceValue(
  v: number | null | undefined,
  fmt?: SurfaceZFormat,
  decimals?: number,
): string {
  if (!isFiniteNumber(v)) return "—";
  const dec = decimals ?? fmt?.decimals ?? 2;
  return `${formatPlain(v * (fmt?.multiplier ?? 1), dec)}${fmt?.suffix ?? ""}`;
}

/** Short label for an x / y value that has no tick label of its own. */
export function formatAxisValue(v: number | null | undefined): string {
  if (!isFiniteNumber(v)) return "—";
  return formatPlain(v, Number.isInteger(v) ? 0 : 2);
}

/* ------------------------------------------------------------- axes */

export type SurfaceAxis = "x" | "y" | "z";

export interface AxisTick {
  /** Data value on that axis (not normalised). */
  value: number;
  label: string;
}

function pickIndices(n: number, count: number): number[] {
  if (n <= count) return Array.from({ length: n }, (_, i) => i);
  const k = Math.max(2, count);
  const out: number[] = [];
  for (let j = 0; j < k; j++) {
    const i = Math.round((j * (n - 1)) / (k - 1));
    if (out[out.length - 1] !== i) out.push(i);
  }
  return out;
}

/**
 * Tick values and labels for one axis. Categorical axes (tick labels supplied with
 * the same length as the values) use the labelled positions; numeric axes use nice
 * linear ticks inside the data extent. Non-finite values never become ticks.
 */
export function axisTicks(
  data: SurfaceData,
  bounds: SurfaceBounds,
  axis: SurfaceAxis,
  count = 5,
): AxisTick[] {
  const values = axis === "z" ? null : axis === "x" ? data.x : data.y;
  const labels = axis === "z" ? undefined : axis === "x" ? data.xTickLabels : data.yTickLabels;
  if (values && labels && labels.length === values.length) {
    const out: AxisTick[] = [];
    for (const i of pickIndices(values.length, count)) {
      const value = values[i];
      if (isFiniteNumber(value)) out.push({ value, label: labels[i] ?? "" });
    }
    return out;
  }
  const domain = axis === "x" ? bounds.x : axis === "y" ? bounds.y : bounds.z;
  const ticks = linearTicks(domain, count);
  const fmt = axis === "z" ? data.zFormat : undefined;
  const mult = fmt?.multiplier ?? 1;
  const dec = fmt?.decimals ?? tickDecimals(ticks.step * mult);
  const suffix = fmt?.suffix ?? "";
  return ticks.values.map((value) => ({ value, label: `${formatPlain(value * mult, dec)}${suffix}` }));
}

/** Normalised cube position of a data value along an axis. */
export function axisCube(value: number, bounds: SurfaceBounds, axis: SurfaceAxis): number {
  return cubeCoord(value, axis === "x" ? bounds.x : axis === "y" ? bounds.y : bounds.z);
}

export type CubePoint = [number, number, number];

/** The 12 edges of the unit cube as corner pairs. */
export const BOX_EDGES: ReadonlyArray<readonly [CubePoint, CubePoint]> = (() => {
  const corners: CubePoint[] = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) corners.push([x, y, z]);
  const edges: [CubePoint, CubePoint][] = [];
  for (let i = 0; i < corners.length; i++) {
    for (let j = i + 1; j < corners.length; j++) {
      const a = corners[i];
      const b = corners[j];
      const differing = Number(a[0] !== b[0]) + Number(a[1] !== b[1]) + Number(a[2] !== b[2]);
      if (differing === 1) edges.push([a, b]);
    }
  }
  return edges;
})();

/* ---------------------------------------------------------- line series */

export type LineMode = "row" | "column";

export interface LineSeries {
  id: string;
  label: string;
  /** Positions along the x axis (x values for rows, y values for columns). */
  xs: number[];
  /** Values; null marks a gap that the line breaks at. */
  ys: (number | null)[];
}

/** One series per y row (over x) or per x column (over y). */
export function lineSeries(data: SurfaceData, mode: LineMode): LineSeries[] {
  if (mode === "row") {
    return data.y.map((yv, iy) => ({
      id: `row-${iy}`,
      label: data.yTickLabels?.[iy] ?? formatAxisValue(yv),
      xs: data.x,
      ys: data.z[iy] ?? [],
    }));
  }
  return data.x.map((xv, ix) => ({
    id: `col-${ix}`,
    label: data.xTickLabels?.[ix] ?? formatAxisValue(xv),
    xs: data.y,
    ys: data.z.map((row) => row[ix] ?? null),
  }));
}

export interface PointHit {
  series: number;
  index: number;
  distance: number;
}

/** Nearest plotted point to a pixel among the visible series, within maxDist; null otherwise. */
export function nearestPoint(
  series: readonly LineSeries[],
  hidden: ReadonlySet<string>,
  xScale: ValueScale,
  yScale: ValueScale,
  px: number,
  py: number,
  maxDist: number,
): PointHit | null {
  let best: PointHit | null = null;
  series.forEach((s, si) => {
    if (hidden.has(s.id)) return;
    s.ys.forEach((yv, pi) => {
      const xv = s.xs[pi];
      if (yv == null || !isFiniteNumber(yv) || !isFiniteNumber(xv)) return;
      const dx = xScale.toPx(xv) - px;
      const dy = yScale.toPx(yv) - py;
      const dist = Math.hypot(dx, dy);
      if (dist <= maxDist && (best == null || dist < best.distance)) {
        best = { series: si, index: pi, distance: dist };
      }
    });
  });
  return best;
}

/**
 * Index of the shared x value nearest to a pixel column (-1 when no x is finite).
 * Every line series of one grid shares its x list, so the crosshair reads it once.
 */
export function nearestXIndex(xs: readonly number[], xScale: ValueScale, px: number): number {
  let best = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  xs.forEach((xv, i) => {
    if (!isFiniteNumber(xv)) return;
    const d = Math.abs(xScale.toPx(xv) - px);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  });
  return best;
}

/** One crosshair row: a visible series, its label and its value at one x index (null = gap). */
export interface CrosshairRow {
  series: number;
  label: string;
  value: number | null;
}

/**
 * Every visible series' value at the x index j, in series order. Hidden series are
 * left out; a gap or a missing point reads null rather than being carried forward.
 */
export function crosshairRows(
  series: readonly LineSeries[],
  hidden: ReadonlySet<string>,
  j: number,
): CrosshairRow[] {
  const out: CrosshairRow[] = [];
  series.forEach((s, si) => {
    if (hidden.has(s.id)) return;
    const v = s.ys[j];
    out.push({ series: si, label: s.label, value: isFiniteNumber(v) ? v : null });
  });
  return out;
}

/** Plot rect for the line view: a rotated value title on the left, value labels right, x labels below. */
export const LINES_GUTTERS = { left: 22, right: 64, top: 8, bottom: 40 } as const;

/* ------------------------------------------------------------- export */

/** Wide CSV grid: first column the y label, one column per x value, z values raw (gaps empty). */
export function surfaceCsv(data: SurfaceData): {
  header: string[];
  rows: (string | number | null)[][];
  note: string;
} {
  const xHeader =
    data.xTickLabels && data.xTickLabels.length === data.x.length
      ? data.xTickLabels
      : data.x.map((v) => String(v));
  const header = [`${data.yLabel} \\ ${data.xLabel}`, ...xHeader];
  const rows = data.y.map((yv, iy) => {
    const label: string | number = data.yTickLabels?.[iy] ?? yv;
    const cells: (number | null)[] = data.x.map((_, ix) => data.z[iy]?.[ix] ?? null);
    return [label, ...cells];
  });
  const note = `rows: ${data.yLabel}; columns: ${data.xLabel}; values: ${data.zLabel}`;
  return { header, rows, note };
}
