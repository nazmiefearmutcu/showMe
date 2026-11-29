/**
 * Tool catalogue for ASK: every function the assistant can call, grouped by
 * category, with a text filter, a detail panel and copy-code.
 *
 * Source: the function index already loaded into the app store (the same list
 * behind the command palette). Per-function call counts are not exposed by the
 * index, so the panel says so instead of showing a number.
 */
import { useMemo, useState } from "react";
import type { FunctionEntry } from "@/lib/sidecar";
import { useAppStore } from "@/lib/store";
import { copyText } from "@/lib/ask-markdown";

export const CATALOG_ALL = "all";

/** Case-insensitive match across code, name, category and description. */
export function matchesCatalogFilter(entry: FunctionEntry, filter: string): boolean {
  const term = filter.trim().toLowerCase();
  if (!term) return true;
  return [entry.code, entry.name, entry.category, entry.description].some((field) =>
    (field ?? "").toLowerCase().includes(term),
  );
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

export interface ToolCatalogProps {
  /** Test seam; defaults to the app store's function index. */
  entries?: readonly FunctionEntry[];
  /** Called with a code when the user asks to ask about it. */
  onUseInAsk?: (code: string) => void;
}

export function ToolCatalog({ entries: entriesProp, onUseInAsk }: ToolCatalogProps) {
  const storeEntries = useAppStore((s) => s.functionIndex);
  const entries = entriesProp ?? storeEntries;
  const [filter, setFilter] = useState("");
  const [category, setCategory] = useState(CATALOG_ALL);
  const [selected, setSelected] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copyBlocked, setCopyBlocked] = useState(false);

  const categories = useMemo(
    () => groupByCategory(entries).map((g) => g.category),
    [entries],
  );
  const groups = useMemo(() => {
    const visible = entries.filter(
      (e) =>
        (category === CATALOG_ALL || e.category === category) &&
        matchesCatalogFilter(e, filter),
    );
    return groupByCategory(visible);
  }, [entries, filter, category]);

  const detail = entries.find((e) => e.code === selected) ?? null;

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
          {groups.reduce((n, g) => n + g.items.length, 0)} of {entries.length} tools ·
          source: function index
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
                <button
                  key={item.code}
                  type="button"
                  aria-pressed={selected === item.code}
                  onClick={() => {
                    setSelected(item.code);
                    setCopied(null);
                    setCopyBlocked(false);
                  }}
                  style={{
                    display: "flex",
                    width: "100%",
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
        {detail ? (
          <article
            style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12 }}
          >
            <header
              style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}
            >
              <strong style={{ fontSize: 14, fontVariantNumeric: "tabular-nums" }}>
                {detail.code}
              </strong>
              <span>{detail.name}</span>
              <span style={{ color: "var(--text-mute)" }}>{detail.category}</span>
            </header>
            {detail.description ? <p style={{ margin: 0 }}>{detail.description}</p> : null}
            {detail.usage?.purpose ? (
              <p style={{ margin: 0 }}>
                <b>Purpose:</b> {detail.usage.purpose}
              </p>
            ) : null}
            {detail.usage?.scope ? (
              <p style={{ margin: 0 }}>
                <b>Scope:</b> {detail.usage.scope}
              </p>
            ) : null}
            {detail.usage?.inputs && detail.usage.inputs.length > 0 ? (
              <div>
                <b>Inputs</b>
                <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                  {detail.usage.inputs.map((input) => (
                    <li key={input}>{input}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {detail.usage?.steps && detail.usage.steps.length > 0 ? (
              <div>
                <b>Steps</b>
                <ol style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                  {detail.usage.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </div>
            ) : null}
            <p style={{ margin: 0, color: "var(--text-mute)" }}>
              Call counts: not exposed by the function index in this build.
            </p>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => void copyCode(detail.code)}
              >
                Copy code
              </button>
              {onUseInAsk ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => onUseInAsk(detail.code)}
                >
                  Ask about {detail.code}
                </button>
              ) : null}
              {copied === detail.code ? (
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
          </article>
        ) : (
          <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
            Select a tool to see its inputs and steps.
          </p>
        )}
      </div>
    </section>
  );
}
