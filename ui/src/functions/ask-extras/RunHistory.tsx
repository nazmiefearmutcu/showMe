/**
 * Run history for ASK: saved conversations with a text filter, an
 * answered/unanswered filter, an expandable transcript, copy per message and a
 * Markdown export that keeps each answer's function trace.
 *
 * Source: the local conversation store (/api/ask/sessions). Nothing is sent
 * anywhere; the panel states that and shows when each conversation was last
 * updated.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { Pill } from "@/design-system";
import {
  getAskSession,
  listAskSessions,
  type AskSessionDetail,
  type AskSessionSummary,
  type AskStoredMessage,
} from "@/lib/ask";
import type { AskTraceCall } from "@/lib/ask-stream";
import {
  copyText,
  downloadText,
  exportFileName,
  messageMarkdown,
  sessionMarkdown,
} from "@/lib/ask-markdown";

export type HistoryFilter = "all" | "answered" | "unanswered";

export type RunStatus = "answered" | "failed" | "unanswered";

/**
 * How a saved run ended. A recorded outcome wins. Older conversations have none,
 * so they keep the original rule: at least one question and one answer (even count).
 */
export function runStatus(
  session: Pick<AskSessionSummary, "message_count" | "outcome">,
): RunStatus {
  if (session.outcome === "answered") return "answered";
  if (session.outcome === "failed") return "failed";
  return session.message_count >= 2 && session.message_count % 2 === 0 ? "answered" : "unanswered";
}

export function isAnswered(
  session: Pick<AskSessionSummary, "message_count" | "outcome">,
): boolean {
  return runStatus(session) === "answered";
}

const STATUS_LABEL: Record<RunStatus, string> = {
  answered: "Answered",
  failed: "Failed",
  unanswered: "Unanswered",
};

// Same tones as the bot manager's status pills, so a status reads the same across panes.
const STATUS_TONE: Record<RunStatus, "positive" | "negative" | "warn"> = {
  answered: "positive",
  failed: "negative",
  unanswered: "warn",
};

function StatusPill({ status }: { status: RunStatus }) {
  return (
    <span aria-label={`Status: ${STATUS_LABEL[status]}`}>
      <Pill tone={STATUS_TONE[status]} variant="soft" withDot={false}>
        {STATUS_LABEL[status]}
      </Pill>
    </span>
  );
}

export function filterSessions(
  sessions: readonly AskSessionSummary[],
  filter: HistoryFilter,
): AskSessionSummary[] {
  if (filter === "all") return [...sessions];
  return sessions.filter((s) => (filter === "answered" ? isAnswered(s) : !isAnswered(s)));
}

function formatWhen(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "—";
  return new Date(parsed).toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** The function calls recorded with one saved answer, in the order they ran. Never invents a call. */
export function callsOfMessage(message: Pick<AskStoredMessage, "trace">): AskTraceCall[] {
  const trace = message.trace;
  if (!trace || typeof trace !== "object") return [];
  const calls = (trace as { calls?: unknown }).calls;
  if (!Array.isArray(calls)) return [];
  return calls.filter(
    (c): c is AskTraceCall => typeof c === "object" && c !== null && "code" in c,
  );
}

/** Shows a missing value as a dash, never as zero. */
function gap(value: unknown): string {
  return value === null || value === undefined || value === "" ? "—" : String(value);
}

/**
 * Expandable event rows for one answer: one row per function call (code, status,
 * rows, elapsed). A row opens to its parameters, data mode, as-of, sources and
 * warnings, and can be copied as JSON.
 */
function CallEvents({ message }: { message: AskStoredMessage }) {
  const calls = callsOfMessage(message);
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const [copied, setCopied] = useState<string | null>(null);
  if (calls.length === 0) return null;
  const toggle = (index: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  return (
    <ol
      aria-label="Function calls"
      style={{ listStyle: "none", margin: "4px 0 0", padding: 0, display: "grid", gap: 4 }}
    >
      {calls.map((call, index) => {
        const isOpen = open.has(index);
        const label = `${gap(call.code)} call ${index + 1}`;
        return (
          <li
            key={`${message.id}-${index}`}
            style={{ border: "1px solid var(--border-subtle)", borderRadius: 4, fontSize: 11 }}
          >
            <button
              type="button"
              aria-expanded={isOpen}
              aria-label={label}
              onClick={() => toggle(index)}
              style={{
                display: "flex",
                width: "100%",
                gap: 8,
                padding: "4px 6px",
                background: "transparent",
                border: "none",
                color: "var(--text-primary)",
                cursor: "pointer",
                textAlign: "left",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              <span style={{ fontWeight: 600 }}>{gap(call.code)}</span>
              <span style={{ color: "var(--text-mute)" }}>{gap(call.status)}</span>
              <span style={{ marginLeft: "auto" }}>{gap(call.rows)} rows</span>
              <span style={{ color: "var(--text-mute)" }}>{gap(call.elapsed_ms)} ms</span>
            </button>
            {isOpen ? (
              <div style={{ padding: "2px 6px 6px", display: "grid", gap: 2 }}>
                <span>Data mode: {gap(call.data_mode)}</span>
                <span>As of: {gap(call.as_of)}</span>
                <span>Sources: {call.sources && call.sources.length > 0 ? call.sources.join(", ") : "—"}</span>
                <span>
                  Warnings:{" "}
                  {call.warnings && call.warnings.length > 0 ? call.warnings.join("; ") : "none"}
                </span>
                {call.params && Object.keys(call.params).length > 0 ? (
                  <pre style={{ margin: 0, whiteSpace: "pre-wrap" }}>
                    {JSON.stringify(call.params, null, 2)}
                  </pre>
                ) : null}
                <button
                  type="button"
                  className="btn btn--ghost"
                  style={{ justifySelf: "start" }}
                  onClick={async () => {
                    const ok = await copyText(JSON.stringify(call, null, 2));
                    setCopied(ok ? label : null);
                  }}
                >
                  Copy call as JSON
                </button>
              </div>
            ) : null}
          </li>
        );
      })}
      {copied ? (
        <li role="status" style={{ fontSize: 11, color: "var(--text-mute)", listStyle: "none" }}>
          Copied {copied}
        </li>
      ) : null}
    </ol>
  );
}

export interface RunHistoryProps {
  /** Opens the conversation in the chat view so a follow-up resumes it. */
  onOpenSession: (id: string) => void;
}

export function RunHistory({ onOpenSession }: RunHistoryProps) {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [sessions, setSessions] = useState<AskSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AskSessionDetail | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [status, setStatus] = useState<string | null>(null);
  // The conversation most recently asked for; stale responses are dropped against it.
  const requestRef = useRef<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    listAskSessions(debounced)
      .then((list) => {
        if (cancelled) return;
        setSessions(list.sessions);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [debounced]);

  const openTranscript = async (id: string) => {
    if (openId === id) {
      requestRef.current = null;
      setOpenId(null);
      setDetail(null);
      return;
    }
    requestRef.current = id;
    setOpenId(id);
    setDetail(null);
    setExpanded(new Set());
    setStatus(null);
    try {
      const loaded = await getAskSession(id);
      // A slower earlier request must not overwrite the conversation opened since.
      if (requestRef.current === id) setDetail(loaded);
    } catch (err) {
      if (requestRef.current !== id) return;
      setStatus(
        `Could not load that conversation: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const toggleMessage = (messageId: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const exportDetail = () => {
    if (!detail) return;
    const ok = downloadText(
      exportFileName(detail.title),
      sessionMarkdown(detail, new Date()),
    );
    setStatus(ok ? "Exported as Markdown" : "Export is not available in this environment");
  };

  const visible = filterSessions(sessions, filter);

  return (
    <section
      aria-label="Run history"
      data-testid="ask-run-history"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: 12,
        minHeight: 0,
        flex: 1,
      }}
    >
      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <label className="u-sr-only" htmlFor="ask-history-search">
          Search conversations
        </label>
        <input
          id="ask-history-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search conversations"
          style={{ flex: "1 1 200px", minWidth: 0, padding: "4px 8px", fontSize: 12 }}
        />
        <div role="group" aria-label="Status filter" style={{ display: "flex", gap: 4 }}>
          {(["all", "answered", "unanswered"] as const).map((f) => (
            <button
              key={f}
              type="button"
              className="btn btn--ghost"
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
            >
              {f === "all" ? "All" : f === "answered" ? "Answered" : "Unanswered"}
            </button>
          ))}
        </div>
      </div>
      <div style={{ fontSize: 11, color: "var(--text-mute)" }}>
        {loading ? "Loading…" : `${visible.length} of ${sessions.length} conversations`} ·
        saved on this machine only
      </div>
      {error ? (
        <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--negative)" }}>
          History is unavailable: {error}
        </p>
      ) : null}
      {!loading && !error && visible.length === 0 ? (
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
          No conversations match this filter.
        </p>
      ) : null}
      <div style={{ overflow: "auto", minHeight: 0 }}>
        <table
          aria-label="Saved runs"
          style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}
        >
          <thead>
            <tr style={{ textAlign: "left", fontSize: 11, color: "var(--text-mute)" }}>
              <th scope="col" style={{ padding: "4px 8px", fontWeight: 500 }}>
                Status
              </th>
              <th scope="col" style={{ padding: "4px 8px", fontWeight: 500 }}>
                Conversation
              </th>
              <th scope="col" style={{ padding: "4px 8px", fontWeight: 500, textAlign: "right" }}>
                Updated
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((s) => {
              const isOpen = openId === s.id;
              return (
                <Fragment key={s.id}>
                  <tr style={{ borderTop: "1px solid var(--border-subtle)" }}>
                    <td style={{ padding: "4px 8px", whiteSpace: "nowrap" }}>
                      <StatusPill status={runStatus(s)} />
                    </td>
                    <td style={{ padding: "4px 8px", maxWidth: 0, width: "100%" }}>
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => void openTranscript(s.id)}
                        style={{
                          display: "block",
                          width: "100%",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          padding: 0,
                          fontSize: 12,
                          background: "transparent",
                          color: "var(--text-primary)",
                          border: "none",
                          textAlign: "left",
                          cursor: "pointer",
                        }}
                      >
                        {s.title || "Untitled conversation"}
                      </button>
                    </td>
                    <td
                      style={{
                        padding: "4px 8px",
                        whiteSpace: "nowrap",
                        textAlign: "right",
                        color: "var(--text-mute)",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {formatWhen(s.updated_at)}
                    </td>
                  </tr>
                  {isOpen ? (
                    <tr>
                      <td colSpan={3} style={{ padding: "4px 8px 10px" }}>
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <div style={{ display: "flex", gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn--ghost"
                              onClick={() => onOpenSession(s.id)}
                            >
                              Open and follow up
                            </button>
                            <button
                              type="button"
                              className="btn btn--ghost"
                              onClick={exportDetail}
                              disabled={!detail}
                            >
                              Export Markdown
                            </button>
                          </div>
                          {!detail && !status ? (
                            <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
                              Loading transcript…
                            </p>
                          ) : null}
                          {detail?.messages.map((m) => (
                            <div
                              key={m.id}
                              style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 6 }}
                            >
                              <div
                                style={{
                                  display: "flex",
                                  gap: 6,
                                  alignItems: "center",
                                  fontSize: 12,
                                }}
                              >
                                <button
                                  type="button"
                                  className="btn btn--ghost"
                                  aria-expanded={expanded.has(m.id)}
                                  onClick={() => toggleMessage(m.id)}
                                >
                                  {expanded.has(m.id) ? "Collapse" : "Expand"}{" "}
                                  {m.role === "user" ? "question" : "answer"}
                                </button>
                                <span style={{ color: "var(--text-mute)" }}>
                                  {formatWhen(m.created_at)}
                                </span>
                                <button
                                  type="button"
                                  className="btn btn--ghost"
                                  style={{ marginLeft: "auto" }}
                                  onClick={async () => {
                                    const ok = await copyText(messageMarkdown(m));
                                    setStatus(
                                      ok
                                        ? "Copied as Markdown"
                                        : "Copy was blocked: select the text and copy it instead",
                                    );
                                  }}
                                >
                                  Copy
                                </button>
                              </div>
                              {expanded.has(m.id) ? (
                                <div style={{ whiteSpace: "pre-wrap", fontSize: 12, marginTop: 4 }}>
                                  {m.content}
                                </div>
                              ) : null}
                              {expanded.has(m.id) && m.role === "assistant" ? (
                                <CallEvents message={m} />
                              ) : null}
                            </div>
                          ))}
                          {status ? (
                            <p
                              role="status"
                              style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}
                            >
                              {status}
                            </p>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
