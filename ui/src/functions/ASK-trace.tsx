/**
 * Per-call tool activity trace for one answer: function code, the params it ran
 * with, status, rows, elapsed time and the sources and as-of it reported.
 * Unknown values render as an em dash, never as zero.
 */
import type { CSSProperties } from "react";
import type { AskTraceCall } from "@/lib/ask-stream";

export interface ASKActivityTraceProps {
  calls: AskTraceCall[];
}

const PARAM_PREVIEW_CHARS = 80;

const KNOWN_MODE_LABELS: Record<string, string> = {
  live: "live",
  cached: "cached",
  synthetic: "synthetic (not market data)",
  delayed: "delayed",
  stale: "stale",
  snapshot: "snapshot",
};

/** Data-mode label for one call. A call that reported no mode is named as such, never assumed live. */
export function dataModeLabel(mode: string | null | undefined): string {
  if (typeof mode !== "string") return "mode not reported";
  return KNOWN_MODE_LABELS[mode.trim().toLowerCase()] ?? "mode not reported";
}

export function paramsPreview(params: Record<string, unknown> | undefined): string {
  if (!params || Object.keys(params).length === 0) return "default";
  const text = JSON.stringify(params);
  return text.length > PARAM_PREVIEW_CHARS
    ? `${text.slice(0, PARAM_PREVIEW_CHARS - 1)}…`
    : text;
}

export function ASKActivityTrace({ calls }: ASKActivityTraceProps) {
  if (calls.length === 0) {
    return <p style={note}>No function calls were recorded for this answer.</p>;
  }
  return (
    <div style={wrap} data-testid="ask-activity-trace">
      <table style={table}>
        <caption style={caption}>Function calls behind this answer</caption>
        <thead>
          <tr>
            <th scope="col" style={th}>
              Function
            </th>
            <th scope="col" style={th}>
              Params
            </th>
            <th scope="col" style={th}>
              Status
            </th>
            <th scope="col" style={thNum}>
              Rows
            </th>
            <th scope="col" style={thNum}>
              Elapsed
            </th>
            <th scope="col" style={th}>
              Source · as of
            </th>
          </tr>
        </thead>
        <tbody>
          {calls.map((c, i) => (
            <tr key={`${c.code ?? "none"}-${i}`}>
              <td style={tdCode}>{c.code ?? "—"}</td>
              <td style={td} title={c.params ? JSON.stringify(c.params) : "default"}>
                <code style={code}>{paramsPreview(c.params)}</code>
              </td>
              <td style={td}>{c.status ?? "—"}</td>
              <td style={tdNum}>
                {typeof c.rows === "number" ? c.rows.toLocaleString() : "—"}
              </td>
              <td style={tdNum}>
                {typeof c.elapsed_ms === "number" ? `${Math.round(c.elapsed_ms)} ms` : "—"}
              </td>
              <td style={td}>
                {[
                  dataModeLabel(c.data_mode),
                  Array.isArray(c.sources) && c.sources.length > 0
                    ? c.sources.join(", ")
                    : "source not reported",
                  c.as_of ?? "as-of not reported",
                ].join(" · ")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const wrap: CSSProperties = { overflowX: "auto", maxWidth: "100%" };

const note: CSSProperties = { margin: 0, color: "var(--text-mute)", fontSize: 12 };

const table: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 12,
  color: "var(--text-primary)",
};

const caption: CSSProperties = {
  captionSide: "top",
  textAlign: "left",
  color: "var(--text-mute)",
  fontSize: 11,
  padding: "0 0 4px",
};

const th: CSSProperties = {
  textAlign: "left",
  fontWeight: 600,
  color: "var(--text-mute)",
  padding: "4px 8px 4px 0",
  borderBottom: "1px solid var(--border-subtle)",
};

const thNum: CSSProperties = { ...th, textAlign: "right" };

const td: CSSProperties = {
  padding: "4px 8px 4px 0",
  borderBottom: "1px solid var(--border-subtle)",
  verticalAlign: "top",
};

const tdCode: CSSProperties = { ...td, fontWeight: 600, whiteSpace: "nowrap" };

const tdNum: CSSProperties = {
  ...td,
  textAlign: "right",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
};

const code: CSSProperties = {
  fontFamily: "monospace",
  fontSize: 11,
  color: "var(--text-mute)",
};
