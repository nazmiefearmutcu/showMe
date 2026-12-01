import { type Box, type CellPart, MAX_COLS, MAX_ROWS } from "../address";
import type { Node, RefNode } from "./ast";

/** A reference resolved against the sheet that owns the formula. */
export interface ResolvedRef {
  readonly sheet: string;
  readonly r1: number;
  readonly c1: number;
  readonly r2: number;
  readonly c2: number;
}

/** Rebuilds a node tree, replacing each reference with `fn(ref)` (null turns it into #REF!). */
export function rewriteRefs(node: Node, fn: (ref: RefNode) => RefNode | null): Node {
  const walk = (n: Node): Node => {
    switch (n.t) {
      case "ref": {
        const out = fn(n);
        return out ?? { t: "err", code: "#REF!" };
      }
      case "un":
        return { t: "un", op: n.op, x: walk(n.x) };
      case "pct":
        return { t: "pct", x: walk(n.x) };
      case "paren":
        return { t: "paren", x: walk(n.x) };
      case "bin":
        return { t: "bin", op: n.op, a: walk(n.a), b: walk(n.b) };
      case "call":
        return { t: "call", name: n.name, args: n.args.map(walk) };
      default:
        return n;
    }
  };
  return walk(node);
}

/** Every reference in the tree, resolved against `owner` when it has no sheet prefix. */
export function collectRefs(node: Node, owner: string): ResolvedRef[] {
  const out: ResolvedRef[] = [];
  rewriteRefs(node, (ref) => {
    const sheet = ref.sheet ?? owner;
    const b = ref.b ?? ref.a;
    out.push({
      sheet,
      r1: ref.a.row,
      c1: ref.a.col,
      r2: b.row,
      c2: b.col,
    });
    return ref;
  });
  return out;
}

/** Relative parts move by (dRow, dCol), as on a copy-paste. Moving off the grid gives #REF!. */
export function shiftForPaste(node: Node, dRow: number, dCol: number): Node {
  const moveOne = (p: CellPart): CellPart | null => {
    const row = p.absRow ? p.row : p.row + dRow;
    const col = p.absCol ? p.col : p.col + dCol;
    if (row < 0 || col < 0 || row >= MAX_ROWS || col >= MAX_COLS) return null;
    return { row, col, absRow: p.absRow, absCol: p.absCol };
  };
  return rewriteRefs(node, (ref) => {
    const a = moveOne(ref.a);
    if (!a) return null;
    if (!ref.b) return { ...ref, a };
    const b = moveOne(ref.b);
    if (!b) return null;
    return { ...ref, a, b };
  });
}

export type Axis = "row" | "col";

/**
 * Maps a 1-D interval [lo, hi] on one axis after inserting `count` lines at `at`.
 */
export function insertInterval(
  lo: number,
  hi: number,
  at: number,
  count: number,
): [number, number] {
  if (hi < at) return [lo, hi];
  if (lo >= at) return [lo + count, hi + count];
  return [lo, hi + count];
}

/**
 * Maps a 1-D interval after deleting `count` lines starting at `at`.
 * Returns null when the whole interval was deleted (the reference becomes #REF!).
 */
export function deleteInterval(
  lo: number,
  hi: number,
  at: number,
  count: number,
): [number, number] | null {
  const end = at + count - 1;
  const newLo = lo < at ? lo : lo > end ? lo - count : at;
  const newHi = hi < at ? hi : hi > end ? hi - count : at - 1;
  if (newHi < newLo) return null;
  return [newLo, newHi];
}

/**
 * Applies a structural change to every reference that targets `sheet`.
 * `transform` receives the [lo, hi] interval on the affected axis.
 */
export function rewriteForStructure(
  node: Node,
  owner: string,
  sheet: string,
  axis: Axis,
  transform: (lo: number, hi: number) => [number, number] | null,
  sameSheet: (a: string, b: string) => boolean,
): Node {
  return rewriteRefs(node, (ref) => {
    const target = ref.sheet ?? owner;
    if (!sameSheet(target, sheet)) return ref;
    const b = ref.b ?? ref.a;
    // A whole-column reference spans every row: row insert and delete leave it as it is.
    if (axis === "row" && isWholeColumn(ref)) return ref;
    const lo = axis === "row" ? ref.a.row : ref.a.col;
    const hi = axis === "row" ? b.row : b.col;
    const mapped = transform(lo, hi);
    if (!mapped) return null;
    const [nlo, nhi] = mapped;
    const setAxis = (p: CellPart, v: number): CellPart =>
      axis === "row" ? { ...p, row: v } : { ...p, col: v };
    const na = setAxis(ref.a, nlo);
    if (!ref.b) return { ...ref, a: na };
    return { ...ref, a: na, b: setAxis(ref.b, nhi) };
  });
}

/** True for A:B style references, which span every row. */
export function isWholeColumn(ref: RefNode): boolean {
  return ref.a.row === 0 && (ref.b?.row ?? -1) === MAX_ROWS - 1;
}

/** Box of a resolved reference, for convenience in tests and callers. */
export function refBox(r: ResolvedRef): Box {
  return { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 };
}
