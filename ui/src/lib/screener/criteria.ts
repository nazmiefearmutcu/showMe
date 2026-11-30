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
  {
    key: "sector",
    label: "Sector",
    dsl: "sector",
    kind: "text",
    unit: "exact sector name",
  },
  {
    key: "country",
    label: "Region (country)",
    dsl: "country",
    kind: "text",
    unit: "country name, e.g. United States",
  },
  {
    key: "exchange",
    label: "Exchange",
    dsl: "exchange",
    kind: "text",
    unit: "exchange name, code or MIC, e.g. NYSE or NasdaqGS",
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

/**
 * Sector names as the live screener emits them (yfinance naming, after the
 * backend's _MASTER_SECTOR_ALIASES fold). GICS names such as "Health Care"
 * never occur in the rows, so a criterion built from them matched nothing.
 */
export const SECTORS: readonly string[] = [
  "Basic Materials",
  "Communication Services",
  "Consumer Cyclical",
  "Consumer Defensive",
  "Energy",
  "Financial Services",
  "Healthcare",
  "Industrials",
  "Real Estate",
  "Technology",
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
  const raw = input.trim();
  if (!raw) return null;
  // A comma is accepted only as thousands grouping ("1,000", "12,345.5"). Read as
  // a separator everywhere, a decimal comma ("1,5") would silently become 15.
  if (raw.includes(",") && !/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw.replace(/[KMBTkmbt]$/, ""))) {
    return null;
  }
  const text = raw.replace(/,/g, "");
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

/** Field keys the universe pickers (Region, Exchange, Sector) drive. */
export const UNIVERSE_PICKER_FIELDS = ["country", "exchange", "sector"] as const;
export type UniversePickerField = (typeof UNIVERSE_PICKER_FIELDS)[number];

/** Distinct values the last scan reported for each picker field. */
export interface ScreenerFacets {
  country: string[];
  exchange: string[];
  sector: string[];
}

export const EMPTY_FACETS: ScreenerFacets = { country: [], exchange: [], sector: [] };

/** How many scanned rows reported a facet, out of how many rows were scanned. */
export interface FacetCount {
  reported: number;
  rows: number;
}

/** Per-facet coverage from the scan metadata; null when the scan did not report it. */
export type FacetCoverage = Record<UniversePickerField, FacetCount | null>;

export const EMPTY_FACET_COVERAGE: FacetCoverage = { country: null, exchange: null, sector: null };

/** Reads `facet_coverage` from a response's metadata, dropping anything malformed. */
export function readFacetCoverage(raw: unknown): FacetCoverage {
  const out: FacetCoverage = { ...EMPTY_FACET_COVERAGE };
  if (!raw || typeof raw !== "object") return out;
  for (const key of UNIVERSE_PICKER_FIELDS) {
    const entry = (raw as Record<string, unknown>)[key];
    if (!entry || typeof entry !== "object") continue;
    const { reported, rows } = entry as Record<string, unknown>;
    if (
      typeof reported === "number" &&
      typeof rows === "number" &&
      Number.isFinite(reported) &&
      Number.isFinite(rows) &&
      reported >= 0 &&
      rows >= reported
    ) {
      out[key] = { reported, rows };
    }
  }
  return out;
}

/**
 * The line under a picker that says what the last scan could and could not tell
 * us. Null when every row reported the facet. A picker whose values come from the
 * scan never shows an invented option, and a partial report says how many rows
 * it covers.
 */
export function pickerCoverageNote(
  values: readonly string[],
  count: FacetCount | null,
): string | null {
  if (count == null) return values.length === 0 ? "run a screen to list values" : null;
  // A scan ran but returned no rows: there is nothing to list, and running it again is not the fix.
  if (count.rows === 0) return "the last scan matched no rows";
  if (count.reported === 0) return "no scanned row reported this field";
  if (count.reported < count.rows) {
    const missing = count.rows - count.reported;
    return `${count.reported} of ${count.rows} rows report this field; the other ${missing} match no value here`;
  }
  return null;
}

/** Sort keys the screener's sort control sends as `sort_by`. Mirrors EQS_SORT_KEYS in the backend. */
export const EQS_SORT_OPTIONS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "market_cap_desc", label: "Market cap, largest first" },
  { key: "pe_asc", label: "P/E, lowest first" },
  { key: "div_yield_desc", label: "Dividend yield, highest first" },
  { key: "matched_score", label: "Scan order" },
];

export const DEFAULT_EQS_SORT = "market_cap_desc";

/** Reads the facet lists from a response's metadata, dropping anything malformed. */
export function readFacets(raw: unknown): ScreenerFacets {
  if (!raw || typeof raw !== "object") return EMPTY_FACETS;
  const out: ScreenerFacets = { country: [], exchange: [], sector: [] };
  for (const key of UNIVERSE_PICKER_FIELDS) {
    const value = (raw as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      out[key] = value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
    }
  }
  return out;
}

/**
 * Apply one universe-picker choice to the criteria rows. The picker is a view
 * over the ordinary `field = value` rows, so it shares the DSL path: an empty
 * value removes the picker's `=` rows for that field, a value updates the first
 * such row, and otherwise a new row is appended. `!=` rows are never touched.
 */
export function applyUniversePick(
  criteria: readonly Criterion[],
  field: UniversePickerField,
  value: string,
): Criterion[] {
  const trimmed = value.trim();
  const matches = (c: Criterion) => c.field === field && c.op === "=";
  if (!trimmed) return criteria.filter((c) => !matches(c));
  const index = criteria.findIndex(matches);
  if (index === -1) return [...criteria, newCriterion({ field, op: "=", value: trimmed })];
  return criteria.map((c, i) => (i === index ? { ...c, value: trimmed } : c));
}

/** The current picker value for a field: the first `=` row's value, or "". */
export function universePickValue(criteria: readonly Criterion[], field: UniversePickerField): string {
  return criteria.find((c) => c.field === field && c.op === "=")?.value ?? "";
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
