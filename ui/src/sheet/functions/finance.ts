import { err, isMatrix, type Matrix, type Scalar } from "../values";
import { getModelOutput } from "../model-outputs";
import {
  collectNumbers,
  finite,
  flatValues,
  type FunctionSpec,
  matrixArg,
  numArg,
  textArg,
} from "./args";

/** Numeric cells of a range in order. Text and blanks are skipped, as Excel does for IRR. */
function numbersIn(v: Matrix | Scalar): number[] {
  const cells = isMatrix(v) ? flatValues(v) : [v];
  return cells.filter((c): c is number => typeof c === "number");
}

/** Cash flows with dates: days are measured from the first date, as XIRR and XNPV do. */
function series(values: Matrix, dates: Matrix): { values: number[]; days: number[] } {
  const vals = numbersIn(values);
  const ds = numbersIn(dates);
  if (vals.length !== ds.length || vals.length === 0) throw err("#NUM!");
  const base = ds[0];
  if (ds.some((d) => d < base)) throw err("#NUM!");
  return { values: vals, days: ds.map((d) => d - base) };
}

/*
 * Time-value conventions follow Excel: cash paid out is negative, cash received is
 * positive. `type` 0 means payments at the end of each period, 1 at the beginning.
 */

/** Annuity growth term S(r) = ((1+r)^n - 1) / r, with the r = 0 limit n. */
function growth(r: number, n: number): number {
  if (Math.abs(r) < 1e-12) return n;
  return (Math.pow(1 + r, n) - 1) / r;
}

export function pvOf(r: number, n: number, pmt: number, fv: number, t: number): number {
  if (Math.abs(r) < 1e-12) return -(fv + pmt * n);
  return -(fv + pmt * (1 + r * t) * growth(r, n)) / Math.pow(1 + r, n);
}

export function fvOf(r: number, n: number, pmt: number, pv: number, t: number): number {
  if (Math.abs(r) < 1e-12) return -(pv + pmt * n);
  return -(pv * Math.pow(1 + r, n) + pmt * (1 + r * t) * growth(r, n));
}

export function pmtOf(r: number, n: number, pv: number, fv: number, t: number): number {
  if (n === 0) throw err("#NUM!");
  if (Math.abs(r) < 1e-12) return -(pv + fv) / n;
  return (-(pv * Math.pow(1 + r, n) + fv) * r) / ((1 + r * t) * (Math.pow(1 + r, n) - 1));
}

export function npvOf(r: number, cashflows: number[]): number {
  if (r === -1) throw err("#DIV/0!");
  return cashflows.reduce((s, c, i) => s + c / Math.pow(1 + r, i + 1), 0);
}

/**
 * Root of f(r) = 0 from a Newton start, falling back to a sign-change scan with bisection.
 * Throws #NUM! when no root is found.
 */
export function solveRate(
  f: (r: number) => number,
  df: (r: number) => number,
  guess: number,
): number {
  let r = guess;
  for (let i = 0; i < 100; i++) {
    const fv = f(r);
    if (!Number.isFinite(fv)) break;
    if (Math.abs(fv) < 1e-10) return r;
    const d = df(r);
    if (!Number.isFinite(d) || d === 0) break;
    const next = r - fv / d;
    if (!Number.isFinite(next) || next <= -1) break;
    if (Math.abs(next - r) < 1e-12) return next;
    r = next;
  }
  const grid = [
    -0.99, -0.9, -0.75, -0.5, -0.25, -0.1, 0, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10,
  ];
  for (let k = 0; k + 1 < grid.length; k++) {
    const lo = grid[k];
    const hi = grid[k + 1];
    const flo = f(lo);
    const fhi = f(hi);
    if (!Number.isFinite(flo) || !Number.isFinite(fhi)) continue;
    if (flo === 0) return lo;
    if (Math.sign(flo) === Math.sign(fhi)) continue;
    let a = lo;
    let b = hi;
    let fa = flo;
    for (let i = 0; i < 200; i++) {
      const mid = (a + b) / 2;
      const fm = f(mid);
      if (Math.abs(fm) < 1e-12 || (b - a) / 2 < 1e-13) return mid;
      if (Math.sign(fm) === Math.sign(fa)) {
        a = mid;
        fa = fm;
      } else {
        b = mid;
      }
    }
    return (a + b) / 2;
  }
  throw err("#NUM!");
}

export const FINANCE_FUNCTIONS: FunctionSpec[] = [
  {
    // MODEL("DCF", "fair_value_per_share") reads a headline output a model pane has published.
    // No published value is #N/A: the sheet never shows a guess for a model that did not run.
    name: "MODEL",
    min: 2,
    max: 2,
    fn: (a) => {
      const output = getModelOutput(textArg(a, 0), textArg(a, 1));
      if (!output) throw err("#N/A");
      return output.value;
    },
  },
  {
    name: "NPV",
    min: 2,
    max: Infinity,
    fn: (a) => finite(npvOf(numArg(a, 0), collectNumbers(a, 1))),
  },
  {
    name: "IRR",
    min: 1,
    max: 2,
    fn: (a) => {
      const cashflows = numbersIn(matrixArg(a, 0));
      if (!cashflows.some((c) => c < 0) || !cashflows.some((c) => c > 0))
        throw err("#NUM!");
      const guess = a.length > 1 ? numArg(a, 1) : 0.1;
      const f = (r: number) => cashflows.reduce((s, c, t) => s + c / Math.pow(1 + r, t), 0);
      const df = (r: number) =>
        cashflows.reduce((s, c, t) => s - (t * c) / Math.pow(1 + r, t + 1), 0);
      return solveRate(f, df, guess);
    },
  },
  {
    name: "XNPV",
    min: 3,
    max: 3,
    fn: (a) => {
      const r = numArg(a, 0);
      if (r <= -1) throw err("#NUM!");
      const { values, days } = series(matrixArg(a, 1), matrixArg(a, 2));
      return finite(values.reduce((s, c, i) => s + c / Math.pow(1 + r, days[i] / 365), 0));
    },
  },
  {
    name: "XIRR",
    min: 2,
    max: 3,
    fn: (a) => {
      const { values, days } = series(matrixArg(a, 0), matrixArg(a, 1));
      if (!values.some((c) => c < 0) || !values.some((c) => c > 0)) throw err("#NUM!");
      const guess = a.length > 2 ? numArg(a, 2) : 0.1;
      const f = (r: number) =>
        values.reduce((s, c, i) => s + c / Math.pow(1 + r, days[i] / 365), 0);
      const df = (r: number) =>
        values.reduce(
          (s, c, i) => s - ((days[i] / 365) * c) / Math.pow(1 + r, days[i] / 365 + 1),
          0,
        );
      return solveRate(f, df, guess);
    },
  },
  {
    name: "PMT",
    min: 3,
    max: 5,
    fn: (a) =>
      pmtOf(
        numArg(a, 0),
        numArg(a, 1),
        numArg(a, 2),
        a.length > 3 ? numArg(a, 3) : 0,
        a.length > 4 ? numArg(a, 4) : 0,
      ),
  },
  {
    name: "PV",
    min: 3,
    max: 5,
    fn: (a) =>
      pvOf(
        numArg(a, 0),
        numArg(a, 1),
        numArg(a, 2),
        a.length > 3 ? numArg(a, 3) : 0,
        a.length > 4 ? numArg(a, 4) : 0,
      ),
  },
  {
    name: "FV",
    min: 3,
    max: 5,
    fn: (a) =>
      fvOf(
        numArg(a, 0),
        numArg(a, 1),
        numArg(a, 2),
        a.length > 3 ? numArg(a, 3) : 0,
        a.length > 4 ? numArg(a, 4) : 0,
      ),
  },
  {
    name: "NPER",
    min: 3,
    max: 5,
    fn: (a) => {
      const r = numArg(a, 0);
      const pmt = numArg(a, 1);
      const pv = numArg(a, 2);
      const fv = a.length > 3 ? numArg(a, 3) : 0;
      const t = a.length > 4 ? numArg(a, 4) : 0;
      if (Math.abs(r) < 1e-12) {
        if (pmt === 0) throw err("#NUM!");
        return finite(-(pv + fv) / pmt);
      }
      const A = (pmt * (1 + r * t)) / r;
      const ratio = (A - fv) / (A + pv);
      if (!(ratio > 0)) throw err("#NUM!");
      return finite(Math.log(ratio) / Math.log(1 + r));
    },
  },
  {
    name: "RATE",
    min: 3,
    max: 6,
    fn: (a) => {
      const n = numArg(a, 0);
      const pmt = numArg(a, 1);
      const pv = numArg(a, 2);
      const fv = a.length > 3 ? numArg(a, 3) : 0;
      const t = a.length > 4 ? numArg(a, 4) : 0;
      const guess = a.length > 5 ? numArg(a, 5) : 0.1;
      if (n <= 0) throw err("#NUM!");
      const f = (r: number) =>
        pv * Math.pow(1 + r, n) + pmt * (1 + r * t) * growth(r, n) + fv;
      const df = (r: number) => (f(r + 1e-7) - f(r - 1e-7)) / 2e-7;
      return solveRate(f, df, guess);
    },
  },
];
