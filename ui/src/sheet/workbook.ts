import { type Box, boxContains, MAX_COLS, MAX_ROWS, toA1 } from "./address";
import { type EvalEnv, evaluateScalar, type Resolver } from "./formula/evaluate";
import type { Node } from "./formula/ast";
import { formatFormula } from "./formula/format";
import { parseFormula } from "./formula/parse";
import {
  collectRefs,
  deleteInterval,
  insertInterval,
  rewriteForStructure,
  rewriteRefs,
  shiftForPaste,
  type Axis,
} from "./formula/rewrite";
import { err, formatValue, isError, Matrix, parseNumberText, type Scalar } from "./values";

/** What a cell holds as typed or pasted: text, a number, a boolean, a formula ("=...") or nothing. */
export type RawInput = string | number | boolean | null;

/** Rule violations the user can fix (bad sheet name, deleting the last sheet). */
export class SheetOpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SheetOpError";
  }
}

export interface CellView {
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
  readonly raw: RawInput;
  readonly value: Scalar;
}

export interface ClipCell {
  readonly raw: RawInput;
  readonly value: Scalar;
}

/** A copied block. Formulas keep their text and are shifted on paste. */
export interface Clip {
  readonly sheet: string;
  readonly r1: number;
  readonly c1: number;
  readonly rows: number;
  readonly cols: number;
  readonly cells: ReadonlyArray<ReadonlyArray<ClipCell>>;
}

export interface FindHit {
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
}

export interface FindOptions {
  readonly sheet?: string;
  readonly matchCase?: boolean;
  readonly wholeCell?: boolean;
  readonly inFormulas?: boolean;
}

export interface WorkbookSnapshot {
  readonly sheets: readonly string[];
  readonly cells: ReadonlyArray<{
    readonly sheet: string;
    readonly row: number;
    readonly col: number;
    readonly raw: RawInput;
  }>;
}

interface Dep {
  readonly key: string;
  readonly r1: number;
  readonly c1: number;
  readonly r2: number;
  readonly c2: number;
}

interface Cell {
  sheetKey: string;
  sheet: string;
  row: number;
  col: number;
  raw: RawInput;
  ast?: Node;
  deps: Dep[];
  value: Scalar;
}

const MAX_SHEET_NAME = 31;
const BAD_SHEET_CHARS = /[[\]:*?/\\]/;

export function sheetKeyOf(name: string): string {
  return name.toLowerCase();
}

/** Validates a sheet name the way Excel does (31 chars, no []:*?/\, no leading or trailing apostrophe). */
export function validateSheetName(
  name: string,
  existing: readonly string[],
  except?: string,
): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new SheetOpError("Sheet name cannot be empty");
  if (trimmed.length > MAX_SHEET_NAME)
    throw new SheetOpError(`Sheet name is longer than ${MAX_SHEET_NAME} characters`);
  if (BAD_SHEET_CHARS.test(trimmed))
    throw new SheetOpError("Sheet name cannot contain []:*?/\\");
  if (trimmed.startsWith("'") || trimmed.endsWith("'"))
    throw new SheetOpError("Sheet name cannot start or end with '");
  const key = sheetKeyOf(trimmed);
  for (const n of existing) {
    if (except !== undefined && sheetKeyOf(n) === sheetKeyOf(except)) continue;
    if (sheetKeyOf(n) === key)
      throw new SheetOpError(`A sheet named "${trimmed}" already exists`);
  }
  return trimmed;
}

/** Turns typed text into a stored value. "=..." is a formula; numbers, TRUE/FALSE and percentages parse. */
export function parseInput(input: string | number | boolean | null): RawInput {
  if (typeof input === "number" && !Number.isFinite(input)) {
    throw new SheetOpError("A cell can only hold a finite number");
  }
  if (input === null || typeof input !== "string") return input;
  if (input === "") return null;
  if (input.startsWith("=")) return input;
  if (input.startsWith("'")) return input.slice(1);
  const upper = input.trim().toUpperCase();
  if (upper === "TRUE") return true;
  if (upper === "FALSE") return false;
  const n = parseNumberText(input);
  if (n !== null) return n;
  const pct = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))%\s*$/.exec(input);
  if (pct) {
    const p = parseNumberText(pct[1]);
    if (p !== null) return p / 100;
  }
  return input;
}

function cellKey(key: string, row: number, col: number): string {
  return `${key}|${row}|${col}`;
}

function inDep(d: Dep, key: string, row: number, col: number): boolean {
  return d.key === key && row >= d.r1 && row <= d.r2 && col >= d.c1 && col <= d.c2;
}

export interface WorkbookOptions {
  readonly sheets?: readonly string[];
  readonly clock?: () => Date;
}

/**
 * Multi-sheet workbook. Holds raw inputs and cached values, and keeps the cached
 * values current: each edit recalculates only the formulas that depend on it, in
 * dependency order, and marks true cycles #CYCLE!.
 */
export class Workbook implements Resolver {
  private names: string[];
  private cells = new Map<string, Cell>();
  private readonly clock: () => Date;

  constructor(options: WorkbookOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
    const initial = options.sheets?.length ? [...options.sheets] : ["Sheet1"];
    this.names = [];
    for (const n of initial) {
      this.names.push(validateSheetName(n, this.names));
    }
  }

  get sheetNames(): readonly string[] {
    return this.names;
  }

  hasSheet(name: string): boolean {
    return this.indexOfSheet(name) >= 0;
  }

  private indexOfSheet(name: string): number {
    const key = sheetKeyOf(name);
    return this.names.findIndex((n) => sheetKeyOf(n) === key);
  }

  private requireSheet(name: string): string {
    const idx = this.indexOfSheet(name);
    if (idx < 0) throw new SheetOpError(`No sheet named "${name}"`);
    return this.names[idx];
  }

  /** Adds a sheet (default name SheetN). Returns its name. */
  addSheet(name?: string): string {
    let candidate = name;
    if (candidate === undefined) {
      let n = this.names.length + 1;
      while (this.hasSheet(`Sheet${n}`)) n++;
      candidate = `Sheet${n}`;
    }
    const clean = validateSheetName(candidate, this.names);
    this.names.push(clean);
    this.recalcAll();
    return clean;
  }

  /** Renames a sheet and rewrites every formula that referred to it. */
  renameSheet(from: string, to: string): void {
    const current = this.requireSheet(from);
    const clean = validateSheetName(to, this.names, current);
    const oldKey = sheetKeyOf(current);
    const newKey = sheetKeyOf(clean);
    this.names[this.indexOfSheet(current)] = clean;
    const next = new Map<string, Cell>();
    for (const c of this.cells.values()) {
      if (c.sheetKey === oldKey) {
        c.sheetKey = newKey;
        c.sheet = clean;
      }
      next.set(cellKey(c.sheetKey, c.row, c.col), c);
    }
    this.cells = next;
    this.rewriteAll((ref) =>
      ref.sheet !== undefined && sheetKeyOf(ref.sheet) === oldKey
        ? { ...ref, sheet: clean }
        : ref,
    );
    this.recalcAll();
  }

  /** Deletes a sheet. Formulas that referred to it show #REF!. The last sheet cannot be deleted. */
  deleteSheet(name: string): void {
    const current = this.requireSheet(name);
    if (this.names.length === 1) throw new SheetOpError("Cannot delete the last sheet");
    const key = sheetKeyOf(current);
    this.names = this.names.filter((n) => sheetKeyOf(n) !== key);
    for (const [k, c] of [...this.cells]) {
      if (c.sheetKey === key) this.cells.delete(k);
    }
    this.rewriteAll((ref) =>
      ref.sheet !== undefined && sheetKeyOf(ref.sheet) === key ? null : ref,
    );
    this.recalcAll();
  }

  /** Writes one cell. Throws FormulaParseError for a formula that cannot be parsed; nothing changes then. */
  setCell(
    sheet: string,
    row: number,
    col: number,
    input: string | number | boolean | null,
  ): void {
    const name = this.requireSheet(sheet);
    this.checkBounds(row, col);
    const raw = parseInput(input);
    const key = sheetKeyOf(name);
    this.writeCell(key, name, row, col, raw);
    this.recalcFrom([{ key, row, col }]);
  }

  /** Clears every cell in a box. */
  clearBox(sheet: string, box: Box): void {
    const name = this.requireSheet(sheet);
    const key = sheetKeyOf(name);
    const seeds: Array<{ key: string; row: number; col: number }> = [];
    for (const [k, c] of [...this.cells]) {
      if (c.sheetKey === key && boxContains(box, c.row, c.col)) {
        this.cells.delete(k);
        seeds.push({ key, row: c.row, col: c.col });
      }
    }
    this.recalcFrom(seeds);
  }

  getCell(sheet: string, row: number, col: number): CellView | undefined {
    const name = this.requireSheet(sheet);
    const c = this.cells.get(cellKey(sheetKeyOf(name), row, col));
    if (!c) return undefined;
    return { sheet: name, row, col, raw: c.raw, value: c.value };
  }

  /** Computed value of a cell (null when empty). Errors come back as SheetError values. */
  getValue(sheet: string, row: number, col: number): Scalar {
    return this.getCell(sheet, row, col)?.value ?? null;
  }

  /** Display text of a cell (formatted value, or the error code). */
  getText(sheet: string, row: number, col: number): string {
    return formatValue(this.getValue(sheet, row, col));
  }

  /** Smallest box containing every non-empty cell of a sheet, or null when empty. */
  usedBox(sheet: string): Box | null {
    const key = sheetKeyOf(this.requireSheet(sheet));
    let box: Box | null = null;
    for (const c of this.cells.values()) {
      if (c.sheetKey !== key) continue;
      box = box
        ? {
            r1: Math.min(box.r1, c.row),
            c1: Math.min(box.c1, c.col),
            r2: Math.max(box.r2, c.row),
            c2: Math.max(box.c2, c.col),
          }
        : { r1: c.row, c1: c.col, r2: c.row, c2: c.col };
    }
    return box;
  }

  /** Display text rows of a box, for CSV and XLSX export. */
  rowsOf(sheet: string, box: Box): string[][] {
    const out: string[][] = [];
    for (let r = box.r1; r <= box.r2; r++) {
      const line: string[] = [];
      for (let c = box.c1; c <= box.c2; c++) line.push(this.getText(sheet, r, c));
      out.push(line);
    }
    return out;
  }

  /** Copies a box. Formulas keep their text and are shifted when pasted elsewhere. */
  copy(sheet: string, box: Box): Clip {
    const name = this.requireSheet(sheet);
    const key = sheetKeyOf(name);
    const cells: ClipCell[][] = [];
    for (let r = box.r1; r <= box.r2; r++) {
      const line: ClipCell[] = [];
      for (let c = box.c1; c <= box.c2; c++) {
        const cell = this.cells.get(cellKey(key, r, c));
        line.push({ raw: cell ? cell.raw : null, value: cell ? cell.value : null });
      }
      cells.push(line);
    }
    return {
      sheet: name,
      r1: box.r1,
      c1: box.c1,
      rows: box.r2 - box.r1 + 1,
      cols: box.c2 - box.c1 + 1,
      cells,
    };
  }

  /**
   * Pastes a clip with its top-left at (row, col). mode "all" keeps formulas (relative
   * references shift); mode "values" writes computed values only, as literals.
   */
  paste(sheet: string, row: number, col: number, clip: Clip, mode: "all" | "values"): void {
    const name = this.requireSheet(sheet);
    const key = sheetKeyOf(name);
    const dRow = row - clip.r1;
    const dCol = col - clip.c1;
    const seeds: Array<{ key: string; row: number; col: number }> = [];
    for (let i = 0; i < clip.rows; i++) {
      for (let j = 0; j < clip.cols; j++) {
        const tr = row + i;
        const tc = col + j;
        if (tr >= MAX_ROWS || tc >= MAX_COLS) continue;
        const src = clip.cells[i][j];
        const raw =
          mode === "values" ? literalOf(src.value) : shiftRaw(src.raw, dRow, dCol);
        this.writeCell(key, name, tr, tc, raw);
        seeds.push({ key, row: tr, col: tc });
      }
    }
    this.recalcFrom(seeds);
  }

  /** Inserts blank rows at `at` (0-based). Cells and formulas below move down. */
  insertRows(sheet: string, at: number, count: number): void {
    this.structural(sheet, "row", at, count, true);
  }

  deleteRows(sheet: string, at: number, count: number): void {
    this.structural(sheet, "row", at, count, false);
  }

  insertCols(sheet: string, at: number, count: number): void {
    this.structural(sheet, "col", at, count, true);
  }

  deleteCols(sheet: string, at: number, count: number): void {
    this.structural(sheet, "col", at, count, false);
  }

  /** Writes parsed rows of text (CSV import). The top-left cell is at (row, col). */
  importRows(
    sheet: string,
    row: number,
    col: number,
    rows: readonly (readonly string[])[],
  ): void {
    const name = this.requireSheet(sheet);
    const key = sheetKeyOf(name);
    const seeds: Array<{ key: string; row: number; col: number }> = [];
    rows.forEach((line, i) => {
      line.forEach((text, j) => {
        const tr = row + i;
        const tc = col + j;
        if (tr >= MAX_ROWS || tc >= MAX_COLS) return;
        this.writeCell(key, name, tr, tc, parseInput(text));
        seeds.push({ key, row: tr, col: tc });
      });
    });
    this.recalcFrom(seeds);
  }

  /** Case-insensitive text search over displayed values (or formula text when inFormulas). */
  find(query: string, options: FindOptions = {}): FindHit[] {
    if (query === "") return [];
    const sheets =
      options.sheet !== undefined ? [this.requireSheet(options.sheet)] : [...this.names];
    const needle = options.matchCase ? query : query.toLowerCase();
    const hits: FindHit[] = [];
    for (const name of sheets) {
      const key = sheetKeyOf(name);
      const ordered = [...this.cells.values()]
        .filter((c) => c.sheetKey === key)
        .sort((x, y) => x.row - y.row || x.col - y.col);
      for (const c of ordered) {
        const text =
          options.inFormulas && typeof c.raw === "string" && c.raw.startsWith("=")
            ? c.raw
            : formatValue(c.value);
        const hay = options.matchCase ? text : text.toLowerCase();
        const hit = options.wholeCell ? hay === needle : hay.includes(needle);
        if (hit) hits.push({ sheet: name, row: c.row, col: c.col });
      }
    }
    return hits;
  }

  /** Full state as plain data. Restoring it recomputes every formula. */
  snapshot(): WorkbookSnapshot {
    const cells = [...this.cells.values()]
      .sort(
        (x, y) =>
          sheetOrder(this.names, x.sheet) - sheetOrder(this.names, y.sheet) ||
          x.row - y.row ||
          x.col - y.col,
      )
      .map((c) => ({ sheet: c.sheet, row: c.row, col: c.col, raw: c.raw }));
    return { sheets: [...this.names], cells };
  }

  restore(snap: WorkbookSnapshot): void {
    const names: string[] = [];
    for (const n of snap.sheets) names.push(validateSheetName(n, names));
    this.names = names;
    this.cells = new Map();
    for (const c of snap.cells) {
      const name = this.requireSheet(c.sheet);
      this.writeCell(sheetKeyOf(name), name, c.row, c.col, c.raw);
    }
    this.recalcAll();
  }

  /* ---------- Resolver ---------- */

  cell(sheet: string, row: number, col: number): Scalar {
    if (!this.hasSheet(sheet)) throw err("#REF!");
    const c = this.cells.get(cellKey(sheetKeyOf(sheet), row, col));
    return c ? c.value : null;
  }

  range(sheet: string, r1: number, c1: number, r2: number, c2: number): Matrix {
    if (!this.hasSheet(sheet)) throw err("#REF!");
    const key = sheetKeyOf(sheet);
    // A whole-column reference (A:A) ends at the last used row: empty rows below it add nothing to
    // any aggregate, and walking a million empty rows would make every recalculation slow.
    if (r1 === 0 && r2 === MAX_ROWS - 1) {
      r2 = Math.max(0, this.lastUsedRow(key));
    }
    const rows: Scalar[][] = [];
    for (let r = r1; r <= r2; r++) {
      const line: Scalar[] = [];
      for (let c = c1; c <= c2; c++) {
        const cell = this.cells.get(cellKey(key, r, c));
        line.push(cell ? cell.value : null);
      }
      rows.push(line);
    }
    return new Matrix(rows);
  }

  /* ---------- internals ---------- */

  /**
   * Re-evaluates the formulas that read a model output (MODEL) and everything that depends on
   * them. Called when a model pane publishes new results; cheap when no formula uses MODEL.
   */
  refreshModelOutputs(): void {
    const seeds = this.formulaCells()
      .filter((c) => c.ast !== undefined && usesFunction(c.ast, "MODEL"))
      .map((c) => ({ key: c.sheetKey, row: c.row, col: c.col }));
    if (seeds.length > 0) this.recalcFrom(seeds);
  }

  /** Last row (0-based) holding any cell of a sheet key, or -1 when the sheet is empty. */
  private lastUsedRow(key: string): number {
    let last = -1;
    for (const c of this.cells.values()) {
      if (c.sheetKey === key && c.row > last) last = c.row;
    }
    return last;
  }

  private checkBounds(row: number, col: number): void {
    if (
      !Number.isInteger(row) ||
      !Number.isInteger(col) ||
      row < 0 ||
      col < 0 ||
      row >= MAX_ROWS ||
      col >= MAX_COLS
    ) {
      throw new SheetOpError(
        `Cell ${toA1(Math.max(0, row), Math.max(0, col))} is outside the sheet`,
      );
    }
  }

  /** Stores a cell without recalculating. Parses formulas; throws FormulaParseError on bad syntax. */
  private writeCell(
    key: string,
    name: string,
    row: number,
    col: number,
    raw: RawInput,
  ): void {
    const k = cellKey(key, row, col);
    if (raw === null) {
      this.cells.delete(k);
      return;
    }
    if (typeof raw === "string" && raw.startsWith("=")) {
      const ast = parseFormula(raw);
      this.cells.set(k, {
        sheetKey: key,
        sheet: name,
        row,
        col,
        raw,
        ast,
        deps: depsOf(ast, name),
        value: null,
      });
      return;
    }
    this.cells.set(k, { sheetKey: key, sheet: name, row, col, raw, deps: [], value: raw });
  }

  /** Rewrites every formula's AST with `fn` and regenerates its text and dependencies. */
  private rewriteAll(fn: Parameters<typeof rewriteRefs>[1]): void {
    for (const c of this.cells.values()) {
      if (!c.ast) continue;
      this.setFormula(c, rewriteRefs(c.ast, fn));
    }
  }

  /** Replaces a formula's syntax tree and keeps its text and dependencies in step. */
  private setFormula(c: Cell, ast: Node): void {
    c.ast = ast;
    c.raw = formatFormula(ast);
    c.deps = depsOf(ast, c.sheet);
  }

  private structural(
    sheet: string,
    axis: Axis,
    at: number,
    count: number,
    insert: boolean,
  ): void {
    const name = this.requireSheet(sheet);
    const key = sheetKeyOf(name);
    if (!Number.isInteger(at) || at < 0 || count < 1)
      throw new SheetOpError("Invalid row or column");
    const transform = insert
      ? (lo: number, hi: number): [number, number] | null =>
          insertInterval(lo, hi, at, count)
      : (lo: number, hi: number): [number, number] | null =>
          deleteInterval(lo, hi, at, count);
    const limit = axis === "row" ? MAX_ROWS : MAX_COLS;
    const next = new Map<string, Cell>();
    for (const c of this.cells.values()) {
      if (c.sheetKey !== key) {
        next.set(cellKey(c.sheetKey, c.row, c.col), c);
        continue;
      }
      const pos = axis === "row" ? c.row : c.col;
      let target = pos;
      if (insert) {
        if (pos >= at) target = pos + count;
      } else {
        if (pos >= at && pos < at + count) continue;
        if (pos >= at + count) target = pos - count;
      }
      if (target >= limit) continue;
      if (axis === "row") c.row = target;
      else c.col = target;
      next.set(cellKey(c.sheetKey, c.row, c.col), c);
    }
    this.cells = next;
    const sameSheet = (a: string, b: string) => sheetKeyOf(a) === sheetKeyOf(b);
    for (const c of this.cells.values()) {
      if (!c.ast) continue;
      const ast = rewriteForStructure(c.ast, c.sheet, name, axis, transform, sameSheet);
      this.setFormula(c, ast);
    }
    this.recalcAll();
  }

  private formulaCells(): Cell[] {
    const out: Cell[] = [];
    for (const c of this.cells.values()) if (c.ast) out.push(c);
    return out;
  }

  /** Recalculates the formulas that depend, directly or indirectly, on the seed cells. */
  private recalcFrom(
    seeds: ReadonlyArray<{ key: string; row: number; col: number }>,
  ): void {
    const formulas = this.formulaCells();
    const dirty = new Set<Cell>();
    for (const s of seeds) {
      const seeded = this.cells.get(cellKey(s.key, s.row, s.col));
      if (seeded?.ast) dirty.add(seeded);
    }
    let frontier = seeds;
    while (frontier.length > 0) {
      const next: Array<{ key: string; row: number; col: number }> = [];
      for (const p of frontier) {
        for (const f of formulas) {
          if (dirty.has(f)) continue;
          if (f.deps.some((d) => inDep(d, p.key, p.row, p.col))) {
            dirty.add(f);
            next.push({ key: f.sheetKey, row: f.row, col: f.col });
          }
        }
      }
      frontier = next;
    }
    this.evaluateInOrder([...dirty]);
  }

  private recalcAll(): void {
    this.evaluateInOrder(this.formulaCells());
  }

  /**
   * Evaluates the given formula cells in dependency order (Tarjan's strongly connected
   * components: a component is emitted after everything it reads). Multi-cell
   * components and self-references are cycles and get #CYCLE!.
   */
  private evaluateInOrder(list: Cell[]): void {
    if (list.length === 0) return;
    const index = new Map<Cell, number>();
    const low = new Map<Cell, number>();
    const onStack = new Set<Cell>();
    const stack: Cell[] = [];
    const adjacency = new Map<Cell, Cell[]>();
    for (const f of list) {
      adjacency.set(
        f,
        list.filter((g) => f.deps.some((d) => inDep(d, g.sheetKey, g.row, g.col))),
      );
    }
    let counter = 0;
    const components: Cell[][] = [];
    const visit = (v: Cell): void => {
      index.set(v, counter);
      low.set(v, counter);
      counter++;
      stack.push(v);
      onStack.add(v);
      for (const w of adjacency.get(v) ?? []) {
        if (!index.has(w)) {
          visit(w);
          low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
        } else if (onStack.has(w)) {
          low.set(v, Math.min(low.get(v) ?? 0, index.get(w) ?? 0));
        }
      }
      if (low.get(v) === index.get(v)) {
        const component: Cell[] = [];
        let w: Cell | undefined;
        do {
          w = stack.pop();
          if (!w) break;
          onStack.delete(w);
          component.push(w);
        } while (w !== v);
        components.push(component);
      }
    };
    for (const f of list) if (!index.has(f)) visit(f);

    for (const component of components) {
      const selfLoop =
        component.length === 1 &&
        component[0].deps.some((d) =>
          inDep(d, component[0].sheetKey, component[0].row, component[0].col),
        );
      if (component.length > 1 || selfLoop) {
        for (const c of component) c.value = err("#CYCLE!");
        continue;
      }
      const c = component[0];
      c.value = this.evaluate(c);
    }
  }

  private evaluate(c: Cell): Scalar {
    if (!c.ast) return c.value;
    const env: EvalEnv = {
      sheet: c.sheet,
      row: c.row,
      col: c.col,
      resolver: this,
      clock: this.clock,
    };
    return evaluateScalar(c.ast, env);
  }
}

function sheetOrder(names: readonly string[], sheet: string): number {
  const key = sheetKeyOf(sheet);
  return names.findIndex((n) => sheetKeyOf(n) === key);
}

/** True when a formula tree calls the named function anywhere. */
function usesFunction(node: Node, name: string): boolean {
  switch (node.t) {
    case "call":
      return node.name === name || node.args.some((a) => usesFunction(a, name));
    case "paren":
    case "un":
    case "pct":
      return usesFunction(node.x, name);
    case "bin":
      return usesFunction(node.a, name) || usesFunction(node.b, name);
    default:
      return false;
  }
}

/** Dependencies of a formula: every referenced rectangle, keyed by lowercase sheet name. */
function depsOf(ast: Node, owner: string): Dep[] {
  return collectRefs(ast, owner).map((r) => ({
    key: sheetKeyOf(r.sheet),
    r1: r.r1,
    c1: r.c1,
    r2: r.r2,
    c2: r.c2,
  }));
}

/** Raw text for pasting values: formulas become their error literal, text that would parse as something else is quoted. */
function literalOf(v: Scalar): RawInput {
  if (isError(v)) return `=${v.code}`;
  if (v === null) return null;
  if (typeof v === "string") {
    // Stored text is kept verbatim, so only text starting with "=" needs a formula wrapper.
    return v.startsWith("=") ? `="${v.replace(/"/g, '""')}"` : v;
  }
  return v;
}

function shiftRaw(raw: RawInput, dRow: number, dCol: number): RawInput {
  if (typeof raw !== "string" || !raw.startsWith("=")) return raw;
  const ast = parseFormula(raw);
  return formatFormula(shiftForPaste(ast, dRow, dCol));
}
