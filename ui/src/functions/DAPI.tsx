/**
 * DAPI — ShowMe Data API explorer.
 *
 * Surfaces the sidecar's REST manifest (backend api/dapi.py via the
 * standard /api/fn/DAPI route): one row per route with method, path,
 * purpose and an honest mutates_state badge. Client-side filters over
 * method / state-changing / free text; selecting a row reveals the
 * request-body shape, response shape, an example path, and a one-click
 * "copy as cURL" so Excel/external clients can wire against the same
 * contract the engine serves. source_mode is surfaced verbatim:
 * curated_manifest vs live_router_introspection.
 *
 * L7: converted from an inert <ul> to the shared DataGrid (sortable
 * method/path/purpose columns, keyboard cell navigation) with row
 * expand-on-click and the method/state filter chips.
 */
import { useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { PaneState } from "@/design-system/PaneState";
import { copyTextToClipboard } from "@/design-system/clipboard";
import { sidecarBaseUrl } from "@/lib/sidecar";
import { useFunction } from "@/lib/useFunction";
import { isText, oneOf, usePaneState } from "@/lib/workspace";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";

interface DAPIRoute {
  method?: string;
  path?: string;
  purpose?: string;
  request_body?: string;
  response_shape?: string;
  mutates_state?: string;
  example?: string;
}

interface DAPISummary {
  base_url?: string;
  endpoints?: number;
  total_routes?: number;
  state_changing?: number;
  filter?: string;
  source_mode?: string;
}

interface DAPIData {
  rows?: DAPIRoute[];
  summary?: DAPISummary;
  methodology?: string;
}

/**
 * F9 [M]: curated rows carry combined verbs ("GET/POST", "GET/POST/DELETE").
 * Split them so each concrete verb gets its own pill, the method filter
 * matches any accepted verb, and `copy as cURL` emits ONE valid verb.
 */
function methodVerbs(method: string | undefined): string[] {
  return String(method ?? "")
    .split("/")
    .map((v) => v.trim().toUpperCase())
    .filter(Boolean);
}

/** Concrete verb used for cURL copies (first listed verb, deterministic). */
function urlVerb(method: string | undefined): string {
  return methodVerbs(method)[0] ?? "GET";
}

function verbTone(verb: string): "accent" | "warn" | "negative" | "muted" {
  if (verb === "DELETE") return "negative";
  if (verb === "POST" || verb === "PUT" || verb === "PATCH") return "warn";
  if (verb === "GET") return "accent";
  return "muted";
}

function mutatesBadge(state: string): { label: string; tone: "negative" | "warn" | "muted" } | null {
  const text = state.trim().toLowerCase();
  if (text.startsWith("yes")) return { label: "mutates state", tone: "negative" };
  if (text.startsWith("depends")) return { label: "may mutate", tone: "warn" };
  if (!text || text === "no") return null;
  return { label: state, tone: "warn" };
}

type StateFilter = "all" | "read" | "mutating";
const isStateFilter = oneOf<StateFilter>(["all", "read", "mutating"]);

export function DAPIPane({ code }: FunctionPaneProps) {
  const [filter, setFilter] = usePaneState<string>("filter", "", isText);
  const [storedMethod, setMethodFilter] = usePaneState<string>("method", "ALL", isText);
  const [stateFilter, setStateFilter] = usePaneState<StateFilter>("state", "all", isStateFilter);
  const [expanded, setExpanded] = useState<string | null>(null);
  const { state, data, error, refetch } = useFunction<DAPIData>({ code });

  const payload = data?.data;
  const routes: DAPIRoute[] = useMemo(() => payload?.rows ?? [], [payload]);
  const summary = payload?.summary;

  const methods = useMemo(() => {
    const set = new Set<string>();
    for (const route of routes) {
      for (const verb of methodVerbs(route.method)) set.add(verb);
    }
    return ["ALL", ...Array.from(set).sort()];
  }, [routes]);
  // A method remembered from an earlier session may no longer be offered; fall back to ALL
  // rather than filtering every route out with no chip shown as active.
  const methodFilter = methods.includes(storedMethod) ? storedMethod : "ALL";

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return routes.filter((route) => {
      if (
        methodFilter !== "ALL" &&
        !methodVerbs(route.method).includes(methodFilter)
      ) {
        return false;
      }
      if (stateFilter !== "all") {
        const mutates = (route.mutates_state ?? "").trim().toLowerCase().startsWith("yes") ||
          (route.mutates_state ?? "").trim().toLowerCase().startsWith("depends");
        if (stateFilter === "mutating" && !mutates) return false;
        if (stateFilter === "read" && mutates) return false;
      }
      if (!needle) return true;
      return `${route.method ?? ""} ${route.path ?? ""} ${route.purpose ?? ""}`
        .toLowerCase()
        .includes(needle);
    });
  }, [routes, filter, methodFilter, stateFilter]);

  const isLive =
    (summary?.source_mode ?? "") === "live_router_introspection";
  // The engine no longer invents a base URL (it does not know the bound port);
  // the pane uses the sidecar address it is actually connected to.
  const baseUrl = summary?.base_url || sidecarBaseUrl();

  const COLS: DataGridColumn<DAPIRoute>[] = useMemo(
    () => [
      {
        key: "method",
        header: "Method",
        width: 96,
        sortable: true,
        sortValue: (r) => r.method ?? "",
        render: (r) => {
          const verbs = methodVerbs(r.method);
          if (verbs.length === 0) return <span className="u-text-mute">—</span>;
          return (
            <span style={methodCellStyle}>
              {verbs.map((verb) => (
                <Pill
                  key={verb}
                  tone={verbTone(verb)}
                  variant="soft"
                  withDot={false}
                >
                  {verb}
                </Pill>
              ))}
            </span>
          );
        },
      },
      {
        key: "path",
        header: "Path",
        width: 280,
        sortable: true,
        sortValue: (r) => r.path ?? "",
        render: (r) => <span style={pathStyle}>{r.path ?? "—"}</span>,
      },
      {
        key: "purpose",
        header: "Purpose",
        sortable: true,
        sortValue: (r) => r.purpose ?? "",
        render: (r) => <span style={purposeStyle}>{r.purpose ?? ""}</span>,
      },
      {
        key: "state",
        header: "State",
        width: 130,
        render: (r) => {
          const badge = mutatesBadge(r.mutates_state ?? "");
          return badge ? (
            <Pill tone={badge.tone} variant="soft" withDot={false}>
              {badge.label}
            </Pill>
          ) : (
            <span className="u-text-mute">read-only</span>
          );
        },
      },
    ],
    [],
  );

  const expandedRoute = useMemo(
    () => routes.find((r) => `${r.method ?? ""} ${r.path ?? ""}` === expanded),
    [routes, expanded],
  );

  const copyAsCurl = (route: DAPIRoute) => {
    const url = `${baseUrl.replace(/\/$/, "")}${route.path ?? ""}`;
    const body =
      route.request_body && route.request_body !== "-"
        ? ` \\\n  -H "Content-Type: application/json" \\\n  -d '${route.request_body.replace(/'/g, "'\\''")}'`
        : "";
    copyTextToClipboard(`curl -X ${urlVerb(route.method)} "${url}"${body}`);
  };

  const body = (
    <PaneState
      state={state}
      error={error}
      empty={routes.length === 0}
      emptyTitle="No API routes returned"
      emptyBody="The sidecar route manifest is empty — the engine may still be attaching."
      onRetry={refetch}
    >
      <div className="u-grid-gap-14">
        <div style={chipRowStyle} role="group" aria-label="Method filter">
          {methods.map((m) => {
            const active = methodFilter === m;
            return (
              <button
                key={m}
                type="button"
                className={`fn-segmented__opt${active ? " fn-segmented__opt--active" : ""}`}
                aria-pressed={active}
                onClick={() => setMethodFilter(m)}
                title={`Filter method ${m}`}
              >
                {m}
              </button>
            );
          })}
        </div>
        <div style={chipRowStyle} role="group" aria-label="State filter">
          {(["all", "read", "mutating"] as StateFilter[]).map((s) => {
            const active = stateFilter === s;
            return (
              <button
                key={s}
                type="button"
                className={`fn-segmented__opt${active ? " fn-segmented__opt--active" : ""}`}
                aria-pressed={active}
                onClick={() => setStateFilter(s)}
                title={`Filter state ${s}`}
              >
                {s}
              </button>
            );
          })}
        </div>
        {visible.length === 0 ? (
          <PaneState
            state="ok"
            empty
            emptyTitle={`No routes match the current filters`}
            emptyBody="Clear the filter box or chips to see all routes."
            emptyAction={
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setFilter("");
                  setMethodFilter("ALL");
                  setStateFilter("all");
                }}
              >
                Clear filters
              </button>
            }
          />
        ) : (
          <DataGrid
            columns={COLS}
            rows={visible}
            rowKey={(r) => `${r.method ?? ""} ${r.path ?? ""}`}
            density="compact"
            ariaLabel="Sidecar REST routes"
            defaultSortKey="path"
            defaultSortDir="none"
            keyboardNavigable
            onRowClick={(route) => {
              const key = `${route.method ?? ""} ${route.path ?? ""}`;
              setExpanded((prev) => (prev === key ? null : key));
            }}
          />
        )}
        {expandedRoute ? (
          <dl
            style={detailStyle}
            aria-label={`Route details for ${expandedRoute.path ?? "route"}`}
          >
            <div style={detailHeaderRowStyle}>
              <span style={sectionTitleStyle}>Route contract</span>
              <button
                type="button"
                className="btn"
                title="Copy as cURL"
                aria-label={`Copy ${urlVerb(expandedRoute.method)} ${expandedRoute.path ?? ""} as cURL`}
                onClick={() => copyAsCurl(expandedRoute)}
              >
                ⧉ copy as cURL
              </button>
            </div>
            <div style={detailRowStyle}>
              <dt style={dtStyle}>Request body</dt>
              <dd style={ddStyle}>{expandedRoute.request_body ?? "—"}</dd>
            </div>
            <div style={detailRowStyle}>
              <dt style={dtStyle}>Response</dt>
              <dd style={ddStyle}>{expandedRoute.response_shape ?? "—"}</dd>
            </div>
            <div style={detailRowStyle}>
              <dt style={dtStyle}>Example</dt>
              <dd style={ddStyle}>{expandedRoute.example ?? "—"}</dd>
            </div>
            <div style={detailRowStyle}>
              <dt style={dtStyle}>Base URL</dt>
              <dd style={ddStyle}>{baseUrl}</dd>
            </div>
          </dl>
        ) : null}
      </div>
    </PaneState>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Data API Explorer"
          subtitle={`${visible.length} of ${summary?.total_routes ?? routes.length} routes · ${summary?.state_changing ?? 0} state-changing`}
          trailing={
            <FunctionControlGroup>
              <Pill
                tone={isLive ? "positive" : "muted"}
                variant="soft"
                withDot={false}
              >
                {summary?.source_mode ?? "—"}
              </Pill>
              <input
                type="search"
                aria-label="Filter routes"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="method, path, purpose"
                style={inputStyle}
              />
              <LoadStatePill state={state} status={state === "ok" ? "ok" : undefined} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection
            label="sources"
            value={data?.sources?.join(", ") || "—"}
          />
          <StatusDivider />
          <StatusSection label="routes" value={`${visible.length}/${summary?.total_routes ?? routes.length}`} />
          <StatusDivider />
          <StatusSection label="state-changing" value={summary?.state_changing ?? 0} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection label="source" value={summary?.source_mode ?? "—"} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

const methodCellStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  flexWrap: "wrap",
};

const pathStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
  whiteSpace: "nowrap",
};

const purposeStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: "var(--font-size-sm)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const detailStyle: CSSProperties = {
  margin: 0,
  padding: "8px 10px",
  display: "grid",
  gap: 3,
  background: "var(--surface-1)",
  borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border-subtle)",
};

const detailHeaderRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  marginBottom: 2,
};

const detailRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: 10,
};

const dtStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: "var(--font-size-xs)",
  fontFamily: "JetBrains Mono, monospace",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  width: 110,
  flexShrink: 0,
};

const ddStyle: CSSProperties = {
  margin: 0,
  color: "var(--text-primary)",
  fontSize: "var(--font-size-sm)",
  fontFamily: "JetBrains Mono, monospace",
  overflowWrap: "anywhere",
};

const sectionTitleStyle: CSSProperties = {
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
};

const chipRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  flexWrap: "wrap",
};

const inputStyle: CSSProperties = {
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  color: "var(--text-primary)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-md)",
  height: 24,
  padding: "0 6px",
  width: 170,
};
