/**
 * Surface inspector drawer (surface-data-inspector): one panel shared by every surface
 * pane. Tabs: Summary (caller-supplied facts), Raw JSON (the exact payload, with copy and
 * download), Chart source (the finite cells the chart draws) and Log (each provider fetch
 * with its timing and the error that made a fallback necessary). A gap is never a row.
 */
import { useState, type CSSProperties, type ReactNode } from "react";
import { Tabs } from "@/design-system";
import { downloadText, rawJson } from "@/functions/surf-catalogue";
import type { SurfaceData } from "@/viz";

/** The grid a chart draws: labelled axes and z values (null is a gap). */
export interface InspectorGrid {
  x_labels: string[];
  y_labels: string[];
  z: (number | null)[][];
}

/** Adapter for panes that hold viz-kit SurfaceData instead of a backend grid. */
export function inspectorGridFromSurfaceData(
  data: SurfaceData | null | undefined,
): InspectorGrid | null {
  if (!data) return null;
  return {
    x_labels: data.xTickLabels ?? data.x.map((v) => String(v)),
    y_labels: data.yTickLabels ?? data.y.map((v) => String(v)),
    z: data.z,
  };
}

export interface SurfaceFetchLogRow {
  source?: string | null;
  target?: string | null;
  ok?: boolean;
  rows?: number | null;
  ms?: number | null;
  error?: string | null;
}

export interface SurfaceInspectorLineage {
  sources?: string[];
  source_label?: string;
  as_of?: string | null;
  fetch_log?: SurfaceFetchLogRow[];
}

export interface SurfaceInspectorSummaryRow {
  label: string;
  value: ReactNode;
}

export interface SurfaceInspectorProps {
  /** The exact payload the pane received; the Raw JSON tab shows it unchanged. */
  payload: unknown;
  /** The grid the chart draws; the Chart source tab lists its finite cells. */
  grid: InspectorGrid | null | undefined;
  lineage?: SurfaceInspectorLineage | null;
  /** File stem for the JSON download. */
  exportName: string;
  /** Summary facts. Defaults to the lineage source and as-of. */
  summary?: SurfaceInspectorSummaryRow[];
  /** Prefix for data-testid hooks (`<prefix>-raw`, `<prefix>-log`). */
  testId?: string;
}

/** Inputs a pane holds from its envelope; `lineageFromEnvelope` turns them into the lineage block. */
export interface EnvelopeLineageInput {
  /** The provider chain the backend reports (the envelope's sources, in order). */
  sources?: readonly string[] | null;
  /** The source line the pane shows in its footer. */
  sourceLabel: string;
  asOf?: string | null;
  /** True when the envelope status is ok. */
  ok: boolean;
  /** The provider reason: why a fallback was taken or why the request failed. */
  reason?: string | null;
  elapsedMs?: number | null;
  grid?: InspectorGrid | null;
}

/**
 * Lineage for a surface pane. One log row describes the request: the provider chain joined in
 * order, the result, the finite cells the chart drew and the elapsed time. A fallback reason
 * the envelope carries becomes its own row, so the reason for a fallback is never dropped. A
 * missing number stays null (an em dash), never zero.
 */
export function lineageFromEnvelope(input: EnvelopeLineageInput): SurfaceInspectorLineage {
  const chain = (input.sources ?? []).filter((s) => typeof s === "string" && s.trim() !== "");
  const cells = input.grid
    ? input.grid.z.reduce(
        (n, row) => n + row.filter((v) => typeof v === "number" && Number.isFinite(v)).length,
        0,
      )
    : null;
  const target = input.grid
    ? `${input.grid.x_labels.length} x ${input.grid.y_labels.length} grid`
    : "surface";
  const log: SurfaceFetchLogRow[] = [
    {
      source: chain.length ? chain.join(" -> ") : input.sourceLabel,
      target,
      ok: input.ok,
      rows: input.ok ? cells : null,
      ms: input.elapsedMs ?? null,
      error: input.ok ? null : (input.reason ?? "no reason reported"),
    },
  ];
  if (input.ok && input.reason) {
    log.push({ source: "fallback", target, ok: false, rows: null, ms: null, error: input.reason });
  }
  return { sources: [...chain], source_label: input.sourceLabel, as_of: input.asOf ?? null, fetch_log: log };
}

const MAX_SOURCE_ROWS = 500;

export function SurfaceInspector({
  payload,
  grid,
  lineage,
  exportName,
  summary,
  testId = "surface",
}: SurfaceInspectorProps) {
  const [tab, setTab] = useState<"summary" | "raw" | "rows" | "log">("summary");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const rawText = payload ? rawJson(payload) : "";

  const summaryRows: SurfaceInspectorSummaryRow[] = summary ?? [
    {
      label: "Source",
      value: lineage?.source_label ?? lineage?.sources?.join(", ") ?? "—",
    },
    { label: "As of", value: lineage?.as_of ?? "—" },
  ];

  const copyRaw = async () => {
    try {
      await navigator.clipboard.writeText(rawText);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  const logRows = lineage?.fetch_log ?? [];
  const finiteCells = grid
    ? grid.z.flatMap((row, iy) =>
        row.flatMap((v, ix) =>
          typeof v === "number" && Number.isFinite(v)
            ? [
                {
                  y: grid.y_labels[iy] ?? String(iy),
                  x: grid.x_labels[ix] ?? String(ix),
                  z: v,
                },
              ]
            : [],
        ),
      )
    : [];

  return (
    <section aria-label="Inspector" style={drawerStyle} data-testid={`${testId}-inspector`}>
      <Tabs
        variant="segmented"
        ariaLabel="Inspector tabs"
        active={tab}
        onChange={(id) => setTab(id as typeof tab)}
        items={[
          { id: "summary", label: "Summary" },
          { id: "raw", label: "Raw JSON" },
          { id: "rows", label: "Chart source" },
          { id: "log", label: "Log" },
        ]}
      />

      {tab === "summary" ? (
        <dl style={dlStyle}>
          {summaryRows.map((row) => (
            <div key={row.label} style={dlRowStyle}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {tab === "raw" ? (
        <div style={stackStyle}>
          <div style={buttonRowStyle}>
            <button
              type="button"
              className="btn"
              onClick={() => downloadText(`${exportName}.json`, rawText)}
              disabled={!payload}
            >
              Download JSON
            </button>
            <button type="button" className="btn" onClick={copyRaw} disabled={!payload}>
              Copy JSON
            </button>
            <span role="status" style={mutedStyle}>
              {copyState === "copied"
                ? "Copied."
                : copyState === "failed"
                  ? "Clipboard is not available here."
                  : ""}
            </span>
          </div>
          <pre style={preStyle} data-testid={`${testId}-raw`}>
            {payload ? rawText : "No payload yet."}
          </pre>
        </div>
      ) : null}

      {tab === "rows" ? (
        <div style={stackStyle}>
          <span style={mutedStyle}>
            {finiteCells.length
              ? `${finiteCells.length} finite cell(s)${
                  finiteCells.length > MAX_SOURCE_ROWS
                    ? `; first ${MAX_SOURCE_ROWS} shown`
                    : ""
                }. Gaps are not listed.`
              : "No finite cells in the chart grid."}
          </span>
          <div style={scrollStyle}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th scope="col">y</th>
                  <th scope="col">x</th>
                  <th scope="col" style={numStyle}>
                    z
                  </th>
                </tr>
              </thead>
              <tbody>
                {finiteCells.slice(0, MAX_SOURCE_ROWS).map((cell, i) => (
                  <tr key={`${i}-${cell.y}-${cell.x}`}>
                    <td>{cell.y}</td>
                    <td>{cell.x}</td>
                    <td style={numStyle}>{cell.z.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {tab === "log" ? (
        <div style={scrollStyle}>
          <table style={tableStyle} data-testid={`${testId}-log`}>
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Target</th>
                <th scope="col">Result</th>
                <th scope="col" style={numStyle}>
                  Rows
                </th>
                <th scope="col" style={numStyle}>
                  ms
                </th>
              </tr>
            </thead>
            <tbody>
              {logRows.length === 0 ? (
                <tr>
                  <td colSpan={5} style={mutedStyle}>
                    No provider fetches were logged for this view.
                  </td>
                </tr>
              ) : (
                logRows.map((row, i) => (
                  <tr key={`${row.source}-${row.target}-${i}`}>
                    <td>{row.source ?? "—"}</td>
                    <td>{row.target ?? "—"}</td>
                    <td>{row.ok ? "ok" : (row.error ?? "no data")}</td>
                    <td style={numStyle}>{row.rows ?? "—"}</td>
                    <td style={numStyle}>{row.ms ?? "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

const drawerStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 8,
  padding: 12,
  display: "grid",
  gap: 10,
  background: "var(--surface-2)",
  minWidth: 0,
};

const dlStyle: CSSProperties = {
  display: "grid",
  gap: 4,
  margin: 0,
  fontSize: 12,
};

const dlRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "max-content 1fr",
  gap: 12,
};

const stackStyle: CSSProperties = { display: "grid", gap: 8, minWidth: 0 };

const buttonRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 8,
};

const preStyle: CSSProperties = {
  maxHeight: 320,
  overflow: "auto",
  margin: 0,
  fontSize: 11,
  background: "var(--bg)",
  color: "var(--text-primary)",
  padding: 10,
  borderRadius: 6,
};

const scrollStyle: CSSProperties = { overflowX: "auto", minWidth: 0 };

const tableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 12,
};

const numStyle: CSSProperties = {
  textAlign: "right",
  fontVariantNumeric: "tabular-nums",
};

const mutedStyle: CSSProperties = { color: "var(--text-mute)", fontSize: 12 };
