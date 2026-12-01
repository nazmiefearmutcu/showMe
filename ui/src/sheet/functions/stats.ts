import { MAX_ROWS } from "../address";
import { isWholeColumn } from "../formula/rewrite";
import { err, isError, isMatrix, parseNumberText, type Scalar } from "../values";
import {
  type Args,
  collectNumbers,
  type FunctionSpec,
  flatValues,
  matrixArg,
  numArg,
  scalarArg,
} from "./args";

/** Criteria per Excel: "5", ">=10", "<>done", "abc*" (wildcards * ? and ~ escape). */
export function criteriaMatcher(criterion: Scalar): (v: Scalar) => boolean {
  if (isError(criterion)) throw criterion;
  let op = "=";
  let rhs: Scalar = criterion;
  if (typeof criterion === "string") {
    const m = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(criterion);
    if (m) {
      op = m[1] ?? "=";
      rhs = m[2];
    }
    const num = typeof rhs === "string" ? parseNumberText(rhs) : null;
    if (num !== null) rhs = num;
    else if (typeof rhs === "string" && /^(TRUE|FALSE)$/i.test(rhs))
      rhs = rhs.toUpperCase() === "TRUE";
  }
  const equalTo = (v: Scalar): boolean => {
    if (rhs === null || rhs === "") return v === null || v === "";
    if (typeof rhs === "number") return typeof v === "number" && v === rhs;
    if (typeof rhs === "boolean") return typeof v === "boolean" && v === rhs;
    if (typeof v !== "string") return false;
    return wildcardRegex(rhs).test(v);
  };
  if (op === "=") return equalTo;
  if (op === "<>") return (v) => !equalTo(v);
  return (v) => {
    if (v === null || isError(v)) return false;
    if (typeof rhs === "string") {
      if (typeof v !== "string") return false;
      const cmp = v.toLowerCase().localeCompare(rhs.toLowerCase());
      return orderHolds(op, cmp);
    }
    if (typeof rhs === "number") {
      if (typeof v !== "number") return false;
      return orderHolds(op, v - rhs);
    }
    return false;
  };
}

function orderHolds(op: string, cmp: number): boolean {
  switch (op) {
    case "<":
      return cmp < 0;
    case ">":
      return cmp > 0;
    case "<=":
      return cmp <= 0;
    case ">=":
      return cmp >= 0;
    default:
      return false;
  }
}

function wildcardRegex(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "~" && i + 1 < pattern.length && "*?~".includes(pattern[i + 1])) {
      re += escapeRe(pattern[i + 1]);
      i++;
    } else if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else {
      re += escapeRe(ch);
    }
  }
  return new RegExp(`^${re}$`, "is");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matrix of the criteria range, flattened, plus matcher. */
interface CriteriaPair {
  readonly cells: Scalar[];
  readonly test: (v: Scalar) => boolean;
}

function pairsFrom(a: Args, start: number): CriteriaPair[] {
  const pairs: CriteriaPair[] = [];
  for (let i = start; i + 1 < a.length; i += 2) {
    const range = matrixArg(a, i);
    const test = criteriaMatcher(scalarArg(a, i + 1));
    pairs.push({ cells: flatValues(range), test });
  }
  return pairs;
}

/** Boolean mask over the flat cells of the first range; every pair must match at each position. */
function matchMask(pairs: CriteriaPair[], size: number): boolean[] {
  const mask: boolean[] = new Array<boolean>(size).fill(true);
  for (const p of pairs) {
    if (p.cells.length !== size) throw err("#VALUE!");
    for (let k = 0; k < size; k++) {
      if (mask[k] && !p.test(p.cells[k])) mask[k] = false;
    }
  }
  return mask;
}

/** Sorted numbers from every argument (MEDIAN accepts several). */
function sortedAll(a: Args): number[] {
  return collectNumbers(a, 0).sort((x, y) => x - y);
}

/** Sorted numbers from one array argument only, so a k or order argument never joins the data. */
function sortedArg(a: Args, i: number): number[] {
  return numbersOfArg(a, i).sort((x, y) => x - y);
}

/** Numeric cells of one array argument. Errors propagate; text and blanks are skipped. */
function numbersOfArg(a: Args, i: number): number[] {
  const out: number[] = [];
  for (const c of flatValues(matrixArg(a, i))) {
    if (isError(c)) throw c;
    if (typeof c === "number") out.push(c);
  }
  return out;
}

function mean(xs: number[]): number {
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

function variance(xs: number[], population: boolean): number {
  const n = xs.length;
  if (population ? n < 1 : n < 2) throw err("#DIV/0!");
  const m = mean(xs);
  const ss = xs.reduce((s, x) => s + (x - m) * (x - m), 0);
  return ss / (population ? n : n - 1);
}

/** Excel PERCENTILE.INC: linear interpolation between ranks. */
export function percentileInc(sorted: number[], k: number): number {
  if (k < 0 || k > 1 || sorted.length === 0) throw err("#NUM!");
  const h = (sorted.length - 1) * k;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

function sumIf(a: Args, sumRange: boolean): number {
  const range = matrixArg(a, 0);
  const test = criteriaMatcher(scalarArg(a, 1));
  const cells = flatValues(range);
  const values = sumRange && a.length > 2 ? flatValues(matrixArg(a, 2)) : cells;
  let total = 0;
  for (let k = 0; k < cells.length; k++) {
    if (!test(cells[k])) continue;
    const v = values[k];
    if (isError(v)) throw v;
    if (typeof v === "number") total += v;
  }
  return total;
}

function averageMatched(values: Scalar[], mask: boolean[]): number {
  const picked: number[] = [];
  values.forEach((v, k) => {
    if (!mask[k]) return;
    if (isError(v)) throw v;
    if (typeof v === "number") picked.push(v);
  });
  if (picked.length === 0) throw err("#DIV/0!");
  return mean(picked);
}

function countNumericArg(v: Scalar): number {
  if (isError(v)) return 0;
  if (typeof v === "number" || typeof v === "boolean") return 1;
  if (typeof v === "string") return parseNumberText(v) === null ? 0 : 1;
  return 0;
}

export const STATS_FUNCTIONS: FunctionSpec[] = [
  {
    name: "AVERAGE",
    min: 1,
    max: Infinity,
    fn: (a) => {
      const nums = collectNumbers(a);
      if (nums.length === 0) throw err("#DIV/0!");
      return mean(nums);
    },
  },
  {
    name: "COUNT",
    min: 0,
    max: Infinity,
    fn: (a) => {
      let n = 0;
      for (let i = 0; i < a.length; i++) {
        const v = a.value(i);
        if (isMatrix(v)) {
          for (const c of flatValues(v)) if (typeof c === "number") n++;
        } else {
          n += countNumericArg(v);
        }
      }
      return n;
    },
  },
  {
    name: "COUNTA",
    min: 0,
    max: Infinity,
    fn: (a) => {
      let n = 0;
      for (let i = 0; i < a.length; i++) {
        for (const c of flatValues(a.value(i))) if (c !== null) n++;
      }
      return n;
    },
  },
  {
    name: "COUNTBLANK",
    min: 1,
    max: 1,
    fn: (a) => {
      const value = a.value(0);
      const blanks = flatValues(value).filter((c) => c === null || c === "").length;
      // A whole-column reference is read only down to the last used row; every row below is blank.
      const node = a.node(0);
      if (node.t !== "ref" || !isWholeColumn(node)) return blanks;
      const held = isMatrix(value) ? value.rows : 1;
      return blanks + Math.max(0, MAX_ROWS - held);
    },
  },
  {
    name: "MEDIAN",
    min: 1,
    max: Infinity,
    fn: (a) => {
      const xs = sortedAll(a);
      if (xs.length === 0) throw err("#NUM!");
      return percentileInc(xs, 0.5);
    },
  },
  {
    name: "VAR",
    min: 1,
    max: Infinity,
    fn: (a) => variance(collectNumbers(a), false),
  },
  {
    name: "VAR.S",
    min: 1,
    max: Infinity,
    fn: (a) => variance(collectNumbers(a), false),
  },
  {
    name: "VARP",
    min: 1,
    max: Infinity,
    fn: (a) => variance(collectNumbers(a), true),
  },
  {
    name: "VAR.P",
    min: 1,
    max: Infinity,
    fn: (a) => variance(collectNumbers(a), true),
  },
  {
    name: "STDEV",
    min: 1,
    max: Infinity,
    fn: (a) => Math.sqrt(variance(collectNumbers(a), false)),
  },
  {
    name: "STDEV.S",
    min: 1,
    max: Infinity,
    fn: (a) => Math.sqrt(variance(collectNumbers(a), false)),
  },
  {
    name: "STDEVP",
    min: 1,
    max: Infinity,
    fn: (a) => Math.sqrt(variance(collectNumbers(a), true)),
  },
  {
    name: "STDEV.P",
    min: 1,
    max: Infinity,
    fn: (a) => Math.sqrt(variance(collectNumbers(a), true)),
  },
  {
    name: "CORREL",
    min: 2,
    max: 2,
    fn: (a) => {
      const xs = flatValues(matrixArg(a, 0));
      const ys = flatValues(matrixArg(a, 1));
      if (xs.length !== ys.length) throw err("#N/A");
      const px: number[] = [];
      const py: number[] = [];
      xs.forEach((x, k) => {
        const y = ys[k];
        if (isError(x)) throw x;
        if (isError(y)) throw y;
        if (typeof x === "number" && typeof y === "number") {
          px.push(x);
          py.push(y);
        }
      });
      const n = px.length;
      if (n < 2) throw err("#DIV/0!");
      const mx = mean(px);
      const my = mean(py);
      let sxy = 0;
      let sxx = 0;
      let syy = 0;
      for (let k = 0; k < n; k++) {
        sxy += (px[k] - mx) * (py[k] - my);
        sxx += (px[k] - mx) ** 2;
        syy += (py[k] - my) ** 2;
      }
      if (sxx === 0 || syy === 0) throw err("#DIV/0!");
      return sxy / Math.sqrt(sxx * syy);
    },
  },
  {
    name: "LARGE",
    min: 2,
    max: 2,
    fn: (a) => {
      const xs = sortedArg(a, 0).slice().reverse();
      const k = Math.trunc(numArg(a, 1));
      if (k < 1 || k > xs.length) throw err("#NUM!");
      return xs[k - 1];
    },
  },
  {
    name: "SMALL",
    min: 2,
    max: 2,
    fn: (a) => {
      const xs = sortedArg(a, 0);
      const k = Math.trunc(numArg(a, 1));
      if (k < 1 || k > xs.length) throw err("#NUM!");
      return xs[k - 1];
    },
  },
  {
    name: "RANK",
    min: 2,
    max: 3,
    fn: (a) => rank(a),
  },
  {
    name: "RANK.EQ",
    min: 2,
    max: 3,
    fn: (a) => rank(a),
  },
  {
    name: "PERCENTILE",
    min: 2,
    max: 2,
    fn: (a) => percentileInc(sortedArg(a, 0), numArg(a, 1)),
  },
  {
    name: "PERCENTILE.INC",
    min: 2,
    max: 2,
    fn: (a) => percentileInc(sortedArg(a, 0), numArg(a, 1)),
  },
  { name: "SUMIF", min: 2, max: 3, fn: (a) => sumIf(a, true) },
  {
    name: "COUNTIF",
    min: 2,
    max: 2,
    fn: (a) => {
      const test = criteriaMatcher(scalarArg(a, 1));
      return flatValues(matrixArg(a, 0)).filter(test).length;
    },
  },
  {
    name: "AVERAGEIF",
    min: 2,
    max: 3,
    fn: (a) => {
      const cells = flatValues(matrixArg(a, 0));
      const values = a.length > 2 ? flatValues(matrixArg(a, 2)) : cells;
      const test = criteriaMatcher(scalarArg(a, 1));
      return averageMatched(values, cells.map(test));
    },
  },
  {
    name: "SUMIFS",
    min: 3,
    max: Infinity,
    fn: (a) => {
      const sums = flatValues(matrixArg(a, 0));
      const pairs = pairsFrom(a, 1);
      const mask = matchMask(pairs, sums.length);
      let total = 0;
      sums.forEach((v, k) => {
        if (!mask[k]) return;
        if (isError(v)) throw v;
        if (typeof v === "number") total += v;
      });
      return total;
    },
  },
  {
    name: "COUNTIFS",
    min: 2,
    max: Infinity,
    fn: (a) => {
      const pairs = pairsFrom(a, 0);
      if (pairs.length === 0) throw err("#VALUE!");
      const mask = matchMask(pairs, pairs[0].cells.length);
      return mask.filter(Boolean).length;
    },
  },
  {
    name: "AVERAGEIFS",
    min: 3,
    max: Infinity,
    fn: (a) => {
      const values = flatValues(matrixArg(a, 0));
      const pairs = pairsFrom(a, 1);
      const mask = matchMask(pairs, values.length);
      return averageMatched(values, mask);
    },
  },
];

function rank(a: Args): number {
  const x = numArg(a, 0);
  const xs = numbersOfArg(a, 1);
  if (!xs.includes(x)) throw err("#N/A");
  const ascending = a.length > 2 && numArg(a, 2) !== 0;
  const before = ascending
    ? xs.filter((v) => v < x).length
    : xs.filter((v) => v > x).length;
  return before + 1;
}
