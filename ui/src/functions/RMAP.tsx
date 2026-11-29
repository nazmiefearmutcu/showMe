/**
 * RMAP — Relationship Map (ticker-centred node-link graph).
 *
 * Shows the subject ticker in the centre with its holders, officers, peers,
 * approximate supply-chain partners and recent SEC filings around it. Every
 * node and edge comes from a backend source that already runs elsewhere in
 * ShowMe; the pane adds no data of its own.
 *
 * Layout: a type-filter chip row (multi-select), a GRAPH / TABLE segmented
 * toggle, a selected-node side panel (details, source, as-of, and a button to
 * open the related function), and a footer with one status pill per source.
 *
 * Data honesty: a source that failed or returned nothing is named with its
 * reason; missing numbers render as an em dash, never zero. Supply-chain
 * edges and sector-map peers are flagged APPROXIMATE on every row.
 */
import { useCallback, useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { navigateToFunction } from "@/lib/palette-actions";
import {
  NetworkGraph,
  formatCompact,
  formatPct,
  useVizTheme,
  type NetworkEdge,
  type NetworkNode,
} from "@/viz";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

/* ── payload types (mirror backend/showme/engine/functions/equity/rmap.py) ── */

type NodeType =
  "company" | "holder" | "officer" | "peer" | "supplier" | "customer" | "event";

interface RMAPNode extends NetworkNode {
  type: NodeType;
  sublabel?: string;
}

interface RMAPEdge extends NetworkEdge {
  source: string;
  target: string;
  type: NodeType;
  label?: string;
  source_key?: string;
  provenance?: string;
  as_of?: string | null;
  approximate?: boolean;
  metrics?: Record<string, unknown>;
}

interface RMAPRow {
  rowKey?: string;
  type: NodeType;
  name: string;
  relation?: string;
  source?: string;
  as_of?: string | null;
  approximate?: boolean;
  metrics?: Record<string, unknown>;
}

interface RMAPSourceStatus {
  key: string;
  label: string;
  status: string;
  count: number;
  total?: number;
  as_of?: string | null;
  sources?: string[];
  reason?: string | null;
}

interface RMAPPayload {
  status?: string;
  reason?: string | null;
  center?: { id: string; label: string; type: string };
  nodes?: RMAPNode[];
  edges?: RMAPEdge[];
  rows?: RMAPRow[];
  source_status?: RMAPSourceStatus[];
  as_of?: string | null;
  methodology?: string;
}

/* ── relationship groups for the filter chips ───────────────────────── */

type GroupId = "holder" | "officer" | "peer" | "supply" | "event";

const GROUPS: readonly { id: GroupId; label: string; types: readonly NodeType[] }[] = [
  { id: "holder", label: "Holders", types: ["holder"] },
  { id: "officer", label: "Officers", types: ["officer"] },
  { id: "peer", label: "Peers", types: ["peer"] },
  { id: "supply", label: "Supply chain", types: ["supplier", "customer"] },
  { id: "event", label: "Filings", types: ["event"] },
];
const ALL_GROUP_IDS = GROUPS.map((g) => g.id);

const VIEW_OPTIONS = [
  { value: "graph", label: "GRAPH" },
  { value: "table", label: "TABLE" },
] as const;
const VIEW_IDS = ["graph", "table"] as const;
type ViewId = (typeof VIEW_IDS)[number];

/** Related function opened from the side panel, by relationship type. */
function relatedCode(type: NodeType, relation?: string): string | null {
  if (type === "holder") return "HDS";
  if (type === "officer") return relation === "CEO" ? "DES" : "FORM4";
  if (type === "peer") return "RV";
  if (type === "supplier" || type === "customer") return "SPLC";
  // CACT decodes 8-K item codes; a 10-K or 10-Q has no related function here.
  if (type === "event") return relation?.startsWith("8-K") ? "CACT" : null;
  return null;
}

function typeLabel(type: NodeType): string {
  if (type === "company") return "Subject";
  return (
    GROUPS.find((g) => (g.types as readonly string[]).includes(type))?.label.replace(
      /s$/,
      "",
    ) ?? type
  );
}

/* ── formatting: missing values render as an em dash, never zero ───── */

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function metricText(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (key === "shares") return formatCompact(asNumber(value));
  if (key === "pct_outstanding") return formatPct(asNumber(value), 2, false);
  if (key === "disclosed_pct") {
    const n = asNumber(value);
    return n === null ? "—" : `${n.toFixed(2)}%`;
  }
  if (key === "confidence") {
    const n = asNumber(value);
    return n === null ? "—" : n.toFixed(2);
  }
  return String(value);
}

const METRIC_LABELS: Record<string, string> = {
  shares: "Shares",
  pct_outstanding: "% outstanding",
  disclosed_pct: "Disclosed %",
  fiscal_year: "Fiscal year",
  confidence: "Confidence",
  holder_type: "Holder type",
  transaction_type: "Transaction",
  form: "Form",
  accession: "Accession",
};

function metricEntries(metrics: Record<string, unknown> | undefined): [string, string][] {
  if (!metrics) return [];
  return (
    Object.entries(METRIC_LABELS)
      // A key the backend sent with null is shown as an em dash, not dropped.
      .filter(([key]) => key in metrics && metrics[key] !== undefined)
      .map(([key]) => [METRIC_LABELS[key] ?? key, metricText(key, metrics[key])])
  );
}

/* ── pane ───────────────────────────────────────────────────────────── */

export function RMAPPane({ code, symbol }: FunctionPaneProps) {
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY", "ETF"]);
  const [view, setView] = usePersistentOption<ViewId>(
    "showme.rmap.view",
    VIEW_IDS,
    "graph",
  );
  const [enabledGroups, setEnabledGroups] = useState<Set<GroupId>>(
    () => new Set(ALL_GROUP_IDS),
  );
  // The selection is tagged with the symbol it was made for, so switching
  // tickers never shows a stale node without any effect-driven reset.
  const [selection, setSelection] = useState<{ symbol: string; id: string } | null>(null);
  const theme = useVizTheme();

  const { state, data, error, refetch } = useFunction<RMAPPayload>({
    code,
    symbol: effectiveSymbol,
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const status = payload?.status ?? "—";
  const nodes = useMemo<RMAPNode[]>(() => payload?.nodes ?? [], [payload]);
  const edges = useMemo<RMAPEdge[]>(() => payload?.edges ?? [], [payload]);
  const rows = useMemo<RMAPRow[]>(() => payload?.rows ?? [], [payload]);
  const sourceStatus = useMemo<RMAPSourceStatus[]>(
    () => payload?.source_status ?? [],
    [payload],
  );
  const centerId = payload?.center?.id ?? `company:${effectiveSymbol.toUpperCase()}`;

  const visibleTypes = useMemo(() => {
    const out = new Set<NodeType>(["company"]);
    for (const g of GROUPS) {
      if (enabledGroups.has(g.id)) g.types.forEach((t) => out.add(t));
    }
    return out;
  }, [enabledGroups]);

  const graphNodes = useMemo(
    () => nodes.filter((n) => visibleTypes.has(n.type)),
    [nodes, visibleTypes],
  );
  const graphNodeIds = useMemo(() => new Set(graphNodes.map((n) => n.id)), [graphNodes]);
  const graphEdges = useMemo(
    () => edges.filter((e) => visibleTypes.has(e.type) && graphNodeIds.has(e.source)),
    [edges, visibleTypes, graphNodeIds],
  );
  // Each backend row gets its position as a key: two holders can share a name and type.
  const tableRows = useMemo(
    () =>
      rows
        .map((r, i) => ({ ...r, rowKey: String(i) }))
        .filter((r) => visibleTypes.has(r.type)),
    [rows, visibleTypes],
  );

  const typeColors = useMemo<Record<string, string>>(() => {
    const pick = (i: number): string =>
      theme.series[i % theme.series.length] ?? theme.accent;
    /* well-separated hues per type (blue / teal / magenta / green / violet /
       orange); the centre company keeps the theme accent */
    return {
      company: theme.accent,
      holder: pick(0),
      officer: pick(2),
      peer: pick(3),
      supplier: pick(4),
      customer: pick(6),
      event: pick(1),
    };
  }, [theme]);

  const selectedId =
    selection && selection.symbol === effectiveSymbol ? selection.id : null;
  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedId) ?? null,
    [nodes, selectedId],
  );
  const selectedEdges = useMemo(
    () => (selectedNode ? edges.filter((e) => e.source === selectedNode.id) : []),
    [edges, selectedNode],
  );

  const toggleGroup = useCallback((id: GroupId) => {
    setEnabledGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const approximateVisible = useMemo(
    () => edges.some((e) => e.approximate && visibleTypes.has(e.type)),
    [edges, visibleTypes],
  );

  const COLS: DataGridColumn<RMAPRow>[] = useMemo(
    () => [
      {
        key: "type",
        header: "Type",
        width: 110,
        render: (r) => (
          <Pill tone="muted" variant="soft" withDot={false}>
            {typeLabel(r.type)}
          </Pill>
        ),
      },
      { key: "name", header: "Name", width: 260, render: (r) => <span>{r.name}</span> },
      {
        key: "relation",
        header: "Relation",
        width: 150,
        render: (r) => <span>{r.relation ?? "—"}</span>,
      },
      {
        key: "as_of",
        header: "As of",
        width: 120,
        render: (r) => <span className="u-text-mute">{r.as_of ?? "—"}</span>,
      },
      {
        key: "source",
        header: "Source",
        width: 230,
        render: (r) => <span className="u-text-mute">{r.source ?? "—"}</span>,
      },
      {
        key: "approximate",
        header: "Basis",
        width: 110,
        render: (r) =>
          r.approximate ? (
            <Pill tone="warn" variant="soft" withDot={false}>
              APPROXIMATE
            </Pill>
          ) : (
            <span className="u-text-mute">Direct source row</span>
          ),
      },
    ],
    [],
  );

  const onGraphSelect = useCallback(
    (id: string) => setSelection({ symbol: effectiveSymbol, id }),
    [effectiveSymbol],
  );

  const onRowSelect = useCallback(
    (row: RMAPRow) => {
      const node = nodes.find((n) => n.type === row.type && n.label === row.name);
      if (node) setSelection({ symbol: effectiveSymbol, id: node.id });
    },
    [nodes, effectiveSymbol],
  );

  const missing = sourceStatus.filter((s) => s.status !== "ok");

  const body = !effectiveSymbol ? (
    <Empty title="Pick a symbol" body="RMAP needs an equity or ETF ticker." icon="⌖" />
  ) : state === "loading" || state === "idle" ? (
    <div className="u-grid-gap-8">
      <Skeleton height={320} />
      <Skeleton height={20} width="60%" />
    </div>
  ) : state === "error" ? (
    <Empty
      title="Function error"
      body={error?.message ?? "—"}
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : status === "not_applicable" ? (
    <Empty
      title="Not applicable"
      body={payload?.reason ?? "RMAP covers equities and ETFs."}
      icon="∅"
    />
  ) : status === "provider_unavailable" ? (
    <Empty
      title="Relationship sources unavailable"
      body={
        <div>
          <div>
            {payload?.reason ?? "No relationship source returned data for this symbol."}
          </div>
          <ul className="u-text-mute" style={listStyle}>
            {missing.map((s) => (
              <li key={s.key}>
                {s.label}: {s.reason ?? s.status}
              </li>
            ))}
          </ul>
        </div>
      }
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : nodes.length <= 1 ? (
    <Empty
      title="No relationships returned"
      body={
        payload?.reason ??
        `No holder, officer, peer, supply-chain or filing rows were returned for ${effectiveSymbol}.`
      }
      icon="∅"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : (
    <div className="u-grid-gap-14">
      <div role="group" aria-label="Relationship types" style={chipRowStyle}>
        {GROUPS.map((g) => {
          const on = enabledGroups.has(g.id);
          const count = nodes.filter((n) =>
            (g.types as readonly string[]).includes(n.type),
          ).length;
          return (
            <button
              key={g.id}
              type="button"
              aria-pressed={on}
              onClick={() => toggleGroup(g.id)}
              style={on ? chipOnStyle : chipOffStyle}
            >
              {g.label} <span style={chipCountStyle}>{count}</span>
            </button>
          );
        })}
        <span className="u-text-mute" style={approxNoteStyle}>
          {approximateVisible
            ? "Supply-chain edges and sector-map peers are approximate."
            : "No edge shown here is approximate."}
        </span>
      </div>

      <div style={mainStyle}>
        <div style={viewStyle}>
          {view === "graph" ? (
            <NetworkGraph
              nodes={graphNodes}
              edges={graphEdges}
              typeColors={typeColors}
              centerId={centerId}
              onSelect={onGraphSelect}
              height={440}
              source={
                sourceStatus
                  .filter((s) => s.status === "ok")
                  .map((s) => s.label)
                  .join(" · ") || null
              }
              asOf={payload?.as_of ?? null}
              exportName={`rmap-${effectiveSymbol.toLowerCase()}`}
              emptyText="No nodes match the selected relationship types."
              testId="rmap-graph"
            />
          ) : (
            <DataGrid
              columns={COLS}
              rows={tableRows}
              rowKey={(r) => r.rowKey ?? `${r.type}:${r.name}`}
              onRowClick={onRowSelect}
              density="compact"
              ariaLabel="Relationship rows"
              empty={
                <span className="u-text-mute">
                  No rows match the selected relationship types.
                </span>
              }
            />
          )}
        </div>

        <aside aria-label="Selected relationship" style={sideStyle}>
          {selectedNode ? (
            <NodeDetail
              node={selectedNode}
              edges={selectedEdges}
              subject={effectiveSymbol}
              onOpen={(code2, sym) => navigateToFunction(code2, sym)}
            />
          ) : (
            <div className="u-text-mute" style={sideEmptyStyle}>
              Select a node or row to see its source, as-of date and related function.
            </div>
          )}
        </aside>
      </div>

      <div role="group" aria-label="Sources" style={statusRowStyle}>
        {sourceStatus.map((s) => (
          <span key={s.key} style={statusItemStyle} title={s.reason ?? undefined}>
            <Pill
              tone={s.status === "ok" ? "accent" : s.status === "empty" ? "muted" : "warn"}
              variant="soft"
              withDot={false}
            >
              {s.status === "ok"
                ? `${s.label} · ${s.count}`
                : `${s.label} · ${s.status.replace("_", " ")}`}
            </Pill>
          </span>
        ))}
        {missing.length > 0 ? (
          <ul className="u-text-mute" style={sourceReasonStyle}>
            {missing.map((s) => (
              <li key={s.key}>
                {s.label}: {s.reason ?? s.status.replace("_", " ")}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Relationship Map — ${effectiveSymbol || ""}`}
          subtitle={`${effectiveSymbol || "—"} · ${Math.max(0, nodes.length - 1)} counterparties · ${edges.length} edges`}
          trailing={
            <FunctionControlGroup>
              <SegmentedControl
                label="VIEW"
                value={view}
                options={VIEW_OPTIONS}
                onChange={setView}
                title="Graph or table view"
              />
              <LoadStatePill state={state} status={status} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "—"} />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection label="as of" value={payload?.as_of ?? "—"} />
          <StatusDivider />
          <StatusSection label="rows" value={`${tableRows.length}/${rows.length}`} />
        </PaneFooter>
      </Pane>
    </div>
  );
}

function NodeDetail({
  node,
  edges,
  subject,
  onOpen,
}: {
  node: RMAPNode;
  edges: RMAPEdge[];
  subject: string;
  onOpen: (code: string, symbol: string) => void;
}) {
  const isSubject = node.type === "company";
  const edge = edges[0];
  const related = isSubject ? null : relatedCode(node.type, edge?.label);
  const target = node.type === "peer" ? node.label : subject;
  return (
    <div style={detailStyle}>
      <div style={detailHeadStyle}>
        <Pill
          tone={node.type === "company" ? "accent" : "muted"}
          variant="soft"
          withDot={false}
        >
          {typeLabel(node.type)}
        </Pill>
        {edge?.approximate ? (
          <Pill tone="warn" variant="soft" withDot={false}>
            APPROXIMATE
          </Pill>
        ) : null}
      </div>
      <div style={detailNameStyle}>{node.label}</div>
      {node.sublabel ? <div className="u-text-mute">{node.sublabel}</div> : null}

      {edges.map((e, i) => (
        <dl key={`${e.source}-${i}`} style={dlStyle}>
          <dt>Source</dt>
          <dd>{e.provenance ?? "—"}</dd>
          <dt>As of</dt>
          <dd>{e.as_of ?? "—"}</dd>
          {metricEntries(e.metrics).map(([k, v]) => (
            <div key={k} style={dlRowStyle}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ))}

      {!isSubject && edges.length === 0 ? (
        <div className="u-text-mute">No edge recorded for this node.</div>
      ) : null}

      {related ? (
        <button type="button" className="btn" onClick={() => onOpen(related, target)}>
          Open {related}
          {node.type === "peer" ? ` for ${node.label}` : ""}
        </button>
      ) : null}
    </div>
  );
}

/* ── styles (theme tokens only) ─────────────────────────────────────── */

const chipRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
};

const chipBase: CSSProperties = {
  padding: "4px 10px",
  borderRadius: "var(--radius-sm)",
  fontSize: "var(--font-size-xs)",
  cursor: "pointer",
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--border-subtle)",
};

const chipOnStyle: CSSProperties = {
  ...chipBase,
  background: "var(--accent-soft)",
  color: "var(--text-primary)",
  borderColor: "var(--accent)",
};

const chipOffStyle: CSSProperties = {
  ...chipBase,
  background: "var(--surface-1)",
  color: "var(--text-mute)",
};

const chipCountStyle: CSSProperties = {
  fontVariantNumeric: "tabular-nums",
  marginLeft: 4,
};

const approxNoteStyle: CSSProperties = {
  fontSize: "var(--font-size-xs)",
  marginLeft: "auto",
};

const mainStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) 280px",
  gap: 12,
  alignItems: "start",
};

const viewStyle: CSSProperties = { minWidth: 0 };

const sideStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  padding: 12,
  minHeight: 200,
  background: "var(--surface-1)",
};

const sideEmptyStyle: CSSProperties = { fontSize: "var(--font-size-xs)", lineHeight: 1.5 };

const detailStyle: CSSProperties = { display: "grid", gap: 8 };

const detailHeadStyle: CSSProperties = { display: "flex", gap: 6, flexWrap: "wrap" };

const detailNameStyle: CSSProperties = {
  color: "var(--text-display)",
  fontSize: "var(--font-size-md)",
  fontWeight: 600,
  wordBreak: "break-word",
};

const dlStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "auto 1fr",
  gap: "4px 12px",
  margin: 0,
  fontSize: "var(--font-size-xs)",
  fontVariantNumeric: "tabular-nums",
};

const dlRowStyle: CSSProperties = { display: "contents" };

const listStyle: CSSProperties = {
  margin: "6px 0 0",
  paddingLeft: 18,
  fontSize: "var(--font-size-xs)",
};

const statusRowStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 6 };

const statusItemStyle: CSSProperties = { display: "inline-flex" };

const sourceReasonStyle: CSSProperties = {
  flexBasis: "100%",
  margin: "2px 0 0",
  paddingLeft: 18,
  fontSize: "var(--font-size-xs)",
};
