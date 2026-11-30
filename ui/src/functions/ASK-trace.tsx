/**
 * Per-call tool activity trace for one answer: function code, the params it ran
 * with, status, rows, elapsed time and the sources and as-of it reported.
 * Unknown values render as an em dash, never as zero.
 */
import { useEffect, useState, type CSSProperties } from "react";
import {
  SLOW_CALL_THRESHOLD_MS,
  backgroundCallRecords,
  isRunningCall,
  isSlowCompletedCall,
  runningElapsedMs,
  slowRunningCalls,
  type AskTraceCall,
} from "@/lib/ask-stream";

export interface ASKActivityTraceProps {
  calls: AskTraceCall[];
  /** Live mode (while an answer streams): running calls show a client-clock elapsed time that ticks. */
  live?: boolean;
  /** Fixed clock for tests; when omitted the live view reads the browser clock. */
  nowMs?: number;
  /**
   * Starts this question as a background task (Tasks tab) while the answer keeps
   * running in the foreground. Offered only for a slow call, and only when given.
   */
  onMoveToBackground?: () => void;
}

const PARAM_PREVIEW_CHARS = 80;
const LIVE_TICK_MS = 1000;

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

/** Elapsed time for a running call, shown while the answer is still in progress. */
export function liveElapsedLabel(ms: number | null): string {
  if (ms === null) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function ASKActivityTrace({ calls, live = false, nowMs, onMoveToBackground }: ASKActivityTraceProps) {
  const hasRunning = calls.some(isRunningCall);
  // One clock tick a second, and only while a call is running in live mode.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!live || !hasRunning || nowMs !== undefined) return undefined;
    const id = window.setInterval(() => setTick((t) => t + 1), LIVE_TICK_MS);
    return () => window.clearInterval(id);
  }, [live, hasRunning, nowMs]);

  if (calls.length === 0) {
    return <p style={note}>No function calls were recorded for this answer.</p>;
  }
  const now = nowMs ?? Date.now();
  const slow = slowRunningCalls(calls, now);
  const finishedSlow = backgroundCallRecords(calls, now).filter((r) => r.state === "completed");
  return (
    <div style={wrap} data-testid="ask-activity-trace">
      {finishedSlow.length > 0 ? (
        <p style={backgroundNote} data-testid="ask-background-records">
          {finishedSlow.length === 1 ? "1 call" : `${finishedSlow.length} calls`} took{" "}
          {SLOW_CALL_THRESHOLD_MS / 1000} s or more and are logged as slow calls (they ran in the foreground):{" "}
          {finishedSlow.map((r) => r.code ?? "call").join(", ")}.
        </p>
      ) : null}
      {slow.length > 0 ? (
        <div style={slowRow}>
          <p role="status" style={slowNote} data-testid="ask-slow-call">
            Still running after {SLOW_CALL_THRESHOLD_MS / 1000} s:{" "}
            {slow.map((c) => c.code ?? "call").join(", ")}.{" "}
            {onMoveToBackground
              ? "The call keeps running here. You can also run this question as a background task."
              : "The call keeps running in the foreground."}
          </p>
          {onMoveToBackground ? (
            <button type="button" style={slowButton} onClick={onMoveToBackground}>
              Run in background
            </button>
          ) : null}
        </div>
      ) : null}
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
          {calls.map((c, i) => {
            const running = isRunningCall(c);
            const liveMs = running ? runningElapsedMs(c, now) : null;
            return (
              <tr key={`${c.n ?? c.code ?? "none"}-${i}`} data-running={running ? "true" : undefined}>
                <td style={tdCode}>{c.code ?? "—"}</td>
                <td style={td} title={c.params ? JSON.stringify(c.params) : "default"}>
                  <code style={code}>{paramsPreview(c.params)}</code>
                </td>
                <td style={td}>
                  {running
                    ? liveMs !== null && liveMs >= SLOW_CALL_THRESHOLD_MS
                      ? "running · slow"
                      : "running"
                    : isSlowCompletedCall(c)
                      ? `${c.status ?? "—"} · slow`
                      : (c.status ?? "—")}
                </td>
                <td style={tdNum}>
                  {typeof c.rows === "number" ? c.rows.toLocaleString() : "—"}
                </td>
                <td style={tdNum}>
                  {running
                    ? liveElapsedLabel(liveMs)
                    : typeof c.elapsed_ms === "number"
                      ? `${Math.round(c.elapsed_ms)} ms`
                      : "—"}
                </td>
                <td style={td}>
                  {running
                    ? "waiting for result"
                    : [
                        dataModeLabel(c.data_mode),
                        Array.isArray(c.sources) && c.sources.length > 0
                          ? c.sources.join(", ")
                          : "source not reported",
                        c.as_of ?? "as-of not reported",
                      ].join(" · ")}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const wrap: CSSProperties = { overflowX: "auto", maxWidth: "100%" };

const note: CSSProperties = { margin: 0, color: "var(--text-mute)", fontSize: 12 };

const slowNote: CSSProperties = { margin: "0 0 6px", color: "var(--warn)", fontSize: 12 };

const backgroundNote: CSSProperties = { margin: "0 0 6px", color: "var(--text-mute)", fontSize: 12 };

const slowRow: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
  margin: "0 0 6px",
};

const slowButton: CSSProperties = {
  font: "inherit",
  fontSize: 12,
  padding: "2px 8px",
  borderRadius: 4,
  border: "1px solid var(--border-strong)",
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  cursor: "pointer",
};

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
