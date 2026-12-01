/**
 * Data-hub inspector: the developer table of every data topic the app runs.
 *
 * Rows come from three sources (see datahub-topics.ts): client quote topics read
 * from the multiplexer registry, backend stream channels and backend websocket
 * endpoints from GET /api/stream/stats (passed in by the Streams pane). Columns:
 * origin, subscribers, publishes, last publish, last refresh, errors with the last
 * error and its age, and the state in the source's own vocabulary.
 *
 * It re-reads the client registry once a second while Preferences is visible. That
 * timer only re-reads local state; it never fetches or subscribes. Backend numbers
 * are whatever the Streams pane last fetched. Sorting is numeric (null sorts last),
 * the filter is a substring over the topic name, and a missing value is a gap ("—").
 */
import { useEffect, useState, type CSSProperties } from "react";
import { Pill } from "@/design-system";
import { usePaneIsVisible } from "@/lib/pane-visibility";
import { snapshotDataHub } from "@/lib/datahub-inspector";
import {
  buildDataHubRows,
  filterDataHubRows,
  ORIGIN_LABEL,
  sortDataHubRows,
  type BackendTopicInput,
  type DataHubTopicRow,
  type TopicNumericKey,
} from "./datahub-topics";
import { streamAgeText } from "./stream-health";

const TICK_MS = 1_000;

export interface DataHubInspectorProps {
  /** Backend stream state from the Streams pane. Omit for a client-only table. */
  backend?: BackendTopicInput | null;
}

const COLUMNS: { key: string; label: string; numeric?: boolean; sortKey?: TopicNumericKey }[] = [
  { key: "topic", label: "Topic" },
  { key: "origin", label: "Origin" },
  { key: "subscribers", label: "Subs", numeric: true, sortKey: "subscribers" },
  { key: "publishes", label: "Publishes", numeric: true, sortKey: "publishes" },
  { key: "lastPublish", label: "Last publish", numeric: true, sortKey: "lastPublishAgeMs" },
  { key: "lastRefresh", label: "Last refresh", numeric: true, sortKey: "lastRefreshAgeMs" },
  { key: "errors", label: "Errors", numeric: true, sortKey: "errors" },
  { key: "state", label: "State" },
];

const numCell: CSSProperties = { textAlign: "right", fontVariantNumeric: "tabular-nums" };

function count(value: number | null): string {
  return value == null ? "—" : value.toLocaleString("en-US");
}

function ageCell(ms: number | null, nullText: string): string {
  return ms == null ? nullText : streamAgeText(ms);
}

function utcClock(at: number): string {
  return new Date(at).toISOString().slice(11, 19);
}

/** Test ids used by the Streams tests: stream- for channels, ws- for websocket endpoints. */
function testPrefix(row: DataHubTopicRow): string | null {
  if (row.origin === "stream") return "stream";
  if (row.origin === "websocket") return "ws";
  return null;
}

export function DataHubInspector({ backend = null }: DataHubInspectorProps) {
  const visible = usePaneIsVisible();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: TopicNumericKey; dir: "asc" | "desc" }>({
    key: "publishes",
    dir: "desc",
  });

  useEffect(() => {
    if (!visible) return undefined;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => window.clearInterval(id);
  }, [visible]);

  const all = buildDataHubRows(snapshotDataHub(), backend, nowMs);
  const rows = sortDataHubRows(filterDataHubRows(all, query), sort.key, sort.dir);
  const live = all.filter((r) => r.subscribers !== null && r.subscribers > 0).length;
  const channelsReported = backend !== null && backend.channels.length === 0;
  const websocketMissing = backend !== null && backend.websocket === undefined;
  const sortLabel = COLUMNS.find((c) => c.sortKey === sort.key)?.label ?? sort.key;

  const onSort = (key: TopicNumericKey) => {
    setSort((s) =>
      s.key === key ? { key, dir: s.dir === "desc" ? "asc" : "desc" } : { key, dir: "desc" },
    );
  };

  const sources = ["client quote multiplexer (this session)"];
  if (backend) sources.push("stream hub and websocket registry (GET /api/stream/stats)");

  return (
    <section aria-label="Data-hub topics" className="datahub-inspector">
      <div className="u-flex u-gap-6 u-items-center" style={{ flexWrap: "wrap" }}>
        <input
          type="search"
          aria-label="Filter topics"
          placeholder="Filter topics"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          style={{ minWidth: 180 }}
        />
        <Pill tone={live > 0 ? "positive" : "muted"} withDot={live > 0}>
          {live} of {all.length} topics subscribed
        </Pill>
      </div>

      {channelsReported ? (
        <p className="u-text-mute u-text-12">no active stream channels</p>
      ) : null}
      {websocketMissing ? (
        <p className="u-text-mute u-text-12" data-testid="ws-topics-unavailable">
          this backend build does not report websocket endpoints
        </p>
      ) : null}

      {all.length === 0 ? (
        <p className="u-text-mute u-text-12">
          No quote topics yet. A topic appears once a pane subscribes to a symbol.
        </p>
      ) : rows.length === 0 ? (
        <p className="u-text-mute u-text-12">No topic matches this filter.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="u-text-12" style={{ width: "100%", borderCollapse: "collapse" }}>
            <caption className="u-text-mute" style={{ textAlign: "left" }}>
              Data-hub topics, sorted by {sortLabel} ({sort.dir === "desc" ? "high first" : "low first"})
            </caption>
            <thead>
              <tr>
                {COLUMNS.map((c) => {
                  const active = c.sortKey !== undefined && sort.key === c.sortKey;
                  return (
                    <th
                      key={c.key}
                      scope="col"
                      style={c.numeric ? numCell : { textAlign: "left" }}
                      aria-sort={
                        active ? (sort.dir === "asc" ? "ascending" : "descending") : undefined
                      }
                    >
                      {c.sortKey !== undefined ? (
                        <button
                          type="button"
                          className="u-text-12"
                          onClick={() => onSort(c.sortKey as TopicNumericKey)}
                          aria-label={`Sort by ${c.label}`}
                          style={{
                            background: "none",
                            border: 0,
                            color: "inherit",
                            font: "inherit",
                            cursor: "pointer",
                          }}
                        >
                          {c.label}
                          {active ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}
                        </button>
                      ) : (
                        c.label
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const prefix = testPrefix(r);
                return (
                  <tr key={r.id} style={{ borderTop: "1px solid var(--border-subtle)" }}>
                    <td className="u-mono">
                      {r.topic}
                      {r.detail ? (
                        <div className="u-text-mute" style={{ fontFamily: "inherit" }}>
                          {r.detail}
                        </div>
                      ) : null}
                    </td>
                    <td className="u-text-mute">{ORIGIN_LABEL[r.origin]}</td>
                    <td style={numCell}>{count(r.subscribers)}</td>
                    <td style={numCell}>{count(r.publishes)}</td>
                    <td style={numCell}>
                      <span
                        className="u-text-secondary"
                        data-testid={prefix ? `${prefix}-last-publish-${r.topic}` : undefined}
                      >
                        {ageCell(r.lastPublishAgeMs, "never")}
                      </span>
                    </td>
                    <td style={numCell}>{ageCell(r.lastRefreshAgeMs, "—")}</td>
                    <td style={numCell}>
                      {count(r.errors)}
                      {r.lastError ? (
                        <div
                          className="u-text-negative"
                          title={r.lastError}
                          data-testid={prefix ? `${prefix}-last-error-${r.topic}` : undefined}
                          style={{ textAlign: "right" }}
                        >
                          {r.lastError.length > 80 ? `${r.lastError.slice(0, 80)}…` : r.lastError}
                          {r.lastErrorAgeMs != null ? ` · ${streamAgeText(r.lastErrorAgeMs)}` : ""}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <span data-testid={prefix ? `${prefix}-state-${r.topic}` : undefined}>
                        <Pill tone={r.stateTone} withDot={false}>
                          {r.stateLabel}
                        </Pill>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {backend?.error ? (
        <p role="alert" className="u-text-negative u-text-12" data-testid="backend-poll-error">
          Backend poll failed: {backend.error}. Backend rows are from the last good poll
          {backend.fetchedAtMs != null ? ` (${utcClock(backend.fetchedAtMs)} UTC)` : ""}.
        </p>
      ) : null}
      <p className="u-text-mute u-text-12">
        Source: {sources.join("; ")}. Counters restart with the app.
        {backend?.fetchedAtMs != null
          ? ` Backend ages are measured from its poll at ${utcClock(backend.fetchedAtMs)} UTC and advance with the clock.`
          : ""}
        {all.length > 0 ? ` As of ${utcClock(nowMs)} UTC.` : ""}
      </p>
    </section>
  );
}
