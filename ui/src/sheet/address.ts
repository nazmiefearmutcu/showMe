/**
 * A1 addressing helpers for the spreadsheet engine.
 *
 * Rows and columns are 0-based internally. A1 text is 1-based for rows and
 * letter-based for columns (A = 0, Z = 25, AA = 26, XFD = 16383).
 */

export const MAX_ROWS = 1_048_576;
export const MAX_COLS = 16_384;

/** Inclusive, normalised rectangle of cells (r1 <= r2, c1 <= c2). */
export interface Box {
  readonly r1: number;
  readonly c1: number;
  readonly r2: number;
  readonly c2: number;
}

/** One corner of a reference, with `$` absolute flags as typed. */
export interface CellPart {
  readonly row: number;
  readonly col: number;
  readonly absRow: boolean;
  readonly absCol: boolean;
}

export function colToLetters(col: number): string {
  if (!Number.isInteger(col) || col < 0 || col >= MAX_COLS) {
    throw new RangeError(`column out of range: ${col}`);
  }
  let n = col + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** Returns the 0-based column index for letters such as "A" or "AB", or -1 when invalid. */
export function lettersToCol(letters: string): number {
  const upper = letters.toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(upper)) return -1;
  let n = 0;
  for (let i = 0; i < upper.length; i++) {
    n = n * 26 + (upper.charCodeAt(i) - 64);
  }
  const col = n - 1;
  return col < MAX_COLS ? col : -1;
}

export function toA1(row: number, col: number, absRow = false, absCol = false): string {
  return `${absCol ? "$" : ""}${colToLetters(col)}${absRow ? "$" : ""}${row + 1}`;
}

const CELL_RE = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/;

/** Parses a single A1 cell reference such as "B7", "$B$7". Returns null when invalid. */
export function parseCellPart(text: string): CellPart | null {
  const m = CELL_RE.exec(text);
  if (!m) return null;
  const col = lettersToCol(m[2]);
  const rowNum = Number(m[4]);
  if (col < 0 || !Number.isInteger(rowNum) || rowNum < 1 || rowNum > MAX_ROWS) return null;
  return { row: rowNum - 1, col, absRow: m[3] === "$", absCol: m[1] === "$" };
}

export function partToA1(part: CellPart): string {
  return toA1(part.row, part.col, part.absRow, part.absCol);
}

/** Normalised box from two corners (order independent). */
export function boxOf(
  a: { row: number; col: number },
  b: { row: number; col: number },
): Box {
  return {
    r1: Math.min(a.row, b.row),
    c1: Math.min(a.col, b.col),
    r2: Math.max(a.row, b.row),
    c2: Math.max(a.col, b.col),
  };
}

export function boxToA1(box: Box): string {
  const a = toA1(box.r1, box.c1);
  if (box.r1 === box.r2 && box.c1 === box.c2) return a;
  return `${a}:${toA1(box.r2, box.c2)}`;
}

export function boxContains(box: Box, row: number, col: number): boolean {
  return row >= box.r1 && row <= box.r2 && col >= box.c1 && col <= box.c2;
}

export function boxCellCount(box: Box): number {
  return (box.r2 - box.r1 + 1) * (box.c2 - box.c1 + 1);
}
