/**
 * Cell value model: scalars, error values, rectangular matrices returned by
 * range references, and the Excel coercion and comparison rules.
 *
 * Errors are thrown inside evaluation (so they short-circuit like Excel) and
 * returned as values at the top level and inside cached cells.
 */

export type ErrorCode =
  "#NULL!" | "#DIV/0!" | "#VALUE!" | "#REF!" | "#NAME?" | "#NUM!" | "#N/A" | "#CYCLE!";

export const ERROR_CODES: readonly ErrorCode[] = [
  "#NULL!",
  "#DIV/0!",
  "#VALUE!",
  "#REF!",
  "#NAME?",
  "#NUM!",
  "#N/A",
  "#CYCLE!",
];

export class SheetError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode) {
    super(code);
    this.name = "SheetError";
    this.code = code;
  }
}

/** Rectangular result of a range reference. `cells[row][col]`. */
export class Matrix {
  readonly rows: number;
  readonly cols: number;
  readonly cells: Scalar[][];

  constructor(cells: Scalar[][]) {
    this.rows = cells.length;
    this.cols = cells.length === 0 ? 0 : cells[0].length;
    this.cells = cells;
  }
}

export type Scalar = number | string | boolean | null | SheetError;
export type EvalValue = Scalar | Matrix;

export function isError(v: unknown): v is SheetError {
  return v instanceof SheetError;
}

export function isMatrix(v: unknown): v is Matrix {
  return v instanceof Matrix;
}

export function err(code: ErrorCode): SheetError {
  return new SheetError(code);
}

const NUMBER_TEXT_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Parses numeric text the way Excel coerces it in arithmetic. Returns null when not numeric. */
export function parseNumberText(text: string): number | null {
  const t = text.trim();
  if (!NUMBER_TEXT_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Scalar to number for arithmetic. Throws SheetError on error values or non-numeric text. */
export function toNumber(v: Scalar): number {
  if (isError(v)) throw v;
  if (typeof v === "number") return v;
  if (v === null) return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  const n = parseNumberText(v);
  if (n === null) throw err("#VALUE!");
  return n;
}

/** Scalar to text for concatenation and text functions. Throws on error values. */
export function toText(v: Scalar): string {
  if (isError(v)) throw v;
  if (v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return formatNumber(v);
}

/** Scalar to boolean for logical functions. Throws on error values or unparseable text. */
export function toBool(v: Scalar): boolean {
  if (isError(v)) throw v;
  if (typeof v === "boolean") return v;
  if (v === null) return false;
  if (typeof v === "number") return v !== 0;
  const upper = v.trim().toUpperCase();
  if (upper === "TRUE") return true;
  if (upper === "FALSE") return false;
  throw err("#VALUE!");
}

/** Excel "General" number text: integers as-is, otherwise up to 15 significant digits. */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) throw err("#NUM!");
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const rounded = Number(n.toPrecision(15));
  return String(rounded);
}

/** Display text for any value. Never throws: error values show their code. */
export function formatValue(v: Scalar): string {
  if (isError(v)) return v.code;
  if (v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return formatNumber(v);
}

const TYPE_RANK = { number: 0, string: 1, boolean: 2 } as const;

/**
 * Excel ordering: numbers < text < booleans. Text compares case-insensitively.
 * Empty cells adopt the type of the other operand (0, "" or FALSE).
 * Returns a negative, zero or positive number. Throws if either side is an error.
 */
export function compareScalars(a: Scalar, b: Scalar): number {
  if (isError(a)) throw a;
  if (isError(b)) throw b;
  let x: Scalar = a;
  let y: Scalar = b;
  if (x === null) x = emptyLike(y);
  if (y === null) y = emptyLike(x);
  if (x === null || y === null) return 0;
  const rx = TYPE_RANK[typeof x as "number" | "string" | "boolean"];
  const ry = TYPE_RANK[typeof y as "number" | "string" | "boolean"];
  if (rx !== ry) return rx - ry;
  if (typeof x === "number" && typeof y === "number") return x - y;
  if (typeof x === "string" && typeof y === "string") {
    const lx = x.toLowerCase();
    const ly = y.toLowerCase();
    return lx < ly ? -1 : lx > ly ? 1 : 0;
  }
  return Number(x) - Number(y);
}

function emptyLike(v: Scalar): Scalar {
  if (typeof v === "number") return 0;
  if (typeof v === "string") return "";
  if (typeof v === "boolean") return false;
  return null;
}

/** Excel equality (case-insensitive text, empty equals 0 / "" / FALSE). */
export function scalarsEqual(a: Scalar, b: Scalar): boolean {
  return compareScalars(a, b) === 0;
}
