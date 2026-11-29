import { MAX_ROWS } from "../address";
import { isWholeColumn } from "../formula/rewrite";
import {
  err,
  type Matrix,
  type Scalar,
  compareScalars,
  isError,
  scalarsEqual,
} from "../values";
import {
  type Args,
  flatValues,
  type FunctionSpec,
  intArg,
  matrixArg,
  scalarArg,
} from "./args";

/**
 * Approximate lookup over the first column or row: the last position whose key is
 * not greater than the target. Like Excel, the keys are expected to be sorted ascending.
 */
function approxIndex(keys: Scalar[], target: Scalar): number {
  let found = -1;
  for (let k = 0; k < keys.length; k++) {
    const key = keys[k];
    if (isError(key) || key === null) continue;
    if (sameKind(key, target) && compareScalars(key, target) <= 0) {
      found = k;
    } else if (found >= 0 && sameKind(key, target)) {
      break;
    }
  }
  return found;
}

function sameKind(a: Scalar, b: Scalar): boolean {
  if (a === null || b === null) return false;
  return typeof a === typeof b;
}

function exactIndex(keys: Scalar[], target: Scalar): number {
  return keys.findIndex((k) => !isError(k) && scalarsEqual(k, target));
}

/** Shared VLOOKUP / HLOOKUP body. `vertical` searches the first column and returns a column index. */
function tableLookup(a: Args, vertical: boolean): Scalar {
  const target = scalarArg(a, 0);
  const table: Matrix = matrixArg(a, 1);
  const index = intArg(a, 2);
  const approx = a.length > 3 ? !isFalse(scalarArg(a, 3)) : true;
  const span = vertical ? table.cols : table.rows;
  if (index < 1) throw err("#VALUE!");
  if (index > span) throw err("#REF!");
  const keys: Scalar[] = vertical ? table.cells.map((row) => row[0]) : table.cells[0];
  const pos = approx ? approxIndex(keys, target) : exactIndex(keys, target);
  if (pos < 0) throw err("#N/A");
  return vertical ? table.cells[pos][index - 1] : table.cells[index - 1][pos];
}

function isFalse(v: Scalar): boolean {
  return v === false || v === 0;
}

/** XLOOKUP match modes: 0 exact, -1 exact or next smaller, 1 exact or next larger (2 wildcard is treated as exact). */
function xlookupIndex(
  keys: Scalar[],
  target: Scalar,
  mode: number,
  reverse: boolean,
): number {
  const order = keys.map((_, i) => i);
  if (reverse) order.reverse();
  const exact = order.find((i) => !isError(keys[i]) && scalarsEqual(keys[i], target));
  if (exact !== undefined || mode === 0 || mode === 2) return exact ?? -1;
  let best = -1;
  for (const i of order) {
    const k = keys[i];
    if (isError(k) || k === null || !sameKind(k, target)) continue;
    const cmp = compareScalars(k, target);
    if (mode === -1 && cmp < 0) {
      if (best < 0 || compareScalars(k, keys[best]) > 0) best = i;
    } else if (mode === 1 && cmp > 0) {
      if (best < 0 || compareScalars(k, keys[best]) < 0) best = i;
    }
  }
  return best;
}

export const LOOKUP_FUNCTIONS: FunctionSpec[] = [
  { name: "VLOOKUP", min: 3, max: 4, fn: (a) => tableLookup(a, true) },
  { name: "HLOOKUP", min: 3, max: 4, fn: (a) => tableLookup(a, false) },
  {
    name: "INDEX",
    min: 2,
    max: 3,
    fn: (a) => {
      const m = matrixArg(a, 0);
      let r: number;
      let c: number;
      if (a.length === 2) {
        const n = intArg(a, 1);
        if (m.rows === 1) {
          r = 1;
          c = n;
        } else if (m.cols === 1) {
          r = n;
          c = 1;
        } else {
          throw err("#VALUE!");
        }
      } else {
        r = intArg(a, 1);
        c = intArg(a, 2);
      }
      if (r < 1 || c < 1) throw err("#VALUE!");
      if (r > m.rows || c > m.cols) throw err("#REF!");
      return m.cells[r - 1][c - 1];
    },
  },
  {
    name: "MATCH",
    min: 2,
    max: 3,
    fn: (a) => {
      const target = scalarArg(a, 0);
      const keys = flatValues(matrixArg(a, 1));
      const type = a.length > 2 ? intArg(a, 2) : 1;
      let pos: number;
      if (type === 0) {
        pos = exactIndex(keys, target);
      } else if (type > 0) {
        pos = approxIndex(keys, target);
      } else {
        pos = -1;
        for (let k = 0; k < keys.length; k++) {
          const key = keys[k];
          if (isError(key) || key === null || !sameKind(key, target)) continue;
          if (compareScalars(key, target) >= 0) pos = k;
          else break;
        }
      }
      if (pos < 0) throw err("#N/A");
      return pos + 1;
    },
  },
  {
    name: "XLOOKUP",
    min: 3,
    max: 6,
    fn: (a) => {
      const target = scalarArg(a, 0);
      const keys = flatValues(matrixArg(a, 1));
      const results = flatValues(matrixArg(a, 2));
      if (keys.length !== results.length) throw err("#VALUE!");
      const mode = a.length > 4 ? intArg(a, 4) : 0;
      const search = a.length > 5 ? intArg(a, 5) : 1;
      const hit = xlookupIndex(keys, target, mode, search === -1);
      if (hit < 0) {
        if (a.length > 3 && a.node(3).t !== "empty") return a.value(3);
        throw err("#N/A");
      }
      return results[hit];
    },
  },
  {
    name: "CHOOSE",
    min: 2,
    max: Infinity,
    fn: (a) => {
      const i = intArg(a, 0);
      if (i < 1 || i > a.length - 1) throw err("#VALUE!");
      return a.value(i);
    },
  },
  {
    name: "ROWS",
    min: 1,
    max: 1,
    // A whole-column reference spans the whole grid, not just the rows that hold values.
    fn: (a) => {
      const node = a.node(0);
      return node.t === "ref" && isWholeColumn(node) ? MAX_ROWS : matrixArg(a, 0).rows;
    },
  },
  {
    name: "COLUMNS",
    min: 1,
    max: 1,
    fn: (a) => matrixArg(a, 0).cols,
  },
  {
    name: "ROW",
    min: 0,
    max: 1,
    fn: (a) => {
      if (a.length === 0) return a.row + 1;
      const node = a.node(0);
      if (node.t !== "ref") throw err("#VALUE!");
      return node.a.row + 1;
    },
  },
  {
    name: "COLUMN",
    min: 0,
    max: 1,
    fn: (a) => {
      if (a.length === 0) return a.col + 1;
      const node = a.node(0);
      if (node.t !== "ref") throw err("#VALUE!");
      return node.a.col + 1;
    },
  },
];
