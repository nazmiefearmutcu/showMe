/**
 * deal-form — pure model behind the calculator panes (MNA, ALTV).
 *
 * A form is a list of scalar fields and repeating-row tables. Users type what
 * they see (percentages as "25", amounts as "100"); buildPayload converts that
 * to the backend contract (fractions for percentages, numbers for amounts) and
 * writes each value at its dotted payload path. A blank cell is OMITTED, never
 * sent as zero, so the backend names the missing input instead of guessing.
 */

export type FieldKind = "number" | "pct" | "text" | "select" | "list" | "pctlist";

export interface FieldSpec {
  /** Unique within its analysis. Stored under `<scope>.<id>` in form state. */
  id: string;
  /** Dotted path the value is written to in the backend payload. */
  path: string;
  label: string;
  kind: FieldKind;
  /** Initial value as the user sees it (a percentage is typed as "25", not 0.25). */
  value: string;
  unit?: string;
  hint?: string;
  options?: readonly { value: string; label: string }[];
}

export type ColumnKind = "text" | "number" | "pct" | "pctlist" | "flag";

export interface ColumnSpec {
  key: string;
  label: string;
  kind: ColumnKind;
  placeholder?: string;
}

export type Row = Record<string, string>;

export interface TableSpec {
  id: string;
  /** Dotted payload path that receives the array of row objects. */
  path: string;
  label: string;
  hint?: string;
  columns: readonly ColumnSpec[];
  rows: readonly Row[];
}

export interface FormSpec {
  fields: readonly FieldSpec[];
  tables: readonly TableSpec[];
}

export type FormValues = Record<string, string | Row[]>;

export interface BuildResult {
  payload: Record<string, unknown>;
  errors: string[];
}

type Parsed = { ok: true; value: unknown } | { ok: false; message: string };

/** Form-state key for a field or table inside one analysis. */
export function formKey(scope: string, id: string): string {
  return `${scope}.${id}`;
}

/** Initial form state for a spec: every field and table at its default. */
export function initialValues(scope: string, spec: FormSpec): FormValues {
  const out: FormValues = {};
  for (const f of spec.fields) out[formKey(scope, f.id)] = f.value;
  for (const t of spec.tables) out[formKey(scope, t.id)] = t.rows.map((r) => ({ ...r }));
  return out;
}

/**
 * Split "1, 2 3;4" into trimmed non-empty tokens. A comma separates items only
 * when a space follows it, so a decimal comma ("2,5") stays inside one token.
 */
export function splitList(raw: string): string[] {
  return raw
    .split(/\s*;\s*|\s+|,\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    const next = cursor[key];
    if (next && typeof next === "object" && !Array.isArray(next)) {
      cursor = next as Record<string, unknown>;
    } else {
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
    }
  }
  cursor[parts[parts.length - 1]] = value;
}

/**
 * Reads one typed number. "1,000" and "1,000.5" are thousands groups; "2,5" is a
 * decimal comma (2.5). Anything else must use a dot, so no comma is ever dropped
 * silently (the old code read "2,5" as 25).
 */
export function toNumber(token: string): number {
  const s = token.trim();
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ""));
  if (/^[+-]?\d*,\d{1,2}$/.test(s)) return Number(s.replace(",", "."));
  return Number(s);
}

/** Null for blank input, NaN for text that is not a number, else the number. */
function parseNumber(raw: string): number | null {
  const s = raw.trim();
  if (s === "") return null;
  const n = toNumber(s);
  return Number.isFinite(n) ? n : Number.NaN;
}

function parseNumberList(raw: string, pct: boolean, label: string): Parsed | null {
  const tokens = splitList(raw);
  if (tokens.length === 0) return null;
  const nums = tokens.map((t) => toNumber(t));
  if (nums.some((n) => !Number.isFinite(n))) {
    return { ok: false, message: `${label}: every entry must be a number` };
  }
  return { ok: true, value: pct ? nums.map((n) => n / 100) : nums };
}

function convertField(spec: FieldSpec, raw: string): Parsed | null {
  if (spec.kind === "text" || spec.kind === "select") {
    const s = raw.trim();
    return s === "" ? null : { ok: true, value: s };
  }
  if (spec.kind === "list") return parseNumberList(raw, false, spec.label);
  if (spec.kind === "pctlist") return parseNumberList(raw, true, spec.label);
  const n = parseNumber(raw);
  if (n === null) return null;
  if (Number.isNaN(n)) return { ok: false, message: `${spec.label}: must be a number` };
  return { ok: true, value: spec.kind === "pct" ? n / 100 : n };
}

function convertCell(col: ColumnSpec, raw: string): Parsed | null {
  // An unticked flag is left out: the backend treats a missing flag as false.
  if (col.kind === "flag") return raw === "yes" ? { ok: true, value: true } : null;
  if (col.kind === "text") {
    const s = raw.trim();
    return s === "" ? null : { ok: true, value: s };
  }
  if (col.kind === "pctlist") return parseNumberList(raw, true, col.label);
  const n = parseNumber(raw);
  if (n === null) return null;
  if (Number.isNaN(n)) return { ok: false, message: `${col.label}: must be a number` };
  return { ok: true, value: col.kind === "pct" ? n / 100 : n };
}

/**
 * Turn form state into the backend payload. Errors are human-readable and name
 * the field or row; a caller must not send the payload while errors remain.
 */
export function buildPayload(
  scope: string,
  spec: FormSpec,
  values: FormValues,
): BuildResult {
  const payload: Record<string, unknown> = {};
  const errors: string[] = [];

  for (const f of spec.fields) {
    const raw = values[formKey(scope, f.id)];
    const parsed = convertField(f, typeof raw === "string" ? raw : "");
    if (parsed === null) continue;
    if (!parsed.ok) {
      errors.push(parsed.message);
      continue;
    }
    setPath(payload, f.path, parsed.value);
  }

  for (const t of spec.tables) {
    const raw = values[formKey(scope, t.id)];
    const rows: Row[] = Array.isArray(raw) ? raw : [];
    const out: Record<string, unknown>[] = [];
    rows.forEach((row, idx) => {
      const obj: Record<string, unknown> = {};
      let any = false;
      for (const col of t.columns) {
        const parsed = convertCell(col, row[col.key] ?? "");
        if (parsed === null) continue;
        any = true;
        if (!parsed.ok) {
          errors.push(`${t.label} row ${idx + 1}: ${parsed.message}`);
          continue;
        }
        obj[col.key] = parsed.value;
      }
      if (any) out.push(obj);
    });
    // An empty table is left out so the backend names it as missing.
    if (out.length > 0) setPath(payload, t.path, out);
  }

  return { payload, errors };
}

/** Field value as typed, or an empty string when absent. */
export function fieldValue(scope: string, values: FormValues, id: string): string {
  const raw = values[formKey(scope, id)];
  return typeof raw === "string" ? raw : "";
}

/** Table rows for an id, or an empty list. */
export function tableRows(scope: string, values: FormValues, id: string): Row[] {
  const raw = values[formKey(scope, id)];
  return Array.isArray(raw) ? raw : [];
}

/** Copy of the state with one field replaced. */
export function withField(
  values: FormValues,
  scope: string,
  id: string,
  value: string,
): FormValues {
  return { ...values, [formKey(scope, id)]: value };
}

/** Copy of the state with one table's rows replaced. */
export function withRows(
  values: FormValues,
  scope: string,
  id: string,
  rows: Row[],
): FormValues {
  return { ...values, [formKey(scope, id)]: rows };
}

/** A row with every column blank. */
export function blankRow(columns: readonly ColumnSpec[]): Row {
  const row: Row = {};
  for (const c of columns) row[c.key] = "";
  return row;
}

/** Stable JSON key for a request, used to detect a changed fetch. */
export function payloadKey(params: Record<string, unknown>): string {
  return JSON.stringify(params);
}
