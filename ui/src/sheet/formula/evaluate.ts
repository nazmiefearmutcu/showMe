import { lookupFunction } from "../functions";
import type { Args } from "../functions/args";
import {
  compareScalars,
  err,
  type EvalValue,
  isMatrix,
  Matrix,
  type Scalar,
  SheetError,
  toNumber,
  toText,
} from "../values";
import type { BinOp, Node } from "./ast";

/** Reads values for references. Implemented by the workbook. */
export interface Resolver {
  /** Scalar at a cell. Throws #REF! when the sheet does not exist. */
  cell(sheet: string, row: number, col: number): Scalar;
  /** Rectangle of values. Throws #REF! when the sheet does not exist. */
  range(sheet: string, r1: number, c1: number, r2: number, c2: number): Matrix;
}

export interface EvalEnv {
  /** Sheet that owns the formula. Unqualified references resolve here. */
  readonly sheet: string;
  /** Position of the formula cell (for ROW() and COLUMN()). */
  readonly row: number;
  readonly col: number;
  readonly resolver: Resolver;
  readonly clock: () => Date;
}

/**
 * Evaluates a node. Errors are thrown as SheetError, so they short-circuit.
 * Functions that must tolerate errors (IFERROR, ISERROR, ...) catch them.
 */
export function evaluate(node: Node, env: EvalEnv): EvalValue {
  switch (node.t) {
    case "num":
    case "str":
    case "bool":
      return node.v;
    case "err":
      return err(node.code);
    case "empty":
      return null;
    case "name":
      throw err("#NAME?");
    case "ref": {
      const sheet = node.sheet ?? env.sheet;
      if (!node.b) return env.resolver.cell(sheet, node.a.row, node.a.col);
      return env.resolver.range(sheet, node.a.row, node.a.col, node.b.row, node.b.col);
    }
    case "paren":
      return evaluate(node.x, env);
    case "un": {
      const sign = node.op === "-" ? -1 : 1;
      return mapUnary(evaluate(node.x, env), (v) => sign * toNumber(v));
    }
    case "pct":
      return mapUnary(evaluate(node.x, env), (v) => toNumber(v) / 100);
    case "bin": {
      const a = evaluate(node.a, env);
      const b = evaluate(node.b, env);
      return zip(a, b, binaryOp(node.op));
    }
    case "call":
      return callFunction(node.name, node.args, env);
  }
}

/** Top-level result: a scalar, with errors as values. Multi-cell results are #VALUE! (no spill). */
export function evaluateScalar(node: Node, env: EvalEnv): Scalar {
  try {
    const v = evaluate(node, env);
    if (isMatrix(v)) {
      return v.rows * v.cols === 1 ? v.cells[0][0] : err("#VALUE!");
    }
    return v;
  } catch (e) {
    if (e instanceof SheetError) return e;
    throw e;
  }
}

function mapUnary(v: EvalValue, f: (x: Scalar) => number): EvalValue {
  if (!isMatrix(v)) return f(v);
  return new Matrix(v.cells.map((row) => row.map((x) => elementResult(() => f(x)))));
}

/** Runs one element of an array operation; errors become element values, not exceptions. */
function elementResult(run: () => Scalar): Scalar {
  try {
    return run();
  } catch (e) {
    if (e instanceof SheetError) return e;
    throw e;
  }
}

/** Applies a binary operation, element by element when either side is a matrix. */
function zip(a: EvalValue, b: EvalValue, f: (x: Scalar, y: Scalar) => Scalar): EvalValue {
  if (!isMatrix(a) && !isMatrix(b)) return f(a, b);
  if (isMatrix(a) && isMatrix(b) && (a.rows !== b.rows || a.cols !== b.cols)) {
    throw err("#N/A");
  }
  const shape = isMatrix(a) ? a : (b as Matrix);
  const rows = shape.rows;
  const cols = shape.cols;
  const out: Scalar[][] = [];
  for (let r = 0; r < rows; r++) {
    const line: Scalar[] = [];
    for (let c = 0; c < cols; c++) {
      const x = isMatrix(a) ? a.cells[r][c] : a;
      const y = isMatrix(b) ? b.cells[r][c] : b;
      line.push(elementResult(() => f(x, y)));
    }
    out.push(line);
  }
  return new Matrix(out);
}

function binaryOp(op: BinOp): (x: Scalar, y: Scalar) => Scalar {
  switch (op) {
    case "+":
      return (x, y) => toNumber(x) + toNumber(y);
    case "-":
      return (x, y) => toNumber(x) - toNumber(y);
    case "*":
      return (x, y) => toNumber(x) * toNumber(y);
    case "/":
      return (x, y) => {
        const d = toNumber(y);
        if (d === 0) throw err("#DIV/0!");
        return toNumber(x) / d;
      };
    case "^":
      return (x, y) => power(toNumber(x), toNumber(y));
    case "&":
      return (x, y) => toText(x) + toText(y);
    case "=":
      return (x, y) => compareScalars(x, y) === 0;
    case "<>":
      return (x, y) => compareScalars(x, y) !== 0;
    case "<":
      return (x, y) => compareScalars(x, y) < 0;
    case ">":
      return (x, y) => compareScalars(x, y) > 0;
    case "<=":
      return (x, y) => compareScalars(x, y) <= 0;
    case ">=":
      return (x, y) => compareScalars(x, y) >= 0;
  }
}

/** Excel exponent rules: 0^negative is #DIV/0!, negative base with fractional exponent is #NUM!. */
export function power(base: number, exp: number): number {
  if (base === 0 && exp < 0) throw err("#DIV/0!");
  if (base < 0 && !Number.isInteger(exp)) throw err("#NUM!");
  const r = Math.pow(base, exp);
  if (!Number.isFinite(r)) throw err("#NUM!");
  return r;
}

function callFunction(name: string, argNodes: readonly Node[], env: EvalEnv): EvalValue {
  const spec = lookupFunction(name);
  if (!spec) return err("#NAME?");
  const n = argNodes.length;
  if (n < spec.min || n > spec.max) return err("#VALUE!");
  const cache: Array<EvalValue | undefined> = new Array(n);
  const args: Args = {
    length: n,
    value(i: number): EvalValue {
      const hit = cache[i];
      if (hit !== undefined) return hit;
      const node = argNodes[i];
      const v: EvalValue = node.t === "empty" ? null : evaluate(node, env);
      cache[i] = v;
      return v;
    },
    node: (i: number) => argNodes[i],
    sheet: env.sheet,
    row: env.row,
    col: env.col,
    clock: env.clock,
  };
  try {
    return spec.fn(args);
  } catch (e) {
    if (e instanceof SheetError) return e;
    throw e;
  }
}
