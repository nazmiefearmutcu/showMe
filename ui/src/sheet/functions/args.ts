import type { Node } from "../formula/ast";
import {
  err,
  type EvalValue,
  isError,
  isMatrix,
  Matrix,
  type Scalar,
  toBool,
  toNumber,
  toText,
} from "../values";

/** What a function sees: lazily evaluated arguments plus the calling cell's context. */
export interface Args {
  readonly length: number;
  /** Evaluates argument i (memoised). May throw SheetError. */
  value(i: number): EvalValue;
  /** The unevaluated argument, for reference-aware functions such as ROW and COLUMN. */
  node(i: number): Node;
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
  readonly clock: () => Date;
}

export type FunctionImpl = (a: Args) => EvalValue;

export interface FunctionSpec {
  readonly name: string;
  readonly min: number;
  /** Use Infinity for variadic functions. */
  readonly max: number;
  readonly fn: FunctionImpl;
}

/** Single scalar. A one-cell matrix unwraps; a larger matrix is #VALUE! in scalar position. */
export function scalarOf(v: EvalValue): Scalar {
  if (!isMatrix(v)) return v;
  if (v.rows * v.cols === 1) return v.cells[0][0];
  throw err("#VALUE!");
}

export function scalarArg(a: Args, i: number): Scalar {
  return scalarOf(a.value(i));
}

export function numArg(a: Args, i: number): number {
  return toNumber(scalarArg(a, i));
}

export function textArg(a: Args, i: number): string {
  return toText(scalarArg(a, i));
}

export function boolArg(a: Args, i: number): boolean {
  return toBool(scalarArg(a, i));
}

/** Integer argument, truncated toward zero like Excel. */
export function intArg(a: Args, i: number): number {
  return Math.trunc(numArg(a, i));
}

/** Throws #NUM! for non-finite results. Use for results of numeric functions. */
export function finite(n: number): number {
  if (!Number.isFinite(n)) throw err("#NUM!");
  return n;
}

/** Every value of argument i as a flat list. Scalars yield one item; matrices their cells. */
export function flatValues(v: EvalValue): Scalar[] {
  if (!isMatrix(v)) return [v];
  const out: Scalar[] = [];
  for (const row of v.cells) for (const c of row) out.push(c);
  return out;
}

/**
 * Numeric collection used by SUM, AVERAGE and friends. Direct arguments are coerced
 * (text must be numeric). Range cells contribute numbers only, as in Excel.
 * Errors in either place propagate.
 */
export function collectNumbers(a: Args, from = 0): number[] {
  const out: number[] = [];
  for (let i = from; i < a.length; i++) {
    const v = a.value(i);
    if (isMatrix(v)) {
      for (const cell of flatValues(v)) {
        if (isError(cell)) throw cell;
        if (typeof cell === "number") out.push(cell);
      }
    } else {
      out.push(toNumber(v));
    }
  }
  return out;
}

/** Array argument as a matrix. Scalars become a 1x1 matrix. */
export function matrixArg(a: Args, i: number): Matrix {
  const v = a.value(i);
  if (isMatrix(v)) return v;
  return new Matrix([[v]]);
}

/** Arity check helper for functions that take a fixed set of arguments. */
export function argCount(a: Args, min: number, max: number): void {
  if (a.length < min || a.length > max) throw err("#VALUE!");
}
