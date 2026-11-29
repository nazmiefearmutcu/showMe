import { colToLetters, MAX_ROWS, partToA1, type CellPart } from "../address";
import type { Node } from "./ast";

const PLAIN_SHEET_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOOKS_LIKE_CELL_RE = /^[A-Za-z]{1,3}\d+$/;

/** Whole-column ranges print as A:B; other ranges as A1:B2. */
function rangeText(a: CellPart, b: CellPart): string {
  if (a.row === 0 && b.row === MAX_ROWS - 1 && a.absRow && b.absRow) {
    const sa = a.absCol ? "$" : "";
    const sb = b.absCol ? "$" : "";
    return `${sa}${colToLetters(a.col)}:${sb}${colToLetters(b.col)}`;
  }
  return `${partToA1(a)}:${partToA1(b)}`;
}

/** Sheet name as it must appear before "!": bare when simple, otherwise single-quoted. */
export function formatSheetName(name: string): string {
  if (PLAIN_SHEET_RE.test(name) && !LOOKS_LIKE_CELL_RE.test(name)) return name;
  return `'${name.replace(/'/g, "''")}'`;
}

/** Serialises an AST back to formula text, with a leading "=". Round-trips parseFormula. */
export function formatFormula(node: Node): string {
  return `=${formatNode(node)}`;
}

export function formatNode(node: Node): string {
  switch (node.t) {
    case "num":
      return String(node.v);
    case "str":
      return `"${node.v.replace(/"/g, '""')}"`;
    case "bool":
      return node.v ? "TRUE" : "FALSE";
    case "err":
      return node.code;
    case "empty":
      return "";
    case "name":
      return node.name;
    case "ref": {
      const prefix = node.sheet !== undefined ? `${formatSheetName(node.sheet)}!` : "";
      const body = node.b ? rangeText(node.a, node.b) : partToA1(node.a);
      return prefix + body;
    }
    case "un":
      return `${node.op}${formatNode(node.x)}`;
    case "pct":
      return `${formatNode(node.x)}%`;
    case "paren":
      return `(${formatNode(node.x)})`;
    case "bin":
      return `${formatNode(node.a)}${node.op}${formatNode(node.b)}`;
    case "call":
      return `${node.name}(${node.args.map(formatNode).join(",")})`;
  }
}
