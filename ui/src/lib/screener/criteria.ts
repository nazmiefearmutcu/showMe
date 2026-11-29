/**
 * EQS visual criteria builder — pure model.
 *
 * Each criterion row (field, operator, value[, value2]) compiles to one clause
 * of the existing EQS DSL, so the visual builder and the typed query share a
 * single engine path. Nothing here touches the network or the DOM.
 *
 * Values are typed by the user with optional K / M / B / T suffixes
 * ("50B" = 50,000,000,000). Percent fields are typed as percent points
 * ("4" = 4 %) and converted to the decimal the backend expects.
 */

export type CriterionOp = ">" | ">=" | "<" | "<=" | "=" | "!=" | "between";

export interface CriterionField {
  key: string;
  label: string;
  /** DSL field name the backend understands. */
  dsl: string;
  kind: "number" | "text";
  /** Hint shown next to the value input. */
  unit: string;
  /** Percent fields are typed as percent points and stored as a fraction. */
  percent?: boolean;
  /** Whether K/M/B/T suffixes are accepted. */
  suffixes?: boolean;
}

export const CRITERION_FIELDS: readonly CriterionField[] = [
  {
    key: "marketCap",
    label: "Market cap",
    dsl: "marketCap",
    kind: "number",
    unit: "USD, e.g. 50B",
    suffixes: true,
  },
  { key: "pe", label: "P/E", dsl: "pe", kind: "number", unit: "x" },
  { key: "pb", label: "P/B", dsl: "pb", kind: "number", unit: "x" },
  { key: "ps", label: "P/S", dsl: "ps", kind: "number", unit: "x" },
  { key: "beta", label: "Beta", dsl: "beta", kind: "number", unit: "ratio" },
  {
    key: "dividendYield",
    label: "Dividend yield",
    dsl: "dividendYield",
    kind: "number",
    unit: "%",
    percent: true,
  },
  { key: "changePct", label: "Daily change", dsl: "change_pct", kind: "number", unit: "%" },
  {
    key: "volume",
    label: "Volume",
    dsl: "volume",
    kind: "number",
    unit: "shares, e.g. 5M",
    suffixes: true,
  },
  {
    key: "sector",
    label: "Sector",
    dsl: "sector",
    kind: "text",
    unit: "exact sector name",
  },
];

export const NUMBER_OPS: readonly CriterionOp[] = [
  ">",
  ">=",
  "<",
  "<=",
  "=",
  "!=",
  "between",
];
export const TEXT_OPS: readonly CriterionOp[] = ["=", "!="];

/** GICS-style sector names used by the sector criterion. */
export const SECTORS: readonly string[] = [
  "Communication Services",
  "Consumer Discretionary",
  "Consumer Staples",
  "Energy",
  "Financials",
  "Health Care",
  "Industrials",
  "Information Technology",
  "Materials",
  "Real Estate",
  "Utilities",
];

export interface Criterion {
  id: string;
  field: string;
  op: CriterionOp;
  value: string;
  value2: string;
}

export function fieldByKey(key: string): CriterionField | undefined {
  return CRITERION_FIELDS.find((f) => f.key === key);
}

export function opsFor(field: CriterionField | undefined): readonly CriterionOp[] {
  return field?.kind === "text" ? TEXT_OPS : NUMBER_OPS;
}

const SUFFIX: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

/**
 * Parse a user-typed number. Accepts an optional sign, decimals, and a single
 * K/M/B/T suffix (case-insensitive) when `allowSuffix` is set. Returns null for
 * anything else so the caller can name the bad criterion.
 */
export function parseCriterionNumber(input: string, allowSuffix: boolean): number | null {
  const text = input.trim().replace(/,/g, "");
  if (!text) return null;
  const m = /^(-?\d+(?:\.\d+)?|-?\.\d+)([KMBTkmbt])?$/.exec(text);
  if (!m) return null;
  if (m[2] && !allowSuffix) return null;
  const base = Number(m[1]);
  if (!Number.isFinite(base)) return null;
  const mult = m[2] ? SUFFIX[m[2].toUpperCase()] : 1;
  return base * mult;
}

export interface CriterionIssue {
  id: string;
  message: string;
}

export interface CompiledCriteria {
  /** Null when there are issues; empty string when no criteria are set. */
  dsl: string | null;
  clauses: string[];
  issues: CriterionIssue[];
}

/** Stable, locale-free number text the DSL tokenizer accepts. */
function dslNumber(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e21) return String(n);
  return String(Number(n.toPrecision(12)));
}

function describe(c: Criterion, field: CriterionField): string {
  return `${field.label} ${c.op === "between" ? "between" : c.op} ${c.value}`.trim();
}

/** Compile one row to a DSL clause, or an error message naming the row. */
export function compileCriterion(c: Criterion): { clause?: string; error?: string } {
  const field = fieldByKey(c.field);
  if (!field) return { error: "Choose a field for this criterion." };
  if (!opsFor(field).includes(c.op)) {
    return { error: `${field.label}: operator ${c.op} is not valid for this field.` };
  }
  if (field.kind === "text") {
    const v = c.value.trim();
    if (!v) return { error: `${field.label}: enter a value, e.g. ${field.unit}.` };
    if (v.includes('"'))
      return { error: `${field.label}: remove the double quotes from "${v}".` };
    return { clause: `${field.dsl} ${c.op} "${v}"` };
  }
  const parse = (raw: string) => {
    const n = parseCriterionNumber(raw, Boolean(field.suffixes));
    if (n == null) {
      return {
        error: `${describe(c, field)}: "${raw.trim()}" is not a number (${field.unit}).`,
      };
    }
    return { n: field.percent ? n / 100 : n };
  };
  const first = parse(c.value);
  if ("error" in first) return { error: first.error };
  if (c.op === "between") {
    const second = parse(c.value2);
    if ("error" in second) return { error: second.error };
    if (first.n! > second.n!) {
      return { error: `${field.label}: the lower bound is above the upper bound.` };
    }
    return {
      clause: `${field.dsl} >= ${dslNumber(first.n!)} AND ${field.dsl} <= ${dslNumber(second.n!)}`,
    };
  }
  return { clause: `${field.dsl} ${c.op} ${dslNumber(first.n!)}` };
}

/**
 * Compile every row. The DSL is only produced when every row is valid, so a
 * half-built criterion can never silently drop out of a query.
 */
export function compileCriteria(criteria: readonly Criterion[]): CompiledCriteria {
  const clauses: string[] = [];
  const issues: CriterionIssue[] = [];
  for (const c of criteria) {
    const out = compileCriterion(c);
    if (out.error) issues.push({ id: c.id, message: out.error });
    else if (out.clause) clauses.push(out.clause);
  }
  if (issues.length) return { dsl: null, clauses, issues };
  return { dsl: clauses.join(" AND "), clauses, issues };
}

let idSeed = 0;
export function newCriterion(partial: Partial<Criterion> = {}): Criterion {
  idSeed += 1;
  return {
    id: `c${Date.now().toString(36)}${idSeed}`,
    field: "marketCap",
    op: ">",
    value: "",
    value2: "",
    ...partial,
  };
}
