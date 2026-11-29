/**
 * ASK conversation sidebar: saved sessions with new, rename, export, delete and
 * search. Controlled by ASKPane; it owns only the transient UI state (which row
 * is being renamed, which delete is awaiting confirmation).
 *
 * Calm by design: no popups. Delete asks for an inline confirmation on the row,
 * and rename edits the row in place.
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { AskSessionSummary } from "@/lib/ask";

export interface ASKSessionsSidebarProps {
  sessions: AskSessionSummary[];
  loading: boolean;
  error: string | null;
  query: string;
  activeId: string | null;
  /** Bumped by the pane (F2) to start renaming the given session in place. */
  renameRequest: { id: string; nonce: number } | null;
  onQueryChange: (q: string) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
  onExport: (id: string) => void;
}

function formatUpdated(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function ASKSessionsSidebar(props: ASKSessionsSidebarProps) {
  const {
    sessions,
    loading,
    error,
    query,
    activeId,
    renameRequest,
    onQueryChange,
    onSelect,
    onNew,
    onRename,
    onDelete,
    onExport,
  } = props;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmId, setConfirmId] = useState<string | null>(null);
  // A rename ends exactly once: Enter saves, Escape or a blur after either
  // one must not save again (the input's blur can fire after it unmounts).
  const renameSettledRef = useRef(true);

  const beginRename = (id: string, title: string) => {
    renameSettledRef.current = false;
    setRenamingId(id);
    setRenameDraft(title);
  };

  // F2 from the pane: start renaming the requested session in place.
  useEffect(() => {
    if (!renameRequest) return;
    const target = sessions.find((s) => s.id === renameRequest.id);
    if (!target) return;
    beginRename(target.id, target.title);
    setConfirmId(null);
    // Only a new nonce should trigger; the sessions list is read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renameRequest?.nonce]);

  const finishRename = (save: boolean) => {
    if (renameSettledRef.current || !renamingId) return;
    renameSettledRef.current = true;
    const title = renameDraft.trim();
    const id = renamingId;
    setRenamingId(null);
    if (save && title) onRename(id, title);
  };

  const onRenameKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finishRename(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finishRename(false);
    }
  };

  return (
    <aside style={sidebar} aria-label="Conversations" data-testid="ask-sessions">
      <div style={sidebarHeader}>
        <span style={sidebarTitle}>Conversations</span>
        <button
          type="button"
          className="btn btn--ghost"
          style={smallButton}
          onClick={onNew}
          aria-label="New conversation"
          title="New conversation (Ctrl+N)"
        >
          New
        </button>
      </div>

      <input
        type="search"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder="Search conversations"
        aria-label="Search conversations"
        style={searchInput}
        spellCheck={false}
      />

      {error ? (
        <p role="status" style={note} data-testid="ask-sessions-error">
          Conversation store unavailable: {error}
        </p>
      ) : null}

      {loading && sessions.length === 0 && !error ? (
        <p style={note}>Loading conversations…</p>
      ) : null}

      {!loading && !error && sessions.length === 0 ? (
        <p style={note}>
          {query.trim()
            ? "No conversation matches this search."
            : "No saved conversations yet. Start one with New; it is kept on this computer."}
        </p>
      ) : null}

      <ul style={list} aria-label="Saved conversations">
        {sessions.map((s) => {
          const active = s.id === activeId;
          const renaming = renamingId === s.id;
          const confirming = confirmId === s.id;
          return (
            <li key={s.id} style={item(active)}>
              {renaming ? (
                <input
                  autoFocus
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={onRenameKey}
                  onBlur={() => finishRename(true)}
                  aria-label="Rename conversation"
                  style={renameInput}
                  maxLength={120}
                />
              ) : (
                <button
                  type="button"
                  style={rowButton}
                  onClick={() => onSelect(s.id)}
                  aria-current={active ? "true" : undefined}
                  title={s.title}
                >
                  <span style={rowTitle}>{s.title || "Untitled"}</span>
                  <span style={rowMeta}>
                    {s.message_count} msg · {formatUpdated(s.updated_at)}
                  </span>
                </button>
              )}

              {active && !renaming ? (
                <div style={rowActions}>
                  {confirming ? (
                    <>
                      <span style={rowMeta}>Delete this conversation?</span>
                      <button
                        type="button"
                        style={smallButton}
                        onClick={() => {
                          setConfirmId(null);
                          onDelete(s.id);
                        }}
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        style={smallButton}
                        onClick={() => setConfirmId(null)}
                      >
                        Keep
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        style={smallButton}
                        onClick={() => {
                          beginRename(s.id, s.title);
                        }}
                        aria-label="Rename conversation"
                        title="Rename (F2)"
                      >
                        Rename
                      </button>
                      <button
                        type="button"
                        style={smallButton}
                        onClick={() => onExport(s.id)}
                        aria-label="Export conversation as Markdown"
                        title="Export as Markdown"
                      >
                        Export
                      </button>
                      <button
                        type="button"
                        style={smallButton}
                        onClick={() => setConfirmId(s.id)}
                        aria-label="Delete conversation"
                        title="Delete conversation"
                      >
                        Delete
                      </button>
                    </>
                  )}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

const sidebar: CSSProperties = {
  flex: "0 0 232px",
  maxWidth: "100%",
  display: "flex",
  flexDirection: "column",
  gap: 8,
  padding: "12px 10px",
  borderRight: "1px solid var(--border-subtle)",
  background: "var(--surface-1)",
  minHeight: 0,
  overflowY: "auto",
};

const sidebarHeader: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
};

const sidebarTitle: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: 11,
  letterSpacing: 0.6,
  textTransform: "uppercase",
};

const searchInput: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "6px 8px",
  fontSize: 12,
  color: "var(--text-primary)",
  background: "var(--bg)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
};

const note: CSSProperties = {
  margin: 0,
  color: "var(--text-mute)",
  fontSize: 12,
  lineHeight: 1.4,
};

const list: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: 4,
};

function item(active: boolean): CSSProperties {
  return {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    padding: "6px 8px",
    borderRadius: 6,
    border: `1px solid ${active ? "var(--accent)" : "transparent"}`,
    background: active ? "var(--surface-2)" : "transparent",
  };
}

const rowButton: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: 2,
  width: "100%",
  padding: 0,
  textAlign: "left",
  color: "var(--text-primary)",
  background: "transparent",
  border: "none",
  cursor: "pointer",
  minWidth: 0,
};

const rowTitle: CSSProperties = {
  fontSize: 13,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  maxWidth: "100%",
};

const rowMeta: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: 11,
  fontVariantNumeric: "tabular-nums",
};

const rowActions: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 4,
};

const renameInput: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "4px 6px",
  fontSize: 13,
  color: "var(--text-primary)",
  background: "var(--bg)",
  border: "1px solid var(--accent)",
  borderRadius: 4,
};

const smallButton: CSSProperties = {
  padding: "2px 8px",
  fontSize: 11,
  color: "var(--text-primary)",
  background: "transparent",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  cursor: "pointer",
};
