import { err, isError, Matrix } from "../values";
import {
  type Args,
  collectNumbers,
  finite,
  intArg,
  matrixArg,
  numArg,
  type FunctionSpec,
} from "./args";

/** Excel rounding: halves away from zero, applied on the decimal representation to avoid float drift. */
export function roundHalfAway(x: number, digits: number): number {
  if (!Number.isFinite(x)) throw err("#NUM!");
  const sign = x < 0 ? -1 : 1;
  const shifted = shiftExponent(Math.abs(x), digits);
  const rounded = Math.round(shifted);
  return sign * shiftExponent(rounded, -digits);
}

/** Multiplies x by 10^k using the decimal exponent, so 1.005 * 100 stays exact in decimal. */
export function shiftExponent(x: number, k: number): number {
  const [mantissa, exp] = String(x).split("e");
  return Number(`${mantissa}e${Number(exp ?? 0) + k}`);
}

function truncDigits(x: number, digits: number): number {
  const sign = x < 0 ? -1 : 1;
  return sign * shiftExponent(Math.floor(shiftExponent(Math.abs(x), digits)), -digits);
}

function sumOfProducts(a: Args): number {
  const arrays: Matrix[] = [];
  for (let i = 0; i < a.length; i++) arrays.push(matrixArg(a, i));
  const [first] = arrays;
  for (const m of arrays) {
    if (m.rows !== first.rows || m.cols !== first.cols) throw err("#VALUE!");
  }
  let total = 0;
  for (let r = 0; r < first.rows; r++) {
    for (let c = 0; c < first.cols; c++) {
      let product = 1;
      for (const m of arrays) {
        const cell = m.cells[r][c];
        if (isError(cell)) throw cell;
        // Non-numeric entries count as zero, as in Excel.
        product *= typeof cell === "number" ? cell : 0;
      }
      total += product;
    }
  }
  return total;
}

function unary(f: (x: number) => number): (a: Args) => number {
  return (a) => f(numArg(a, 0));
}

export const MATH_FUNCTIONS: FunctionSpec[] = [
  {
    name: "SUM",
    min: 0,
    max: Infinity,
    fn: (a) => collectNumbers(a).reduce((s, x) => s + x, 0),
  },
  {
    name: "PRODUCT",
    min: 1,
    max: Infinity,
    fn: (a) => {
      const nums = collectNumbers(a);
      return nums.length === 0 ? 0 : nums.reduce((p, x) => p * x, 1);
    },
  },
  { name: "ABS", min: 1, max: 1, fn: unary(Math.abs) },
  { name: "ROUND", min: 2, max: 2, fn: (a) => roundHalfAway(numArg(a, 0), intArg(a, 1)) },
  {
    name: "ROUNDUP",
    min: 2,
    max: 2,
    fn: (a) => {
      const x = numArg(a, 0);
      const d = intArg(a, 1);
      const sign = x < 0 ? -1 : 1;
      return sign * shiftExponent(Math.ceil(shiftExponent(Math.abs(x), d)), -d);
    },
  },
  { name: "ROUNDDOWN", min: 2, max: 2, fn: (a) => truncDigits(numArg(a, 0), intArg(a, 1)) },
  {
    name: "TRUNC",
    min: 1,
    max: 2,
    fn: (a) => truncDigits(numArg(a, 0), a.length > 1 ? intArg(a, 1) : 0),
  },
  { name: "INT", min: 1, max: 1, fn: unary(Math.floor) },
  {
    name: "MOD",
    min: 2,
    max: 2,
    fn: (a) => {
      const n = numArg(a, 0);
      const d = numArg(a, 1);
      if (d === 0) throw err("#DIV/0!");
      return n - d * Math.floor(n / d);
    },
  },
  {
    name: "QUOTIENT",
    min: 2,
    max: 2,
    fn: (a) => {
      const d = numArg(a, 1);
      if (d === 0) throw err("#DIV/0!");
      return Math.trunc(numArg(a, 0) / d);
    },
  },
  {
    name: "POWER",
    min: 2,
    max: 2,
    fn: (a) => {
      const base = numArg(a, 0);
      const exp = numArg(a, 1);
      if (base === 0 && exp < 0) throw err("#DIV/0!");
      if (base < 0 && !Number.isInteger(exp)) throw err("#NUM!");
      return finite(Math.pow(base, exp));
    },
  },
  {
    name: "SQRT",
    min: 1,
    max: 1,
    fn: (a) => {
      const x = numArg(a, 0);
      if (x < 0) throw err("#NUM!");
      return Math.sqrt(x);
    },
  },
  { name: "EXP", min: 1, max: 1, fn: (a) => finite(Math.exp(numArg(a, 0))) },
  {
    name: "LN",
    min: 1,
    max: 1,
    fn: (a) => {
      const x = numArg(a, 0);
      if (x <= 0) throw err("#NUM!");
      return Math.log(x);
    },
  },
  {
    name: "LOG",
    min: 1,
    max: 2,
    fn: (a) => {
      const x = numArg(a, 0);
      const base = a.length > 1 ? numArg(a, 1) : 10;
      if (x <= 0 || base <= 0) throw err("#NUM!");
      if (base === 1) throw err("#DIV/0!");
      return Math.log(x) / Math.log(base);
    },
  },
  {
    name: "LOG10",
    min: 1,
    max: 1,
    fn: (a) => {
      const x = numArg(a, 0);
      if (x <= 0) throw err("#NUM!");
      return Math.log10(x);
    },
  },
  { name: "SIGN", min: 1, max: 1, fn: unary(Math.sign) },
  {
    name: "CEILING",
    min: 1,
    max: 2,
    fn: (a) => {
      const x = numArg(a, 0);
      const sig = a.length > 1 ? numArg(a, 1) : 1;
      if (sig === 0) return 0;
      if (sig < 0 && x > 0) throw err("#NUM!");
      return Math.ceil(x / sig) * sig;
    },
  },
  {
    name: "FLOOR",
    min: 1,
    max: 2,
    fn: (a) => {
      const x = numArg(a, 0);
      const sig = a.length > 1 ? numArg(a, 1) : 1;
      if (sig === 0) throw err("#DIV/0!");
      if (sig < 0 && x > 0) throw err("#NUM!");
      return Math.floor(x / sig) * sig;
    },
  },
  { name: "PI", min: 0, max: 0, fn: () => Math.PI },
  { name: "SUMPRODUCT", min: 1, max: Infinity, fn: sumOfProducts },
  {
    name: "FACT",
    min: 1,
    max: 1,
    fn: (a) => {
      const n = Math.floor(numArg(a, 0));
      if (n < 0 || n > 170) throw err("#NUM!");
      let p = 1;
      for (let i = 2; i <= n; i++) p *= i;
      return p;
    },
  },
  {
    name: "MIN",
    min: 0,
    max: Infinity,
    fn: (a) => {
      const nums = collectNumbers(a);
      return nums.length === 0 ? 0 : Math.min(...nums);
    },
  },
  {
    name: "MAX",
    min: 0,
    max: Infinity,
    fn: (a) => {
      const nums = collectNumbers(a);
      return nums.length === 0 ? 0 : Math.max(...nums);
    },
  },
  {
    name: "EVEN",
    min: 1,
    max: 1,
    fn: (a) => {
      const x = numArg(a, 0);
      const s = x < 0 ? -1 : 1;
      return s * Math.ceil(Math.abs(x) / 2) * 2;
    },
  },
  {
    name: "ODD",
    min: 1,
    max: 1,
    fn: (a) => {
      const x = numArg(a, 0);
      const s = x < 0 ? -1 : 1;
      const m = Math.abs(x);
      let r = Math.ceil(m);
      if (r % 2 === 0) r += 1;
      return s * r;
    },
  },
  { name: "SIN", min: 1, max: 1, fn: unary(Math.sin) },
  { name: "COS", min: 1, max: 1, fn: unary(Math.cos) },
  { name: "TAN", min: 1, max: 1, fn: unary(Math.tan) },
  { name: "ATAN", min: 1, max: 1, fn: unary(Math.atan) },
  {
    name: "ASIN",
    min: 1,
    max: 1,
    fn: (a) => {
      const x = numArg(a, 0);
      if (x < -1 || x > 1) throw err("#NUM!");
      return Math.asin(x);
    },
  },
  {
    name: "ACOS",
    min: 1,
    max: 1,
    fn: (a) => {
      const x = numArg(a, 0);
      if (x < -1 || x > 1) throw err("#NUM!");
      return Math.acos(x);
    },
  },
  { name: "ATAN2", min: 2, max: 2, fn: (a) => Math.atan2(numArg(a, 0), numArg(a, 1)) },
  { name: "RADIANS", min: 1, max: 1, fn: unary((x) => (x * Math.PI) / 180) },
  { name: "DEGREES", min: 1, max: 1, fn: unary((x) => (x * 180) / Math.PI) },
];
