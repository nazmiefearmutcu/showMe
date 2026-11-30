/**
 * AKSH — China and Hong Kong endpoint browser.
 *
 * A searchable list of the 20 curated, keyless Eastmoney and Sina endpoints (the list
 * comes from the backend catalogue, so the pane and the server share one source), a
 * parameter form built from the chosen endpoint, and the answer as a table.
 *
 * Honesty: a provider failure, an empty answer and a rejected parameter each show their
 * own state with the reason; a missing value is a dash, never zero. The request that was
 * sent is shown under "Request", and "Copy as Python" copies that same request.
 *
 * Queries update when "Run query" is pressed; there is no separate refresh control.
 */
import { useMemo, useState, type FormEvent } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { isText, usePaneState } from "@/lib/workspace";
import { FunctionControlGroup } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";

interface AksColumn {
  key: string;
  label: string;
}

interface AksParam {
  name: string;
  label: string;
  kind: "text" | "date" | "int";
  default: string | number | null;
  help: string;
  required: boolean;
}

interface AksCatalogueEntry {
  id: string;
  provider: string;
  title: string;
  description: string;
  columns: AksColumn[];
  params: AksParam[];
  ttl_s: number;
}

interface AksRequest {
  method: string;
  url: string;
  params: Record<string, string | number>;
  headers: Record<string, string>;
}

interface AksData {
  status?: "ok" | "no_data" | "provider_unavailable" | "input_error";
  reason?: string | null;
  source?: string;
  as_of?: string | null;
  fetched_at?: string | null;
  endpoint?: { id: string; provider: string; title: string; description: string } | null;
  columns?: AksColumn[];
  rows?: Record<string, unknown>[];
  row_count?: number;
  request?: AksRequest | null;
  catalogue?: AksCatalogueEntry[];
  from_cache?: boolean;
}

interface AksApplied {
  endpoint: string;
  values: Record<string, string>;
}

const DEFAULT_ENDPOINT = "em_kline_daily";
const STATUS_TITLE: Record<string, string> = {
  input_error: "Check the input",
  provider_unavailable: "Provider unavailable",
  no_data: "No rows",
};

function defaultValues(entry: AksCatalogueEntry | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of entry?.params ?? []) {
    out[p.name] = p.default == null ? "" : String(p.default);
  }
  return out;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? value.toLocaleString("en-US", { maximumFractionDigits: 4 })
      : "—";
  }
  return String(value);
}

function pythonSnippet(request: AksRequest): string {
  const params = JSON.stringify(request.params, null, 4);
  const headers = JSON.stringify(request.headers, null, 4);
  return [
    "import httpx",
    "",
    `params = ${params}`,
    `headers = ${headers}`,
    `response = httpx.get("${request.url}", params=params, headers=headers, timeout=15)`,
    "print(response.status_code, response.text[:500])",
  ].join("\n");
}

export function AKSHPane({ code }: FunctionPaneProps) {
  const catalogueQuery = useFunction<AksData>({ code, params: { endpoint: "" } });
  const catalogue = useMemo(
    () => catalogueQuery.data?.data?.catalogue ?? [],
    [catalogueQuery.data],
  );

  const [endpointId, setEndpointId] = useState(DEFAULT_ENDPOINT);
  const [filter, setFilter] = usePaneState<string>("filter", "", isText);
  // Form values are kept per endpoint, so switching endpoints never mixes parameters.
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [applied, setApplied] = useState<AksApplied | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const entry = useMemo(
    () => catalogue.find((c) => c.id === endpointId),
    [catalogue, endpointId],
  );
  const draft = drafts[endpointId] ?? defaultValues(entry);

  const choose = (id: string) => {
    setEndpointId(id);
    setCopyState("idle");
  };

  const query =
    applied && applied.endpoint === endpointId
      ? { endpoint: applied.endpoint, ...applied.values }
      : entry
        ? { endpoint: entry.id, ...defaultValues(entry) }
        : { endpoint: endpointId };
  const main = useFunction<AksData>({ code, params: query, enabled: catalogue.length > 0 });
  const payload = main.data?.data;

  const visibleEndpoints = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return catalogue;
    return catalogue.filter(
      (c) =>
        c.id.toLowerCase().includes(needle) ||
        c.title.toLowerCase().includes(needle) ||
        c.provider.toLowerCase().includes(needle),
    );
  }, [catalogue, filter]);

  const columns = useMemo<DataGridColumn<Record<string, unknown>>[]>(
    () =>
      (payload?.columns ?? []).map((c) => ({
        key: c.key,
        header: c.label,
        numeric: typeof payload?.rows?.[0]?.[c.key] === "number",
        render: (row: Record<string, unknown>) => (
          <span style={numericStyle}>{cellText(row[c.key])}</span>
        ),
      })),
    [payload],
  );

  const onRun = (event: FormEvent) => {
    event.preventDefault();
    setApplied({ endpoint: endpointId, values: { ...draft } });
    setCopyState("idle");
  };

  const setField = (name: string, value: string) =>
    setDrafts((prev) => ({ ...prev, [endpointId]: { ...draft, [name]: value } }));

  const copyPython = async () => {
    const request = payload?.request;
    if (!request) return;
    try {
      await navigator.clipboard.writeText(pythonSnippet(request));
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  const status = payload?.status;
  const tone = status === "ok" ? "positive" : status === "no_data" ? "muted" : "warn";
  const pillText = status ? status.replace("_", " ") : "catalogue";
  const subtitle = `${payload?.source ?? "Eastmoney and Sina public endpoints (keyless)"}`;

  const list = (
    <nav aria-label="Endpoints" style={listStyle}>
      <input
        className="input"
        aria-label="Filter endpoints"
        placeholder="Filter endpoints"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        style={{ width: "100%" }}
      />
      {(["Eastmoney", "Sina"] as const).map((provider) => {
        const items = visibleEndpoints.filter((c) => c.provider === provider);
        if (items.length === 0) return null;
        return (
          <div key={provider} className="u-grid-gap-8">
            <div className="u-text-mute" style={groupLabelStyle}>
              {provider}
            </div>
            {items.map((c) => (
              <button
                key={c.id}
                type="button"
                className="btn"
                aria-pressed={c.id === endpointId}
                title={c.description}
                onClick={() => choose(c.id)}
                style={endpointButtonStyle}
              >
                {c.title}
              </button>
            ))}
          </div>
        );
      })}
    </nav>
  );

  const form = entry ? (
    <form onSubmit={onRun} aria-label="Endpoint parameters" style={formStyle}>
      <p className="u-text-mute" style={noteStyle}>
        {entry.description}
      </p>
      {entry.params.map((p) => (
        <label key={p.name} style={fieldStyle}>
          <span>{p.label}</span>
          <input
            className="input"
            name={p.name}
            value={draft[p.name] ?? ""}
            placeholder={p.kind === "date" ? "YYYY-MM-DD" : undefined}
            inputMode={p.kind === "int" ? "numeric" : undefined}
            required={p.required}
            onChange={(e) => setField(p.name, e.target.value)}
            aria-describedby={`aksh-help-${p.name}`}
          />
          <span id={`aksh-help-${p.name}`} className="u-text-mute" style={noteStyle}>
            {p.help || (p.kind === "int" ? "Whole number." : "")}
          </span>
        </label>
      ))}
      <div>
        <button type="submit" className="btn">
          Run query
        </button>
      </div>
    </form>
  ) : null;

  const answer = (
    <PaneState
      state={main.state}
      error={main.error}
      empty={!payload || payload.status !== "ok" || (payload.rows?.length ?? 0) === 0}
      emptyTitle={STATUS_TITLE[status ?? ""] ?? "No answer yet"}
      emptyBody={payload?.reason ?? "Choose an endpoint and run the query."}
      emptyIcon="⌁"
      onRetry={main.refetch}
    >
      <DataGrid<Record<string, unknown>>
        columns={columns}
        rows={payload?.rows ?? []}
        rowKey={(_r, i) => i}
        ariaLabel="Endpoint answer"
        density="compact"
        empty={<Empty title="No rows" body="The provider returned no rows." icon="∅" />}
      />
    </PaneState>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="China Endpoint Browser"
          subtitle={subtitle}
          trailing={
            <FunctionControlGroup>
              <Pill tone={tone} variant="soft">
                {pillText}
              </Pill>
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div style={layoutStyle}>
            {list}
            <div className="u-grid-gap-14" style={detailStyle}>
              {form}
              {answer}
              {payload?.request ? (
                <details>
                  <summary>Request</summary>
                  <p className="u-text-mute" style={noteStyle}>
                    {payload.request.method} {payload.request.url}
                  </p>
                  <pre style={preStyle}>
                    {JSON.stringify(payload.request.params, null, 2)}
                  </pre>
                  <button type="button" className="btn" onClick={copyPython}>
                    Copy as Python
                  </button>
                  {copyState === "copied" ? (
                    <span role="status" className="u-text-mute" style={noteStyle}>
                      {" "}
                      Copied.
                    </span>
                  ) : copyState === "failed" ? (
                    <span role="status" className="u-text-mute" style={noteStyle}>
                      {" "}
                      The clipboard is not available here.
                    </span>
                  ) : null}
                </details>
              ) : null}
              <p role="note" className="u-text-mute" style={noteStyle}>
                Eastmoney and Sina publish these endpoints for public use; they can change
                or throttle them. Units follow each provider; a field the provider does not
                label is shown by its position.
              </p>
            </div>
          </div>
        </PaneBody>
        <PaneFooter>
          <StatusSection
            label="source"
            value={payload?.endpoint?.provider ?? "—"}
            tone="accent"
          />
          <StatusSection label="as of" value={payload?.as_of ?? "—"} tone="accent" />
          <StatusSection
            label="rows"
            value={payload?.row_count != null ? String(payload.row_count) : "—"}
            tone="neutral"
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── styles ─────────────────────────────────────────────────────────── */

const numericStyle = { fontVariantNumeric: "tabular-nums", textAlign: "right" } as const;
const noteStyle = { margin: 0, fontSize: 12, lineHeight: 1.5 } as const;
const layoutStyle = {
  display: "flex",
  flexWrap: "wrap",
  gap: 16,
  alignItems: "flex-start",
} as const;
const listStyle = {
  display: "grid",
  gap: 10,
  flex: "0 1 240px",
  minWidth: 200,
  maxWidth: "100%",
  maxHeight: 520,
  overflow: "auto",
} as const;
const detailStyle = { flex: "1 1 360px", minWidth: 0 } as const;
const formStyle = {
  display: "grid",
  gap: 10,
  gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))",
} as const;
const fieldStyle = { display: "grid", gap: 4, fontSize: 12 } as const;
const groupLabelStyle = {
  fontSize: 11,
  letterSpacing: "0.04em",
  textTransform: "uppercase",
} as const;
const endpointButtonStyle = { textAlign: "left", width: "100%" } as const;
const preStyle = {
  margin: "6px 0",
  padding: 8,
  fontSize: 12,
  overflow: "auto",
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  borderRadius: 4,
} as const;
