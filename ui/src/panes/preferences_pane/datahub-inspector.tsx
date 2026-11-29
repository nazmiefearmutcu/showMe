/**
 * Data-hub inspector: a developer table of the client-side quote topics.
 *
 * Each row is one shared quote subscription (`quote:<SYMBOL>`) from the
 * multiplexer registry (lib/datahub-inspector.ts). Columns: subscribers,
 * publishes, last publish, last transport refresh, errors with the last error
 * and its age, and a derived state (push, in-flight, error, idle).
 *
 * It re-reads the registry once a second while Preferences is visible. That
 * timer only re-reads local state; it never fetches or subscribes. Sorting is
 * numeric (null sorts last) and the filter is a substring over the topic name.
 */
import { useEffect, useState, type CSSProperties } from "react";
import { Pill } from "@/design-system";
import { usePaneIsVisible } from "@/lib/pane-visibility";
import {
  filterTopicRows,
  snapshotDataHub,
  sortTopicRows,
  type InspectorState,
  type TopicRow,
  type TopicSortKey,
} from "@/lib/datahub-inspector";
import { formatTickAge } from "@/lib/tape-health";

const TICK_MS = 1_000;

const STATE_LABEL: Record<InspectorState, string> = {
  push: "PUSH",
  "in-flight": "IN-FLIGHT",
  error: "ERROR",
  idle: "IDLE",
};

const STATE_TONE: Record<InspectorState, "positive" | "warn" | "negative" | "muted"> = {
  push: "positive",
  "in-flight": "warn",
  error: "negative",
  idle: "muted",
};

const COLUMNS: { key: string; label: string; numeric?: boolean; sortable: boolean }[] = [
  { key: "topic", label: "Topic", sortable: false },
  { key: "subscribers", label: "Subs", numeric: true, sortable: true },
  { key: "publishes", label: "Publishes", numeric: true, sortable: true },
  { key: "lastPublishAt", label: "Last publish", numeric: true, sortable: true },
  { key: "lastRefreshAt", label: "Last refresh", numeric: true, sortable: true },
  { key: "errors", label: "Errors", numeric: true, sortable: true },
  { key: "state", label: "State", sortable: false },
];

const numCell: CSSProperties = { textAlign: "right", fontVariantNumeric: "tabular-nums" };

function ageText(at: number | null, nowMs: number): string {
  if (at === null) return "never";
  return `${formatTickAge(Math.max(0, nowMs - at))} ago`;
}

function utcClock(at: number): string {
  return new Date(at).toISOString().slice(11, 19);
}

export function DataHubInspector() {
  const visible = usePaneIsVisible();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: TopicSortKey; dir: "asc" | "desc" }>({
    key: "publishes",
    dir: "desc",
  });

  useEffect(() => {
    if (!visible) return undefined;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => window.clearInterval(id);
  }, [visible]);

  const all = snapshotDataHub();
  const rows = sortTopicRows(filterTopicRows(all, query), sort.key, sort.dir);
  const live = all.filter((r) => r.subscribers > 0).length;

  const onSort = (key: TopicSortKey) => {
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "desc" ? "asc" : "desc" }
        : { key, dir: "desc" },
    );
  };

  return (
    <section aria-label="Data-hub inspector" className="datahub-inspector">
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

      {all.length === 0 ? (
        <p className="u-text-mute u-text-12">
          No quote topics yet. A topic appears once a pane subscribes to a symbol.
        </p>
      ) : rows.length === 0 ? (
        <p className="u-text-mute u-text-12">No topic matches this filter.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table
            className="u-text-12"
            style={{ width: "100%", borderCollapse: "collapse" }}
          >
            <caption className="u-text-mute" style={{ textAlign: "left" }}>
              Client quote topics, sorted by{" "}
              {COLUMNS.find((c) => c.key === sort.key)?.label ?? sort.key} (
              {sort.dir === "desc" ? "high first" : "low first"})
            </caption>
            <thead>
              <tr>
                {COLUMNS.map((c) => {
                  const active = c.sortable && sort.key === c.key;
                  return (
                    <th
                      key={c.key}
                      scope="col"
                      style={c.numeric ? numCell : { textAlign: "left" }}
                      aria-sort={
                        active
                          ? sort.dir === "asc"
                            ? "ascending"
                            : "descending"
                          : undefined
                      }
                    >
                      {c.sortable ? (
                        <button
                          type="button"
                          className="u-text-12"
                          onClick={() => onSort(c.key as TopicSortKey)}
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
              {rows.map((r: TopicRow) => (
                <tr key={r.topic} style={{ borderTop: "1px solid var(--border-subtle)" }}>
                  <td className="u-mono">{r.topic}</td>
                  <td style={numCell}>{r.subscribers}</td>
                  <td style={numCell}>{r.publishes}</td>
                  <td style={numCell}>{ageText(r.lastPublishAt, nowMs)}</td>
                  <td style={numCell}>{ageText(r.lastRefreshAt, nowMs)}</td>
                  <td style={numCell}>
                    {r.errors}
                    {r.lastError ? (
                      <div
                        className="u-text-mute"
                        title={r.lastError.message}
                        style={{ textAlign: "right" }}
                      >
                        {r.lastError.message.slice(0, 80)} ·{" "}
                        {ageText(r.lastError.at, nowMs)}
                      </div>
                    ) : null}
                  </td>
                  <td>
                    <Pill tone={STATE_TONE[r.state]}>{STATE_LABEL[r.state]}</Pill>
                    {r.transport ? (
                      <span className="u-text-mute"> {r.transport}</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="u-text-mute u-text-12">
        Source: client quote multiplexer in this session. Counters restart with the app.
        {all.length > 0 ? ` As of ${utcClock(nowMs)} UTC.` : ""}
      </p>
    </section>
  );
}
