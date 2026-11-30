/**
 * Tool catalogue for ASK and the agent editor: every function the assistant can
 * call, grouped by category, with a text filter and a detail panel.
 *
 * Sources, each named on screen:
 * - the function index already loaded into the app store (list, description, usage example);
 * - the function's manifest and read-only flag (/api/ask/tools/{code}), fetched when a row is selected;
 * - call counts from saved ASK conversations only, carried on the selected tool's
 *   detail (/api/ask/tools/{code}). Calls made elsewhere are not counted, and an
 *   unloaded count is shown as unknown, never as zero.
 */
import { useEffect, useMemo, useState } from "react";
import {
  fetchToolDetail,
  type AskToolDetail,
  type AskToolUsageRow,
} from "@/lib/ask";
import type { FunctionEntry } from "@/lib/sidecar";
import { useAppStore, type FunctionIndexMeta } from "@/lib/store";
import { copyText } from "@/lib/ask-markdown";
import { fuzzyScore } from "@/lib/fuzzy";
import { ProvenanceButton, type ProvenanceSource } from "../awareness/ProvenanceButton";

/**
 * Provenance of one catalogue row: the function index entry it was listed from.
 * The as-of time is the moment the index was received from the engine; the
 * bundled offline fallback has none, so its row carries no time.
 */
export function rowProvenance(
  entry: Pick<FunctionEntry, "code" | "category">,
  meta: FunctionIndexMeta | null = null,
): ProvenanceSource {
  const bundled = meta?.source === "bundled";
  return {
    provider: bundled
      ? "Bundled function index (fallback, engine index not loaded)"
      : "Function index (/api/function-index)",
    basis: `${entry.category} · manifest entry ${entry.code}`,
    fetched_at: meta?.asOf ?? null,
    url: null,
  };
}

/** "2026-11-30 14:05 UTC", or null when the stamp does not parse. */
export function formatAsOf(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parsed.getUTCFullYear()}-${pad(parsed.getUTCMonth() + 1)}-${pad(parsed.getUTCDate())} ${pad(parsed.getUTCHours())}:${pad(parsed.getUTCMinutes())} UTC`;
}

/** Header wording naming the source and as-of time of the catalogue. */
export function describeCatalogSource(meta: FunctionIndexMeta | null): string {
  if (meta?.source === "bundled") {
    return "source: bundled fallback index · engine index not loaded · as of not recorded";
  }
  const asOf = formatAsOf(meta?.asOf);
  return asOf
    ? `source: function index · as of ${asOf}`
    : "source: function index · as of not recorded";
}

export const CATALOG_ALL = "all";
/** An agent may hold at most this many functions (backend studio limit). */
export const MAX_AGENT_FUNCTIONS = 12;

/**
 * Filter across code, name and category with the Palette's fuzzy ranker, plus a
 * plain substring match on the description (the ranker does not read it).
 */
export function matchesCatalogFilter(entry: FunctionEntry, filter: string): boolean {
  const term = filter.trim();
  if (!term) return true;
  if (fuzzyScore(entry, term) !== null) return true;
  return (entry.description ?? "").toLowerCase().includes(term.toLowerCase());
}

/** Entries sorted by category, then code, grouped for display. */
export function groupByCategory(
  entries: readonly FunctionEntry[],
): Array<{ category: string; items: FunctionEntry[] }> {
  const groups = new Map<string, FunctionEntry[]>();
  for (const entry of entries) {
    const key = entry.category || "other";
    const bucket = groups.get(key) ?? [];
    bucket.push(entry);
    groups.set(key, bucket);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, items]) => ({
      category,
      items: [...items].sort((x, y) => x.code.localeCompare(y.code)),
    }));
}

/**
 * Adds one code to an agent's comma-separated allowed-functions text. Codes are
 * upper-cased and deduplicated; a full list is refused with the reason.
 */
export function appendAgentFunction(
  current: string,
  code: string,
): { value: string; added: boolean; error: string | null } {
  const existing = current
    .split(/[\s,]+/)
    .map((part) => part.trim().toUpperCase())
    .filter((part) => part.length > 0);
  const upper = code.trim().toUpperCase();
  if (existing.includes(upper)) return { value: current, added: false, error: null };
  if (existing.length >= MAX_AGENT_FUNCTIONS) {
    return {
      value: current,
      added: false,
      error: `An agent may use at most ${MAX_AGENT_FUNCTIONS} functions. Remove one first.`,
    };
  }
  return { value: [...existing, upper].join(", "), added: true, error: null };
}

/** Plain wording for one code's saved-conversation count. Null means not loaded. */
export function describeUsage(row: AskToolUsageRow | null, loaded: boolean): string {
  if (!loaded) return "Usage not loaded yet.";
  if (!row) return "Not called in saved conversations.";
  const times = row.calls === 1 ? "1 time" : `${row.calls} times`;
  const when = row.last_used_at ? `, last used ${formatAsOf(row.last_used_at) ?? row.last_used_at}` : "";
  return `Called ${times} in saved conversations${when}.`;
}

type Loaded<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: T; receivedAt: string }
  | { status: "error"; message: string };

export interface ToolCatalogProps {
  /** Test seam; defaults to the app store's function index. */
  entries?: readonly FunctionEntry[];
  /** Test seam; defaults to the store's source and as-of record of the index. */
  indexMeta?: FunctionIndexMeta | null;
  /** Called with a code when the user asks to ask about it. */
  onUseInAsk?: (code: string) => void;
  /**
   * Called with a code when the user adds it to an agent. The button is only
   * enabled for read-only functions; the agent editor applies the change.
   */
  onAddToAgent?: (code: string) => void;
}

export function ToolCatalog({
  entries: entriesProp,
  indexMeta: indexMetaProp,
  onUseInAsk,
  onAddToAgent,
}: ToolCatalogProps) {
  const storeEntries = useAppStore((s) => s.functionIndex);
  const storeMeta = useAppStore((s) => s.functionIndexMeta);
  const entries = entriesProp ?? storeEntries;
  const meta = entriesProp ? (indexMetaProp ?? null) : storeMeta;
  const [filter, setFilter] = useState("");
  const [category, setCategory] = useState(CATALOG_ALL);
  const [selected, setSelected] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copyBlocked, setCopyBlocked] = useState(false);
  const [detail, setDetail] = useState<Loaded<AskToolDetail>>({ status: "idle" });

  const groups = useMemo(() => {
    const visible = entries.filter(
      (e) =>
        (category === CATALOG_ALL || e.category === category) &&
        matchesCatalogFilter(e, filter),
    );
    return groupByCategory(visible);
  }, [entries, filter, category]);
  const categories = useMemo(() => groupByCategory(entries).map((g) => g.category), [entries]);

  const selectedEntry = entries.find((e) => e.code === selected) ?? null;
  // A detail loaded for the previous selection must never gate the current one.
  const currentDetail: Loaded<AskToolDetail> =
    detail.status === "ready" && detail.data.code !== selected ? { status: "loading" } : detail;

  // Manifest detail for the selected code. Cancelled when the selection moves on.
  useEffect(() => {
    if (!selected) {
      setDetail({ status: "idle" });
      return;
    }
    let cancelled = false;
    setDetail({ status: "loading" });
    fetchToolDetail(selected).then(
      (data) => {
        if (!cancelled) {
          setDetail({ status: "ready", data, receivedAt: new Date().toISOString() });
        }
      },
      (err: unknown) => {
        if (!cancelled) {
          setDetail({ status: "error", message: err instanceof Error ? err.message : String(err) });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const copyCode = async (code: string) => {
    const ok = await copyText(code);
    setCopied(ok ? code : null);
    setCopyBlocked(!ok);
  };

  if (entries.length === 0) {
    return (
      <section
        aria-label="Tool catalogue"
        style={{ padding: 16, fontSize: 12, color: "var(--text-mute)" }}
      >
        The function index is not loaded yet. Source: the app function index
        (/api/function-index). Try again in a moment.
      </section>
    );
  }

  const visibleCount = groups.reduce((n, g) => n + g.items.length, 0);
  // Usage arrives with the selected tool's detail, so it is never read for a stale selection.
  const usageRow: AskToolUsageRow | null =
    currentDetail.status === "ready" && currentDetail.data.usage && currentDetail.data.usage.calls > 0
      ? {
          code: currentDetail.data.code,
          calls: currentDetail.data.usage.calls,
          last_used_at: currentDetail.data.usage.last_used_at,
        }
      : null;
  const usageLoaded = currentDetail.status === "ready" && Boolean(currentDetail.data.usage);

  return (
    <section
      aria-label="Tool catalogue"
      data-testid="ask-tool-catalog"
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(220px, 1fr) minmax(0, 1.4fr)",
        gap: 12,
        padding: 12,
        minHeight: 0,
        flex: 1,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 8, minHeight: 0 }}>
        <div style={{ display: "flex", gap: 6 }}>
          <label className="u-sr-only" htmlFor="ask-tool-filter">
            Filter tools
          </label>
          <input
            id="ask-tool-filter"
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter by code, name or category"
            style={{ flex: 1, minWidth: 0, padding: "4px 8px", fontSize: 12 }}
          />
          <label className="u-sr-only" htmlFor="ask-tool-category">
            Category
          </label>
          <select
            id="ask-tool-category"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            style={{ fontSize: 12 }}
          >
            <option value={CATALOG_ALL}>All categories</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <div style={{ fontSize: 11, color: "var(--text-mute)" }}>
          {visibleCount} of {entries.length} tools · {describeCatalogSource(meta)}
        </div>
        <div
          style={{
            overflow: "auto",
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          {groups.map((group) => (
            <div key={group.category}>
              <div
                style={{
                  fontSize: 11,
                  textTransform: "uppercase",
                  color: "var(--text-mute)",
                  marginBottom: 4,
                }}
              >
                {group.category}
              </div>
              {group.items.map((item) => (
                <div
                  key={item.code}
                  data-testid="tool-catalog-row"
                  style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}
                >
                  <button
                    type="button"
                    aria-pressed={selected === item.code}
                    onClick={() => {
                      setSelected(item.code);
                      setCopied(null);
                      setCopyBlocked(false);
                    }}
                    style={{
                      display: "flex",
                      flex: 1,
                      minWidth: 0,
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "4px 6px",
                      fontSize: 12,
                      background: selected === item.code ? "var(--surface-2)" : "transparent",
                      color: "var(--text-primary)",
                      border: "none",
                      borderRadius: 4,
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                  >
                    <span style={{ fontVariantNumeric: "tabular-nums" }}>{item.code}</span>
                    <span
                      style={{
                        color: "var(--text-mute)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {item.name}
                    </span>
                  </button>
                  <ProvenanceButton
                    subject={item.name}
                    sources={[rowProvenance(item, meta)]}
                  />
                </div>
              ))}
            </div>
          ))}
          {groups.length === 0 ? (
            <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
              No tools match this filter.
            </p>
          ) : null}
        </div>
      </div>
      <div style={{ minHeight: 0, overflow: "auto" }} aria-live="polite">
        {selectedEntry ? (
          <article
            style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12 }}
          >
            <header
              style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}
            >
              <strong style={{ fontSize: 14, fontVariantNumeric: "tabular-nums" }}>
                {selectedEntry.code}
              </strong>
              <span>{selectedEntry.name}</span>
              <span style={{ color: "var(--text-mute)" }}>{selectedEntry.category}</span>
            </header>
            {selectedEntry.description ? (
              <p style={{ margin: 0 }}>{selectedEntry.description}</p>
            ) : null}
            {selectedEntry.usage?.purpose ? (
              <p style={{ margin: 0 }}>
                <b>Purpose:</b> {selectedEntry.usage.purpose}
              </p>
            ) : null}
            {selectedEntry.usage?.scope ? (
              <p style={{ margin: 0 }}>
                <b>Scope:</b> {selectedEntry.usage.scope}
              </p>
            ) : null}
            {selectedEntry.usage?.steps && selectedEntry.usage.steps.length > 0 ? (
              <div>
                <b>Steps</b>
                <ol style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                  {selectedEntry.usage.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </div>
            ) : null}
            {selectedEntry.usage?.example !== undefined ? (
              <div>
                <b>Usage example</b>
                <pre
                  className="u-mono"
                  style={{
                    margin: "4px 0 0",
                    padding: 8,
                    fontSize: 11,
                    background: "var(--surface-2)",
                    borderRadius: 4,
                    overflow: "auto",
                  }}
                >
                  {JSON.stringify(selectedEntry.usage.example, null, 2)}
                </pre>
              </div>
            ) : null}

            <ManifestSection detail={currentDetail} />

            <section aria-label="Saved usage" style={{ display: "grid", gap: 2 }}>
              <b>Usage</b>
              <span style={{ color: "var(--text-mute)" }}>
                From saved conversations only
                {currentDetail.status === "ready" && currentDetail.data.usage
                  ? ` · source: ${currentDetail.data.usage.source} · as of ${formatAsOf(currentDetail.data.usage.as_of) ?? "not recorded"}`
                  : ""}
                .
              </span>
              {currentDetail.status === "error" ? (
                <span role="status" style={{ color: "var(--warn)" }}>
                  Usage unavailable: {currentDetail.message}
                </span>
              ) : currentDetail.status === "ready" && !usageLoaded ? (
                <span role="status" style={{ color: "var(--warn)" }}>
                  Usage unavailable: the saved conversations could not be read.
                </span>
              ) : (
                <span data-testid="ask-tool-usage" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {currentDetail.status === "ready"
                    ? describeUsage(usageRow, true)
                    : currentDetail.status === "loading"
                      ? "Loading saved usage…"
                      : "Usage not loaded yet."}
                </span>
              )}
            </section>

            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => void copyCode(selectedEntry.code)}
              >
                Copy code
              </button>
              {onUseInAsk ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => onUseInAsk(selectedEntry.code)}
                >
                  Ask about {selectedEntry.code}
                </button>
              ) : null}
              {onAddToAgent ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  disabled={currentDetail.status !== "ready" || !currentDetail.data.read_only}
                  onClick={() => onAddToAgent(selectedEntry.code)}
                >
                  Add to agent
                </button>
              ) : null}
              {copied === selectedEntry.code ? (
                <span role="status" style={{ color: "var(--text-mute)" }}>
                  Copied
                </span>
              ) : null}
              {copyBlocked ? (
                <span role="status" style={{ color: "var(--warn)" }}>
                  Copy was blocked: select the code and copy it instead
                </span>
              ) : null}
            </div>
            {onAddToAgent && currentDetail.status === "ready" && !currentDetail.data.read_only ? (
              <p style={{ margin: 0, color: "var(--text-mute)" }}>
                Agents can only use read-only functions, so this one cannot be added.
              </p>
            ) : null}
          </article>
        ) : (
          <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
            Select a tool to see its parameters, provider and saved usage.
          </p>
        )}
      </div>
    </section>
  );
}

/** Manifest parameters, provider chain and agent eligibility for the selected tool. */
function ManifestSection({ detail }: { detail: Loaded<AskToolDetail> }) {
  if (detail.status === "idle") return null;
  if (detail.status === "loading") {
    return <p style={{ margin: 0, color: "var(--text-mute)" }}>Loading parameters…</p>;
  }
  if (detail.status === "error") {
    return (
      <p role="status" style={{ margin: 0, color: "var(--warn)" }}>
        Parameters unavailable: {detail.message}
      </p>
    );
  }
  const tool = detail.data;
  if (!tool.registered) {
    return (
      <p style={{ margin: 0, color: "var(--text-mute)" }}>
        This code is not registered with the engine, so it has no parameters.
      </p>
    );
  }
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <b>Parameters (manifest)</b>
      {tool.parameters.length === 0 ? (
        <span style={{ color: "var(--text-mute)" }}>This function takes no manifest parameters.</span>
      ) : (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {tool.parameters.map((p) => (
            <li key={p.name}>
              <span className="u-mono">{p.name}</span>
              {p.required ? " (required)" : ""}
              {p.unit ? ` · ${p.unit}` : ""}
              {p.description ? ` — ${p.description}` : ""}
            </li>
          ))}
        </ul>
      )}
      {tool.provider ? (
        <span style={{ color: "var(--text-mute)" }}>
          Data source: {tool.provider.primary}
          {tool.provider.fallbacks.length > 0 ? `, then ${tool.provider.fallbacks.join(", ")}` : ""}
          {tool.provider.acceptable_modes.length > 0
            ? ` · data modes: ${tool.provider.acceptable_modes.join(", ")}`
            : ""}
        </span>
      ) : null}
      <span style={{ color: "var(--text-mute)" }}>
        {tool.read_only ? "Read-only: agents may use it." : "Not read-only: agents may not use it."}
      </span>
      <span style={{ color: "var(--text-mute)" }}>
        Source: engine manifest · as of {formatAsOf(detail.receivedAt) ?? "not recorded"}
      </span>
    </div>
  );
}
