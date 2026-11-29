import type { CellPart } from "../address";
import { type BinOp, FormulaParseError, type Node } from "./ast";
import { type Token, tokenize } from "./tokenize";

/*
 * Pratt parser. Binding powers, lowest to highest (Excel order):
 *   comparison (= <> < > <= >=)  1
 *   concatenation (&)            2
 *   additive (+ -)               3
 *   multiplicative (* /)         4
 *   exponent (^, left assoc.)    5
 *   unary (-x, +x)               6   so -2^2 = 4 as in Excel
 *   percent (x%)                 7
 */

const BINARY_BP: Record<string, { bp: number; op: BinOp }> = {
  "=": { bp: 1, op: "=" },
  "<>": { bp: 1, op: "<>" },
  "<": { bp: 1, op: "<" },
  ">": { bp: 1, op: ">" },
  "<=": { bp: 1, op: "<=" },
  ">=": { bp: 1, op: ">=" },
  "&": { bp: 2, op: "&" },
  "+": { bp: 3, op: "+" },
  "-": { bp: 3, op: "-" },
  "*": { bp: 4, op: "*" },
  "/": { bp: 4, op: "/" },
  "^": { bp: 5, op: "^" },
};

const UNARY_BP = 6;
const PERCENT_BP = 7;

class Parser {
  private readonly tokens: Token[];
  private i = 0;
  private readonly length: number;

  constructor(tokens: Token[], length: number) {
    this.tokens = tokens;
    this.length = length;
  }

  private peek(): Token | undefined {
    return this.tokens[this.i];
  }

  private next(): Token {
    const t = this.tokens[this.i];
    if (!t) throw new FormulaParseError("Unexpected end of formula", this.length);
    this.i++;
    return t;
  }

  parseTop(): Node {
    if (this.tokens.length === 0) throw new FormulaParseError("Empty formula", 0);
    const node = this.parseExpr(0);
    const extra = this.peek();
    if (extra) throw new FormulaParseError("Unexpected token", extra.pos);
    return node;
  }

  private parseExpr(minBp: number): Node {
    let left = this.parsePrefix();
    for (;;) {
      const t = this.peek();
      if (!t) break;
      if (t.k === "op" && t.v === "%") {
        if (PERCENT_BP <= minBp) break;
        this.next();
        left = { t: "pct", x: left };
        continue;
      }
      if (t.k !== "op") break;
      const info = BINARY_BP[t.v];
      if (!info || info.bp <= minBp) break;
      this.next();
      // Left associative: the right side only takes operators that bind tighter.
      const right = this.parseExpr(info.bp);
      left = { t: "bin", op: info.op, a: left, b: right };
    }
    return left;
  }

  private parsePrefix(): Node {
    const t = this.next();
    switch (t.k) {
      case "num":
        return { t: "num", v: t.v };
      case "str":
        return { t: "str", v: t.v };
      case "bool":
        return { t: "bool", v: t.v };
      case "err":
        return { t: "err", code: t.code };
      case "name":
        return { t: "name", name: t.v };
      case "ref":
        if (t.b) {
          const [a, b] = normaliseRange(t.a, t.b);
          return { t: "ref", sheet: t.sheet, a, b };
        }
        return { t: "ref", sheet: t.sheet, a: t.a };
      case "func": {
        // The tokenizer leaves "(" as its own token after a function name.
        const open = this.next();
        if (open.k !== "(") throw new FormulaParseError("Expected (", open.pos);
        return this.parseCall(t.v);
      }
      case "(": {
        const inner = this.parseExpr(0);
        const close = this.next();
        if (close.k !== ")") throw new FormulaParseError("Expected )", close.pos);
        return { t: "paren", x: inner };
      }
      case "op":
        if (t.v === "-" || t.v === "+") {
          return { t: "un", op: t.v, x: this.parseExpr(UNARY_BP) };
        }
        throw new FormulaParseError(`Unexpected operator ${t.v}`, t.pos);
      default:
        throw new FormulaParseError("Unexpected token", t.pos);
    }
  }

  private parseCall(name: string): Node {
    const args: Node[] = [];
    const first = this.peek();
    if (first?.k === ")") {
      this.next();
      return { t: "call", name, args };
    }
    for (;;) {
      const t = this.peek();
      if (!t) throw new FormulaParseError("Unclosed function call", this.length);
      if (t.k === "," || t.k === ")") {
        args.push({ t: "empty" });
      } else {
        args.push(this.parseExpr(0));
      }
      const sep = this.next();
      if (sep.k === ")") break;
      if (sep.k !== ",") throw new FormulaParseError("Expected , or )", sep.pos);
    }
    return { t: "call", name, args };
  }
}

/**
 * Stores a range as [topLeft, bottomRight] whatever order the corners were typed in.
 * Each output corner keeps the $ flags of the typed corner that supplied its row or column.
 */
function normaliseRange(p: CellPart, q: CellPart): [CellPart, CellPart] {
  const topIsP = p.row <= q.row;
  const leftIsP = p.col <= q.col;
  const top = topIsP ? p : q;
  const bottom = topIsP ? q : p;
  const left = leftIsP ? p : q;
  const right = leftIsP ? q : p;
  return [
    { row: top.row, col: left.col, absRow: top.absRow, absCol: left.absCol },
    { row: bottom.row, col: right.col, absRow: bottom.absRow, absCol: right.absCol },
  ];
}

/** Parses a formula with or without its leading "=". */
export function parseFormula(text: string): Node {
  const body = text.startsWith("=") ? text.slice(1) : text;
  const offset = text.startsWith("=") ? 1 : 0;
  const tokens = tokenize(body).map((t) => ({ ...t, pos: t.pos + offset }));
  const parser = new Parser(tokens, text.length);
  return parser.parseTop();
}
