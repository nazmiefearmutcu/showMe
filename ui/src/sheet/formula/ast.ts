import type { CellPart } from "../address";
import type { ErrorCode } from "../values";

export type BinOp =
  "+" | "-" | "*" | "/" | "^" | "&" | "=" | "<>" | "<" | ">" | "<=" | ">=";

/** A cell or range reference. `b` is present for ranges, with `a` the top-left corner. */
export interface RefNode {
  readonly t: "ref";
  readonly sheet?: string;
  readonly a: CellPart;
  readonly b?: CellPart;
}

export type Node =
  | { readonly t: "num"; readonly v: number }
  | { readonly t: "str"; readonly v: string }
  | { readonly t: "bool"; readonly v: boolean }
  | { readonly t: "err"; readonly code: ErrorCode }
  | { readonly t: "empty" }
  | { readonly t: "name"; readonly name: string }
  | RefNode
  | { readonly t: "un"; readonly op: "-" | "+"; readonly x: Node }
  | { readonly t: "pct"; readonly x: Node }
  | { readonly t: "paren"; readonly x: Node }
  | { readonly t: "bin"; readonly op: BinOp; readonly a: Node; readonly b: Node }
  | { readonly t: "call"; readonly name: string; readonly args: readonly Node[] };

/** Thrown for formulas that cannot be parsed. The workbook keeps its previous content. */
export class FormulaParseError extends Error {
  readonly position: number;

  constructor(message: string, position: number) {
    super(message);
    this.name = "FormulaParseError";
    this.position = position;
  }
}
