import { type CellPart, lettersToCol, MAX_ROWS } from "../address";
import { type ErrorCode, ERROR_CODES } from "../values";
import { FormulaParseError } from "./ast";

export type Token =
  | { readonly k: "num"; readonly v: number; readonly pos: number }
  | { readonly k: "str"; readonly v: string; readonly pos: number }
  | { readonly k: "bool"; readonly v: boolean; readonly pos: number }
  | { readonly k: "err"; readonly code: ErrorCode; readonly pos: number }
  | {
      readonly k: "ref";
      readonly sheet?: string;
      readonly a: CellPart;
      readonly b?: CellPart;
      readonly pos: number;
    }
  | { readonly k: "name"; readonly v: string; readonly pos: number }
  | { readonly k: "func"; readonly v: string; readonly pos: number }
  | { readonly k: "op"; readonly v: string; readonly pos: number }
  | { readonly k: "(" | ")" | ","; readonly pos: number };

const NUMBER_RE = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/;
const SHEET_RE = /^([A-Za-z_][A-Za-z0-9_.]*)!/;
const CELL_RE = /^\$?[A-Za-z]{1,3}\$?\d+/;
const WORD_RE = /^[A-Za-z_][A-Za-z0-9_.]*/;
const COLUMN_RANGE_RE = /^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})/;
const ERROR_RE = /^#(NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A)/;
const OPS2 = ["<>", "<=", ">="];
const OPS1 = ["+", "-", "*", "/", "^", "&", "=", "<", ">", "%"];

function parseLoose(text: string): CellPart | null {
  const m = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/.exec(text);
  if (!m) return null;
  const col = lettersToCol(m[2]);
  const row = Number(m[4]);
  if (col < 0 || row < 1 || row > MAX_ROWS) return null;
  return { row: row - 1, col, absRow: m[3] === "$", absCol: m[1] === "$" };
}

/** Reads a cell reference at `pos` (no range). Returns the part and its length, or null. */
function readCell(src: string, pos: number): { part: CellPart; len: number } | null {
  const m = CELL_RE.exec(src.slice(pos));
  if (!m) return null;
  const part = parseLoose(m[0]);
  if (!part) return null;
  return { part, len: m[0].length };
}

/**
 * Reads a whole-column range such as `A:A` or `$B:$D` at `pos`. It spans every row, so its row
 * bounds are fixed (absolute) and the end is the last grid row. Returns null when not a column range.
 */
function readColumnRange(
  src: string,
  pos: number,
): { a: CellPart; b: CellPart; len: number } | null {
  const m = COLUMN_RANGE_RE.exec(src.slice(pos));
  if (!m) return null;
  const end = pos + m[0].length;
  if (/[A-Za-z0-9_.(]/.test(src[end] ?? "")) return null;
  const c1 = lettersToCol(m[2]);
  const c2 = lettersToCol(m[4]);
  if (c1 < 0 || c2 < 0) return null;
  return {
    a: { row: 0, col: c1, absRow: true, absCol: m[1] === "$" },
    b: { row: MAX_ROWS - 1, col: c2, absRow: true, absCol: m[3] === "$" },
    len: m[0].length,
  };
}

/** Reads `A1`, `A1:B2` or `A:B` at `pos`, pushing a ref token. Returns the new position. */
function readRef(
  src: string,
  pos: number,
  sheet: string | undefined,
  out: Token[],
  startPos: number,
): number {
  const columns = readColumnRange(src, pos);
  if (columns) {
    out.push({ k: "ref", sheet, a: columns.a, b: columns.b, pos: startPos });
    return pos + columns.len;
  }
  const first = readCell(src, pos);
  if (!first) throw new FormulaParseError("Invalid reference", pos);
  let end = pos + first.len;
  let second: CellPart | undefined;
  if (src[end] === ":") {
    const next = readCell(src, end + 1);
    if (!next) throw new FormulaParseError("Invalid range", end);
    second = next.part;
    end = end + 1 + next.len;
  }
  if (/[A-Za-z0-9_.(]/.test(src[end] ?? ""))
    throw new FormulaParseError("Invalid reference", pos);
  out.push({ k: "ref", sheet, a: first.part, b: second, pos: startPos });
  return end;
}

/** Reads a quoted token body starting after the opening quote. Doubled quotes escape. */
function readQuoted(
  src: string,
  start: number,
  quote: string,
): { text: string; end: number } | null {
  let text = "";
  let i = start;
  while (i < src.length) {
    if (src[i] === quote) {
      if (src[i + 1] === quote) {
        text += quote;
        i += 2;
        continue;
      }
      return { text, end: i + 1 };
    }
    text += src[i];
    i++;
  }
  return null;
}

/**
 * Tokenises a formula body (without the leading "="). Ranges fold into one
 * "ref" token and sheet prefixes (Sheet2!A1, 'My sheet'!A1:B2) attach to it.
 */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let pos = 0;
  while (pos < src.length) {
    const ch = src[pos];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      pos++;
      continue;
    }
    const rest = src.slice(pos);

    if (/\d/.test(ch) || (ch === "." && /\d/.test(src[pos + 1] ?? ""))) {
      const m = NUMBER_RE.exec(rest);
      if (!m) throw new FormulaParseError("Invalid number", pos);
      out.push({ k: "num", v: Number(m[0]), pos });
      pos += m[0].length;
      continue;
    }
    if (ch === '"') {
      const q = readQuoted(src, pos + 1, '"');
      if (!q) throw new FormulaParseError("Unterminated text", pos);
      out.push({ k: "str", v: q.text, pos });
      pos = q.end;
      continue;
    }
    if (ch === "#") {
      const m = ERROR_RE.exec(rest.toUpperCase());
      if (!m) throw new FormulaParseError("Unknown error literal", pos);
      const code = `#${m[1]}` as ErrorCode;
      if (!ERROR_CODES.includes(code))
        throw new FormulaParseError("Unknown error literal", pos);
      out.push({ k: "err", code, pos });
      pos += m[0].length;
      continue;
    }
    if (ch === "'") {
      const q = readQuoted(src, pos + 1, "'");
      if (!q || src[q.end] !== "!")
        throw new FormulaParseError("Invalid quoted sheet name", pos);
      const start = pos;
      pos = readRef(src, q.end + 1, q.text, out, start);
      continue;
    }
    if (OPS2.includes(src.slice(pos, pos + 2))) {
      out.push({ k: "op", v: src.slice(pos, pos + 2), pos });
      pos += 2;
      continue;
    }
    if (OPS1.includes(ch)) {
      out.push({ k: "op", v: ch, pos });
      pos++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === ",") {
      out.push({ k: ch, pos });
      pos++;
      continue;
    }
    if (ch === "$" || /[A-Za-z_]/.test(ch)) {
      const sheetMatch = SHEET_RE.exec(rest);
      if (sheetMatch) {
        const start = pos;
        pos = readRef(src, pos + sheetMatch[0].length, sheetMatch[1], out, start);
        continue;
      }
      if (readColumnRange(src, pos)) {
        pos = readRef(src, pos, undefined, out, pos);
        continue;
      }
      const cell = readCell(src, pos);
      if (cell && !/[A-Za-z0-9_.(]/.test(src[pos + cell.len] ?? "")) {
        pos = readRef(src, pos, undefined, out, pos);
        continue;
      }
      const w = WORD_RE.exec(rest);
      if (!w) throw new FormulaParseError("Unexpected character", pos);
      const word = w[0];
      const upper = word.toUpperCase();
      if (src[pos + word.length] === "(") {
        out.push({ k: "func", v: upper, pos });
      } else if (upper === "TRUE" || upper === "FALSE") {
        out.push({ k: "bool", v: upper === "TRUE", pos });
      } else {
        out.push({ k: "name", v: word, pos });
      }
      pos += word.length;
      continue;
    }
    throw new FormulaParseError(`Unexpected character "${ch}"`, pos);
  }
  return out;
}
