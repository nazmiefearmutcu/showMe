/**
 * CONX (Data Connectors) view model: payload types and the pure helpers the pane
 * uses for filtering, status wording, parameter parsing, mapping drafts and CSV rows.
 *
 * Honesty: a missing number is null and shown as a dash, never zero. A status is
 * named exactly as the backend reports it; nothing here turns "no key" into "down".
 */

export interface ConnectorEndpoint {
  id: string;
  label: string;
  doc: string;
  params: Record<string, string>;
  needs_key: boolean;
}

export interface ConnectorRow {
  id: string;
  name: string;
  category: string;
  /** "declared" for database, cloud, NoSQL and streaming entries that have no adapter yet. */
  origin: "data_sources" | "providers" | "clones" | "declared";
  /** Declared connectors: the Python driver module and whether it is importable. */
  driver?: string | null;
  driver_installed?: boolean | null;
  /** Declared connectors: the environment variables the connector needs. */
  needs?: string[];
  /** Declared connectors: one line on what the connector is. */
  doc?: string;
  key_required: boolean | null;
  key_env: string | null;
  key_present: boolean | null;
  rate_limit: string | null;
  supported_kinds: string[];
  mode: string | null;
  last_success_at: string | null;
  last_error: { at: string; message: string } | null;
  probe: boolean;
  endpoints: ConnectorEndpoint[];
  status: "ready" | "error" | "no_key" | "not_observed" | string;
  /** False when the connector is switched off; absent means on (older rows). */
  enabled?: boolean;
  /** The connector a clone was copied from; null for adapters. */
  clone_of?: string | null;
  label?: string;
}

export interface CatalogPayload {
  status?: string;
  as_of?: string;
  counts?: Record<string, number>;
  rows?: ConnectorRow[];
  groups?: { category: string; count: number; connectors: ConnectorRow[] }[];
  import_errors?: { module: string; error: string }[];
}

/** One provider adapter from the AdapterRegistry (CONX action sources, GET /api/providers). */
export interface SourceRow {
  name: string;
  class_name?: string | null;
  /** The adapter's own data mode, as the backend reports it; never upgraded in the UI. */
  data_mode: string | null;
  keyed: boolean;
  keyless: boolean;
  /** True or false when the adapter needs a key; null for keyless adapters. */
  key_present: boolean | null;
  rate_limit?: string | null;
  status: "ready" | "error" | "no_key" | "not_observed" | string;
  last_success_at?: string | null;
  last_error?: unknown;
  /** Switched on in the catalogue (true when the adapter has no catalogue row). */
  enabled?: boolean;
  catalogue_id?: string | null;
}

export interface SourcesPayload {
  status?: string;
  source?: string;
  as_of?: string | null;
  counts?: Record<string, number>;
  sources?: SourceRow[];
}

const DATA_MODE_WORDS: Record<string, string> = {
  live_official: "Live, official",
  live_exchange: "Live, exchange",
  delayed_reference: "Delayed or reference",
  modeled: "Modelled",
  cached_snapshot: "Cached snapshot",
  provider_unavailable: "Unavailable",
  not_configured: "Not configured",
};

/** Plain words for a data mode. An unknown or missing mode reads as Unknown, never as live. */
export function dataModeLabel(mode: string | null | undefined): string {
  if (!mode) return "Unknown";
  return DATA_MODE_WORDS[mode] ?? mode.replace(/_/g, " ");
}

/** The key cell of a source: Keyless, Key set, or Key missing (the source is then not called). */
export function sourceKeyWord(row: Pick<SourceRow, "keyed" | "key_present">): {
  label: string;
  tone: Tone;
} {
  if (!row.keyed) return { label: "Keyless", tone: "positive" };
  return row.key_present ? { label: "Key set", tone: "positive" } : { label: "Key missing", tone: "warn" };
}

export interface ConnectorTestPayload {
  status?: string;
  name?: string;
  reason?: string | null;
  key_env?: string | null;
  latency_ms?: number | null;
  http_status?: number | null;
  source?: string | null;
  as_of?: string;
}

export interface RunPayload {
  status?: string;
  reason?: string | null;
  key_env?: string | null;
  endpoint?: string;
  source?: string;
  as_of?: string;
  latency_ms?: number | null;
  count?: number;
  columns?: string[];
  rows?: Record<string, unknown>[];
  rows_truncated?: boolean;
  raw_json?: string;
  raw_truncated?: boolean;
  endpoints?: string[];
}

export interface InspectCandidate {
  path: string;
  count: number;
  keys: string[];
}

export interface InspectPayload {
  status?: string;
  reason?: string | null;
  candidates?: InspectCandidate[];
}

export interface FieldOption {
  path: string;
  type: string;
}

export interface MapPayload {
  status?: string;
  reason?: string | null;
  fields?: FieldOption[];
  columns?: string[];
  rows?: Record<string, unknown>[];
  row_count?: number;
  stats?: Record<string, { filled: number; missing: number; coerce_failed: number }>;
  rows_truncated?: boolean;
}

export interface DatasetMeta {
  id: string;
  name: string;
  saved_at: string;
  row_count: number;
  source_row_count?: number;
  truncated: boolean;
  columns: string[];
}

export interface EnvPayload {
  status?: string;
  env?: {
    python: string;
    implementation: string;
    platform: string;
    executable: string;
    packages: { name: string; version: string | null; status: string }[];
    read_only: boolean;
    as_of: string;
  };
}

export interface HubChannel {
  topic: string;
  subscribers: number | null;
  status: string | null;
  source: string | null;
  last_publish_ts: number | null;
  last_tick_age_ms: number | null;
  reconnects: number | null;
  errors: number | null;
  dropped: number | null;
  last_error: string | null;
}

export interface HubPayload {
  status?: string;
  reason?: string | null;
  channels?: HubChannel[];
  totals?: Record<string, number> | null;
  as_of?: string;
}

/** set_enabled and clone answer with the connector they changed, or the reason they could not. */
export interface ConnectorActionPayload {
  status?: string;
  reason?: string | null;
  connector_id?: string;
  name?: string;
  enabled?: boolean;
  source_id?: string;
  as_of?: string;
}

/** A CSV or JSON feed from a URL or local file. A URL is live; a file is reference data. */
export interface FeedPayload {
  status?: string;
  reason?: string | null;
  source?: string;
  kind?: "url" | "file" | null;
  data_mode?: "live" | "reference" | null;
  as_of?: string;
  row_count?: number;
  columns?: string[];
  rows?: Record<string, unknown>[];
  rows_truncated?: boolean;
  payload_text?: string | null;
}

export type MappingType = "text" | "number" | "date" | "bool";

export interface MappingDraft {
  path: string;
  column: string;
  type: MappingType;
  enabled: boolean;
}

/* ------------------------------------------------------------------ status */

export type Tone = "neutral" | "positive" | "negative" | "warn" | "muted" | "accent";

const STATUS_WORDS: Record<string, { label: string; tone: Tone }> = {
  ready: { label: "Ready", tone: "positive" },
  error: { label: "Last call failed", tone: "negative" },
  no_key: { label: "Key missing", tone: "warn" },
  not_observed: { label: "Not called yet", tone: "muted" },
  ok: { label: "Ok", tone: "positive" },
  disabled: { label: "Switched off", tone: "muted" },
  empty: { label: "No rows", tone: "warn" },
  provider_unavailable: { label: "Provider unavailable", tone: "negative" },
  key_missing: { label: "Key missing", tone: "warn" },
  no_probe: { label: "No probe defined", tone: "muted" },
  input_error: { label: "Check input", tone: "warn" },
  shape_error: { label: "Unexpected shape", tone: "warn" },
  not_found: { label: "Not found", tone: "warn" },
  needs_mapping: { label: "Choose fields", tone: "accent" },
  saved: { label: "Saved", tone: "positive" },
  hub_not_running: { label: "Hub not running", tone: "muted" },
  live: { label: "Live", tone: "positive" },
  stale: { label: "Stale", tone: "warn" },
  reconnecting: { label: "Reconnecting", tone: "warn" },
  not_configured: { label: "Not configured", tone: "muted" },
  driver_missing: { label: "Driver not installed", tone: "warn" },
  adapter_pending: { label: "No adapter yet", tone: "muted" },
};

export function statusWord(status: string | null | undefined): {
  label: string;
  tone: Tone;
} {
  if (!status) return { label: "Unknown", tone: "muted" };
  return STATUS_WORDS[status] ?? { label: status.replace(/_/g, " "), tone: "neutral" };
}

/** Plain-language line for a connector test or run result, naming what is missing. */
export function reasonLine(payload: {
  status?: string;
  reason?: string | null;
  key_env?: string | null;
}): string {
  if (payload.reason) return payload.reason;
  if (payload.status === "key_missing" && payload.key_env) {
    return `Set ${payload.key_env} to use this connector.`;
  }
  if (payload.status === "no_probe")
    return "No free probe is defined for this connector yet.";
  if (payload.status === "ok") return "The provider answered.";
  return "";
}

/* ----------------------------------------------------------------- catalogue */

/** A connector is on unless the backend says it is switched off. */
export function isSwitchedOn(row: Pick<ConnectorRow, "enabled">): boolean {
  return row.enabled !== false;
}

/** The status a row shows: a switched-off connector says so instead of its last outcome. */
export function rowStatusWord(row: Pick<ConnectorRow, "enabled" | "status">): {
  label: string;
  tone: Tone;
} {
  return isSwitchedOn(row) ? statusWord(row.status) : statusWord("disabled");
}

/** A clone is made only from a connector with a free probe (the backend refuses the rest). */
export function canClone(row: Pick<ConnectorRow, "probe">): boolean {
  return row.probe === true;
}

/** A row can be tested when it has a free probe, or it is a declared connector whose
 * test names what is missing (variable, driver) and calls out only when it can. */
export function canTest(row: Pick<ConnectorRow, "probe" | "origin">): boolean {
  return row.probe === true || row.origin === "declared";
}

export function filterConnectors(
  rows: readonly ConnectorRow[],
  opts: { query?: string; category?: string | null; status?: string | null },
): ConnectorRow[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  return rows.filter((row) => {
    if (opts.category && row.category !== opts.category) return false;
    if (opts.status === "disabled") {
      if (isSwitchedOn(row)) return false;
    } else if (opts.status && row.status !== opts.status) {
      return false;
    }
    if (!q) return true;
    return (
      row.name.toLowerCase().includes(q) ||
      row.category.toLowerCase().includes(q) ||
      row.id.toLowerCase().includes(q) ||
      row.supported_kinds.some((k) => k.toLowerCase().includes(q))
    );
  });
}

const CATEGORY_LABELS: Record<string, string> = {
  markets: "Markets",
  crypto: "Crypto",
  macro: "Macro",
  news: "News",
  alternative: "Alternative",
  reference: "Reference",
  database: "Databases",
  cloud_storage: "Cloud storage",
  streaming: "Streaming",
  providers: "Providers",
  custom: "Custom",
  core: "Providers",
};

/** Reader-facing name of a catalogue category. Unknown keys read as written, never dropped. */
export function categoryLabel(category: string | null | undefined): string {
  if (!category) return "Other";
  return CATEGORY_LABELS[category] ?? category.replace(/_/g, " ");
}

export function categoriesOf(rows: readonly ConnectorRow[]): string[] {
  return Array.from(new Set(rows.map((r) => r.category))).sort();
}

export function keyLabel(
  row: Pick<ConnectorRow, "key_required" | "key_present" | "key_env">,
): string {
  if (row.key_required === false) return "No key";
  if (row.key_required === true) {
    if (row.key_present === true) return "Key set";
    if (row.key_present === false) return `Needs ${row.key_env ?? "a key"}`;
    return "Key required";
  }
  return "Unknown";
}

/* ----------------------------------------------------------------- run */

/** Parse the params box. Empty means no overrides; anything else must be a JSON object. */
export function parseParams(
  text: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        error: 'Parameters must be a JSON object, for example {"query": "bitcoin"}.',
      };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "Parameters are not valid JSON." };
  }
}

export function defaultParamsText(endpoint: ConnectorEndpoint | undefined): string {
  if (!endpoint) return "{}";
  const keys = Object.keys(endpoint.params);
  if (keys.length === 0) return "{}";
  return JSON.stringify(endpoint.params, null, 2);
}

export function fmtCell(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number")
    return Number.isFinite(value)
      ? value.toLocaleString(undefined, { maximumFractionDigits: 6 })
      : "—";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Header and body arrays for downloadCsv, taken from the rows exactly as returned. */
export function csvTable(
  columns: readonly string[],
  rows: readonly Record<string, unknown>[],
): {
  header: string[];
  body: unknown[][];
} {
  // An object cell would otherwise be written as "[object Object]"; keep it as JSON text.
  const cell = (value: unknown): unknown => {
    if (value === undefined) return null;
    if (value !== null && typeof value === "object") return JSON.stringify(value);
    return value;
  };
  return {
    header: [...columns],
    body: rows.map((row) => columns.map((c) => cell(row[c]))),
  };
}

/* ----------------------------------------------------------------- mapping */

/** A safe column name from a dotted path: "data.price.last" -> "price_last". */
export function columnFromPath(path: string): string {
  const parts = path.split(".").filter(Boolean);
  const tail = parts.slice(-2).join("_");
  return tail.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "value";
}

export function draftsFromFields(fields: readonly FieldOption[]): MappingDraft[] {
  const used = new Set<string>();
  return fields.map((f) => {
    let column = columnFromPath(f.path);
    let n = 2;
    while (used.has(column)) column = `${columnFromPath(f.path)}_${n++}`;
    used.add(column);
    return {
      path: f.path,
      column,
      type: (["text", "number", "date", "bool"].includes(f.type)
        ? f.type
        : "text") as MappingType,
      enabled: true,
    };
  });
}

/** Enabled drafts as the mapping JSON the backend expects, with duplicate columns rejected. */
export function mappingFromDrafts(
  drafts: readonly MappingDraft[],
):
  | { ok: true; value: { column: string; path: string; type: MappingType }[] }
  | { ok: false; error: string } {
  const enabled = drafts.filter((d) => d.enabled);
  if (enabled.length === 0) return { ok: false, error: "Choose at least one field." };
  const names = new Set<string>();
  for (const d of enabled) {
    const column = d.column.trim();
    if (!column) return { ok: false, error: "Every mapped field needs a column name." };
    if (names.has(column))
      return { ok: false, error: `Column name "${column}" is used twice.` };
    names.add(column);
  }
  return {
    ok: true,
    value: enabled.map((d) => ({ column: d.column.trim(), path: d.path, type: d.type })),
  };
}

/* ----------------------------------------------------------------- hub */

export function formatAgeMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

export function filterChannels(
  channels: readonly HubChannel[],
  query: string,
): HubChannel[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...channels];
  return channels.filter((c) => String(c.topic ?? "").toLowerCase().includes(q));
}
