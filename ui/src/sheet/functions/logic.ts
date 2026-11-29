import {
  err,
  type EvalValue,
  isError,
  isMatrix,
  type Scalar,
  scalarsEqual,
  SheetError,
  toBool,
} from "../values";
import { type Args, flatValues, type FunctionSpec, numArg, scalarArg } from "./args";

/** Argument value that an empty argument slot stands for (0 in IF, as in Excel). */
function valueOrZero(a: Args, i: number): EvalValue {
  return a.node(i).t === "empty" ? 0 : a.value(i);
}

/** Scalar of argument i, with an error (raised or stored) returned as a value. */
function probe(a: Args, i: number): Scalar {
  try {
    return scalarArg(a, i);
  } catch (e) {
    if (e instanceof SheetError) return e;
    throw e;
  }
}

/** Logical values of all arguments. Range cells contribute booleans and numbers only. */
function logicalValues(a: Args): boolean[] {
  const out: boolean[] = [];
  for (let i = 0; i < a.length; i++) {
    const v = a.value(i);
    if (isMatrix(v)) {
      for (const c of flatValues(v)) {
        if (isError(c)) throw c;
        if (typeof c === "boolean" || typeof c === "number")
          out.push(c !== false && c !== 0);
      }
    } else {
      out.push(toBool(v));
    }
  }
  if (out.length === 0) throw err("#VALUE!");
  return out;
}

/** Lazy IFERROR-style helper: returns the fallback when the primary raises or holds the matched error. */
function fallbackOn(a: Args, matches: (e: SheetError) => boolean): EvalValue {
  try {
    const v = a.value(0);
    if (isError(v) && matches(v)) return a.value(1);
    return v;
  } catch (e) {
    if (e instanceof SheetError && matches(e)) return a.value(1);
    throw e;
  }
}

export const LOGIC_FUNCTIONS: FunctionSpec[] = [
  {
    name: "IF",
    min: 1,
    max: 3,
    fn: (a) => {
      if (toBool(scalarArg(a, 0))) return a.length > 1 ? valueOrZero(a, 1) : true;
      return a.length > 2 ? valueOrZero(a, 2) : false;
    },
  },
  {
    name: "IFERROR",
    min: 2,
    max: 2,
    fn: (a) => fallbackOn(a, () => true),
  },
  {
    name: "IFNA",
    min: 2,
    max: 2,
    fn: (a) => fallbackOn(a, (e) => e.code === "#N/A"),
  },
  {
    name: "IFS",
    min: 2,
    max: Infinity,
    fn: (a) => {
      if (a.length % 2 !== 0) throw err("#VALUE!");
      for (let i = 0; i < a.length; i += 2) {
        if (toBool(scalarArg(a, i))) return a.value(i + 1);
      }
      throw err("#N/A");
    },
  },
  {
    name: "SWITCH",
    min: 3,
    max: Infinity,
    fn: (a) => {
      const expr = scalarArg(a, 0);
      const hasDefault = (a.length - 1) % 2 === 1;
      const lastPair = hasDefault ? a.length - 2 : a.length;
      for (let i = 1; i < lastPair; i += 2) {
        if (scalarsEqual(expr, scalarArg(a, i))) return a.value(i + 1);
      }
      if (hasDefault) return a.value(a.length - 1);
      throw err("#N/A");
    },
  },
  {
    name: "AND",
    min: 1,
    max: Infinity,
    fn: (a) => logicalValues(a).every(Boolean),
  },
  {
    name: "OR",
    min: 1,
    max: Infinity,
    fn: (a) => logicalValues(a).some(Boolean),
  },
  {
    name: "XOR",
    min: 1,
    max: Infinity,
    fn: (a) => logicalValues(a).filter(Boolean).length % 2 === 1,
  },
  { name: "NOT", min: 1, max: 1, fn: (a) => !toBool(scalarArg(a, 0)) },
  { name: "NA", min: 0, max: 0, fn: () => err("#N/A") },
  { name: "TRUE", min: 0, max: 0, fn: () => true },
  { name: "FALSE", min: 0, max: 0, fn: () => false },
  { name: "ISNUMBER", min: 1, max: 1, fn: (a) => typeof probe(a, 0) === "number" },
  { name: "ISTEXT", min: 1, max: 1, fn: (a) => typeof probe(a, 0) === "string" },
  { name: "ISLOGICAL", min: 1, max: 1, fn: (a) => typeof probe(a, 0) === "boolean" },
  { name: "ISBLANK", min: 1, max: 1, fn: (a) => probe(a, 0) === null },
  { name: "ISERROR", min: 1, max: 1, fn: (a) => isError(probe(a, 0)) },
  {
    name: "ISNA",
    min: 1,
    max: 1,
    fn: (a) => {
      const v = probe(a, 0);
      return isError(v) && v.code === "#N/A";
    },
  },
  {
    name: "ISERR",
    min: 1,
    max: 1,
    fn: (a) => {
      const v = probe(a, 0);
      return isError(v) && v.code !== "#N/A";
    },
  },
  { name: "ISEVEN", min: 1, max: 1, fn: (a) => Math.trunc(numArg(a, 0)) % 2 === 0 },
  { name: "ISODD", min: 1, max: 1, fn: (a) => Math.trunc(numArg(a, 0)) % 2 !== 0 },
];
