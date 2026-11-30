/**
 * NOTE — local Markdown notes.
 *
 * Notes are stored on this device by the backend NOTE handler (notes.json in the
 * app data folder). The pane lists them with views (Active, Favourites, Archived,
 * All), a category rail, search and sort, and edits one note at a time.
 *
 * Saving: autosaves about 2.5 s after typing stops, shows the last saved time in
 * UTC, and asks before discarding unsaved edits. Ticker chips (from the tickers
 * field or $TICKER in the body) open an actions panel: linked panes such as
 * Description or Backtest, and a link-group action that makes the linked panes
 * follow the symbol. Each symbol shows its last quote from the shared store.
 */
import { useContext, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  ConfirmDialog,
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Tabs,
} from "@/design-system";
import { runFunction } from "@/lib/functions";
import { useFunction } from "@/lib/useFunction";
import { confirmAction } from "@/lib/confirm";
import { navigateToFunction } from "@/lib/palette-actions";
import { toast } from "@/lib/toast";
import { useWorkspace } from "@/lib/workspace";
import { PaneLeafContext } from "@/lib/pane-leaf";
import { Markdown } from "./notesfiles/markdown";
import { NoteSymbolQuotes } from "./notesfiles/NoteSymbolQuotes";
import {
  TICKER_TARGETS,
  countGroupFollowers,
  pickLinkGroup,
  resolveNoteLeafId,
} from "./notesfiles/ticker-links";
import {
  NOTE_AUTOSAVE_MS,
  NOTE_PRIORITIES,
  NOTE_SENTIMENTS,
  draftFromNote,
  draftToParams,
  emptyDraft,
  formatSavedAt,
  isDraftDirty,
  canAutosave,
  noteSymbols,
  priorityLabel,
  sentimentLabel,
  sentimentRollupByTicker,
  sentimentTagView,
  type NoteDraft,
  type NotePriority,
  type NoteRow,
  type NoteSentiment,
  type NoteView,
} from "./notesfiles/notes-model";
import type { FunctionPaneProps } from "./registry-types";

interface NoteListPayload {
  status?: string;
  rows: NoteRow[];
  totals: { total: number; active: number; favourites: number; archived: number };
  categories: { name: string; count: number }[];
  as_of: string;
  source: string;
  warnings?: string[];
}

interface NoteDigestPayload {
  status: string;
  reason?: string;
  digest?: string;
  model?: string;
  label?: string;
  notes?: { id: string; title: string }[];
  as_of?: string;
}

/** Result of a pull from a meeting-notes source (action "pull"). */
interface NotePullPayload {
  status: string;
  reason?: string | null;
  imported?: number;
  updated?: number;
  found?: number;
  as_of?: string;
  sources?: Record<string, { status: string; reason?: string | null; found?: number }>;
}
interface PullState {
  source: "granola" | "notion";
  status: string;
  reason: string | null;
  imported: number;
  updated: number;
  found: number;
  asOf: string | null;
  sources: Record<string, { status: string; reason?: string | null; found?: number }>;
}
const PULL_LABEL: Record<"granola" | "notion", string> = { granola: "Granola", notion: "Notion" };
interface DigestState {
  status: string;
  reason?: string;
  digest?: string;
  model?: string;
  label?: string;
  count: number;
}

/** Largest view the digest reads at once; the backend refuses more. */
const DIGEST_MAX_NOTES = 20;

interface NoteSavePayload {
  status: string;
  reason?: string;
  note?: NoteRow;
  as_of?: string;
}

type SortKey = "updated" | "title" | "priority";

const VIEW_TABS: { id: NoteView; label: string }[] = [
  { id: "active", label: "Active" },
  { id: "favourites", label: "Favourites" },
  { id: "archived", label: "Archived" },
  { id: "all", label: "All" },
];

const SORT_OPTIONS: { id: SortKey; label: string }[] = [
  { id: "updated", label: "Recently updated" },
  { id: "title", label: "Title" },
  { id: "priority", label: "Priority" },
];

const CHIP_BUTTON = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  padding: "2px 8px",
  fontSize: "var(--font-size-xs, 12px)",
  cursor: "pointer",
} as const;

const FIELD_LABEL = {
  display: "grid",
  gap: 4,
  fontSize: "var(--font-size-xs, 12px)",
  color: "var(--text-mute)",
} as const;

const INPUT = {
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "6px 8px",
  font: "inherit",
} as const;

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

/**
 * Actions panel for one ticker chip: the linked panes to open, and the link-group
 * action. Nothing navigates until the user picks a pane.
 */
function TickerActions({
  symbol,
  groupLabel,
  followers,
  canLink,
  onOpen,
  onLink,
  onClose,
}: {
  symbol: string;
  groupLabel: string | null;
  followers: number;
  canLink: boolean;
  onOpen: (code: string) => void;
  onLink: () => void;
  onClose: () => void;
}) {
  return (
    <section
      aria-label={`Actions for ${symbol}`}
      style={{
        margin: "8px 10px 0",
        padding: "8px 10px",
        border: "1px solid var(--border-subtle)",
        borderRadius: 4,
        background: "var(--surface-1)",
        display: "grid",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <strong>${symbol}</strong>
        {TICKER_TARGETS.map((target) => (
          <button
            key={target.code}
            type="button"
            onClick={() => onOpen(target.code)}
            style={CHIP_BUTTON}
            aria-label={`Open ${symbol} in ${target.label} (${target.code})`}
          >
            {target.label}
          </button>
        ))}
        <button
          type="button"
          onClick={onClose}
          style={{ ...CHIP_BUTTON, marginLeft: "auto" }}
          aria-label={`Close actions for ${symbol}`}
        >
          Close
        </button>
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={onLink}
          disabled={!canLink}
          style={CHIP_BUTTON}
          aria-label={`Link this note to group ${groupLabel ?? "A"} and set ${symbol}`}
        >
          Link to group {groupLabel ?? "A"}
        </button>
        <span style={{ color: "var(--text-mute)", fontSize: "var(--font-size-xs, 12px)" }}>
          {!canLink
            ? "Open a NOTE pane in the workspace to link it."
            : followers > 0
              ? `${followers} linked ${followers === 1 ? "pane follows" : "panes follow"} ${symbol} in group ${groupLabel}.`
              : `No other pane is in group ${groupLabel ?? "A"} yet, so nothing follows ${symbol}. Set a link group on a pane to add it.`}
        </span>
      </div>
    </section>
  );
}

export function NOTEPane(_props: FunctionPaneProps) {
  const [view, setView] = useState<NoteView>("active");
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebounced(query, 250);
  const [sort, setSort] = useState<SortKey>("updated");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<NoteDraft>(() => emptyDraft());
  const [baseline, setBaseline] = useState<NoteDraft>(() => emptyDraft());
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [current, setCurrent] = useState<NoteRow | null>(null);
  const [digest, setDigest] = useState<DigestState | null>(null);
  const [digestBusy, setDigestBusy] = useState(false);
  const [pullBusy, setPullBusy] = useState<"granola" | "notion" | null>(null);
  const [pullResult, setPullResult] = useState<PullState | null>(null);
  const [rollupOpen, setRollupOpen] = useState(false);
  // The ticker chip whose actions panel is open (null when closed).
  const [tickerMenu, setTickerMenu] = useState<string | null>(null);
  const workspaceTree = useWorkspace((s) => s.tree);
  const workspaceFocusedId = useWorkspace((s) => s.focusedId);
  // The leaf this pane is rendered in: the chip's link action targets this pane, not the focus.
  const ownLeafId = useContext(PaneLeafContext);
  const savingRef = useRef(false);

  /** Chip click: open the actions panel for that symbol, or close it when it is already open. */
  const onTickerChip = (symbol: string) => {
    setTickerMenu((current) => (current === symbol ? null : symbol));
  };

  /**
   * Open a linked pane for the chip's symbol beside this note. The symbol route would rebind the
   * focused leaf, and that leaf is this note once the author clicks in it, so the note itself
   * would be replaced. The note is focused first and the chosen pane is split off beside it.
   */
  const openTickerPane = (symbol: string, code: string) => {
    const ws = useWorkspace.getState();
    const noteId = resolveNoteLeafId(ws.tree, ownLeafId, ws.focusedId);
    if (!noteId) {
      navigateToFunction(code, symbol);
      return;
    }
    ws.setFocused(noteId);
    useWorkspace.getState().splitFocused("h", { code, symbol });
  };

  /**
   * Link this note to a workspace link group and broadcast the symbol to the
   * panes in that group, through the same setLeafLinkGroup and setLeafTarget
   * actions PaneChrome uses.
   */
  const linkTickerToGroup = (symbol: string) => {
    const ws = useWorkspace.getState();
    const noteId = resolveNoteLeafId(ws.tree, ownLeafId, ws.focusedId);
    if (!noteId) {
      toast.warn("Open a NOTE pane in the workspace to link it.");
      return;
    }
    const group = pickLinkGroup(ws.tree, noteId);
    ws.setLeafLinkGroup(noteId, group);
    ws.setLeafTarget(noteId, "NOTE", symbol);
    const followers = countGroupFollowers(useWorkspace.getState().tree, noteId, group);
    toast.success(
      followers > 0
        ? `Linked to group ${group}: ${followers} ${followers === 1 ? "pane" : "panes"} now follow ${symbol}`
        : `This note is in group ${group}. No other pane follows yet.`,
    );
  };
  const noteLinkId = resolveNoteLeafId(workspaceTree, ownLeafId, workspaceFocusedId);
  const noteLinkGroup = noteLinkId ? pickLinkGroup(workspaceTree, noteLinkId) : null;
  const noteLinkFollowers =
    noteLinkId && noteLinkGroup ? countGroupFollowers(workspaceTree, noteLinkId, noteLinkGroup) : 0;
  // Bumped whenever the editor moves to another note, so a save that finishes late
  // cannot write its result into the note that is on screen now.
  const sessionRef = useRef(0);

  const listParams = useMemo(
    () => ({ action: "list", view, category, q: debouncedQuery, sort }),
    [view, category, debouncedQuery, sort],
  );
  const list = useFunction<NoteListPayload>({ code: "NOTE", params: listParams });
  const payload = list.data?.data;
  const rows = useMemo(() => payload?.rows ?? [], [payload]);
  // The open note stays selected when a flag change moves it out of the current view
  // (for example archiving it from Active), so its Unarchive control stays usable.
  const selected = useMemo(
    () =>
      rows.find((n) => n.id === selectedId) ??
      (current && current.id === selectedId ? current : null),
    [rows, selectedId, current],
  );
  const dirty = isDraftDirty(draft, baseline);
  const totals = payload?.totals ?? { total: 0, active: 0, favourites: 0, archived: 0 };

  /** Runs only when the user presses the button: the notes in this view, up to the limit. */
  async function runDigest(): Promise<void> {
    const ids = rows.slice(0, DIGEST_MAX_NOTES).map((r) => r.id);
    if (ids.length === 0 || digestBusy) return;
    setDigestBusy(true);
    try {
      const result = await runFunction<NoteDigestPayload>("NOTE", {
        params: { action: "digest", ids: ids.join(",") },
        timeoutMs: 60_000,
      });
      const data = result.data;
      setDigest({
        status: data?.status ?? "llm_error",
        reason: data?.reason ?? "The digest returned no result.",
        digest: data?.digest,
        model: data?.model,
        label: data?.label,
        count: ids.length,
      });
    } catch (err) {
      setDigest({
        status: "llm_error",
        reason: err instanceof Error ? err.message : "The digest could not be built.",
        count: ids.length,
      });
    } finally {
      setDigestBusy(false);
    }
  }

  /** Imports meeting notes from one source. Runs only when pressed; a source that is not set up says so. */
  async function runPull(source: "granola" | "notion"): Promise<void> {
    if (pullBusy) return;
    setPullBusy(source);
    try {
      const result = await runFunction<NotePullPayload>("NOTE", { params: { action: "pull", source } });
      const data = result?.data;
      setPullResult({
        source,
        status: data?.status ?? "error",
        reason: data?.reason ?? null,
        imported: data?.imported ?? 0,
        updated: data?.updated ?? 0,
        found: data?.found ?? 0,
        asOf: data?.as_of ?? null,
        sources: data?.sources ?? {},
      });
      if (data?.status === "ok") list.refetch();
    } catch (err) {
      setPullResult({
        source,
        status: "error",
        reason: err instanceof Error ? err.message : "The pull could not run.",
        imported: 0,
        updated: 0,
        found: 0,
        asOf: null,
        sources: {},
      });
    } finally {
      setPullBusy(null);
    }
  }

  async function saveDraft(target: NoteDraft): Promise<NoteRow | null> {
    if (savingRef.current) return null;
    savingRef.current = true;
    const session = sessionRef.current;
    setSaving(true);
    try {
      const result = await runFunction<NoteSavePayload>("NOTE", {
        params: draftToParams(target),
        timeoutMs: 15_000,
      });
      const data = result.data;
      if (!data || data.status !== "saved" || !data.note) {
        toast.error(data?.reason ?? "The note could not be saved.");
        return null;
      }
      setCurrent(data.note);
      if (session !== sessionRef.current) {
        // The editor moved to another note while this save was in flight. Keep the list
        // fresh, but leave the editor, its draft and its baseline alone.
        list.refetch();
        return data.note;
      }
      const next = draftFromNote(data.note);
      // Keep edits typed while the save was in flight. When nothing changed, adopt the
      // normalised server copy so the draft does not stay dirty after a save.
      setDraft((current) =>
        isDraftDirty(current, target) ? { ...current, id: next.id } : next,
      );
      setBaseline(next);
      setSelectedId(data.note.id);
      setSavedAt(data.note.updated_at);
      list.refetch();
      return data.note;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The note could not be saved.");
      return null;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const saveRef = useRef(saveDraft);
  useEffect(() => {
    saveRef.current = saveDraft;
  });

  // Autosave: a dirty draft with a title saves once typing has paused. `saving` is a
  // dependency so edits made while a save was in flight are scheduled when it ends.
  useEffect(() => {
    if (saving) return;
    if (!canAutosave(draft, isDraftDirty(draft, baseline))) return;
    const t = window.setTimeout(() => {
      void saveRef.current(draft);
    }, NOTE_AUTOSAVE_MS);
    return () => window.clearTimeout(t);
  }, [draft, baseline, saving]);

  async function discardGuard(): Promise<boolean> {
    if (!isDraftDirty(draft, baseline)) return true;
    return confirmAction({
      title: "Discard unsaved changes?",
      body: "This note has edits that have not been saved yet.",
      primary: "Discard",
      destructive: true,
    });
  }

  async function selectNote(note: NoteRow): Promise<void> {
    if (note.id === selectedId) return;
    if (!(await discardGuard())) return;
    sessionRef.current += 1;
    setSelectedId(note.id);
    setCurrent(note);
    const next = draftFromNote(note);
    setDraft(next);
    setBaseline(next);
    setSavedAt(note.updated_at);
  }

  async function newNote(): Promise<void> {
    if (!(await discardGuard())) return;
    sessionRef.current += 1;
    const next = emptyDraft(category === "all" ? undefined : category);
    setSelectedId(null);
    setCurrent(null);
    setDraft(next);
    setBaseline(next);
    setSavedAt(null);
  }

  async function cancelEdits(): Promise<void> {
    if (!dirty) return;
    const ok = await confirmAction({
      title: "Discard changes?",
      body: "Your edits will be replaced with the last saved version.",
      primary: "Discard",
      destructive: true,
    });
    if (ok) setDraft(baseline);
  }

  async function runAction(
    params: Record<string, unknown>,
    success: string,
  ): Promise<{ ok: boolean; note?: NoteRow }> {
    try {
      const result = await runFunction<{
        status?: string;
        reason?: string;
        note?: NoteRow;
      }>("NOTE", { params });
      if (result.data?.status === "input_error" || result.data?.status === "write_error") {
        toast.error(result.data.reason ?? "The change was not saved.");
        return { ok: false };
      }
      toast.success(success);
      list.refetch();
      return { ok: true, note: result.data?.note };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The change was not saved.");
      return { ok: false };
    }
  }

  async function toggleFlag(flag: "favourite" | "archived"): Promise<void> {
    if (!selected) return;
    const next = !selected[flag];
    const { ok, note } = await runAction(
      { action: "flag", id: selected.id, [flag]: next },
      flag === "favourite"
        ? next
          ? "Added to favourites"
          : "Removed from favourites"
        : next
          ? "Note archived"
          : "Note restored",
    );
    if (ok && note) setCurrent(note);
  }

  async function exportSelected(): Promise<void> {
    if (!selected) return;
    try {
      const result = await runFunction<{
        status?: string;
        file?: { name: string };
        reason?: string;
      }>("NOTE", {
        params: { action: "export", id: selected.id },
      });
      if (result.data?.status === "exported" && result.data.file) {
        toast.success(`Exported ${result.data.file.name} to the File Manager`);
      } else {
        toast.error(result.data?.reason ?? "The note could not be exported.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The note could not be exported.");
    }
  }

  async function deleteSelected(): Promise<void> {
    setConfirmDeleteOpen(false);
    if (!selected) return;
    const { ok } = await runAction({ action: "delete", id: selected.id }, "Note deleted");
    if (ok) {
      sessionRef.current += 1;
      setSelectedId(null);
      setCurrent(null);
      const next = emptyDraft();
      setDraft(next);
      setBaseline(next);
      setSavedAt(null);
    }
  }

  const columns: DataGridColumn<NoteRow>[] = [
    {
      key: "title",
      header: "Title",
      width: "34%",
      render: (row) => (
        <span style={{ display: "inline-flex", gap: 6, alignItems: "baseline" }}>
          {row.favourite ? (
            <span aria-label="favourite" title="Favourite">
              ★
            </span>
          ) : null}
          <span>{row.title}</span>
          {sentimentTagView(row.sentiment_tag) ? (
            <span
              className="aw-mono"
              title={sentimentTagView(row.sentiment_tag)?.title}
              aria-label={`Machine sentiment ${sentimentTagView(row.sentiment_tag)?.text}`}
              style={{ fontSize: "var(--font-size-xs, 12px)", color: "var(--text-mute)" }}
            >
              {sentimentTagView(row.sentiment_tag)?.text}
            </span>
          ) : null}
        </span>
      ),
    },
    { key: "category", header: "Category", width: "18%", render: (row) => row.category },
    {
      key: "priority",
      header: "Priority",
      width: "12%",
      render: (row) => priorityLabel(row.priority),
    },
    {
      key: "symbols",
      header: "Tickers",
      width: "16%",
      render: (row) => (row.symbols.length ? row.symbols.slice(0, 3).join(" ") : "—"),
    },
    {
      key: "updated_at",
      header: "Updated",
      width: "20%",
      align: "right",
      numeric: true,
      render: (row) => formatSavedAt(row.updated_at),
    },
  ];

  const symbols = noteSymbols(draft);
  const asOf = payload?.as_of ?? null;
  const footerSource = payload?.source ?? "local notes store";

  return (
    <Pane>
      <PaneHeader
        code="NOTE"
        title="Notes"
        subtitle="Markdown notes on this device"
        trailing={
          <span style={{ display: "inline-flex", gap: 6 }}>
            <button
              type="button"
              onClick={() => void runDigest()}
              style={CHIP_BUTTON}
              disabled={rows.length === 0 || digestBusy}
              title={`AI digest of up to ${DIGEST_MAX_NOTES} notes in this view. Runs only when pressed.`}
            >
              {digestBusy ? "Digesting…" : "AI digest"}
            </button>
            <button
              type="button"
              onClick={() => setRollupOpen((open) => !open)}
              style={CHIP_BUTTON}
              aria-pressed={rollupOpen}
              disabled={rows.length === 0}
              title="Sentiment counts per ticker across the notes in this view"
            >
              By ticker
            </button>
            <button
              type="button"
              onClick={() => void runPull("granola")}
              style={CHIP_BUTTON}
              disabled={pullBusy !== null}
              title="Import meeting notes from the Granola database on this computer. Reads only; nothing is sent."
            >
              {pullBusy === "granola" ? "Pulling…" : "Pull from Granola"}
            </button>
            <button
              type="button"
              onClick={() => void runPull("notion")}
              style={CHIP_BUTTON}
              disabled={pullBusy !== null}
              title="Import meeting pages from Notion. Needs NOTION_API_TOKEN; without it nothing is read."
            >
              {pullBusy === "notion" ? "Pulling…" : "Pull from Notion"}
            </button>
            <button type="button" onClick={() => void newNote()} style={CHIP_BUTTON}>
              New note
            </button>
          </span>
        }
      />
      <PaneBody style={{ padding: 0 }}>
        {digest ? (
          <section
            aria-label="AI digest"
            style={{
              margin: "8px 10px 0",
              padding: "8px 10px",
              maxHeight: 220,
              overflow: "auto",
              border: "1px solid var(--border-subtle)",
              borderRadius: 4,
              background: "var(--surface-1)",
              fontSize: "var(--font-size-sm, 13px)",
            }}
          >
            <div style={{ display: "flex", gap: 8, alignItems: "baseline", marginBottom: 6 }}>
              <strong>AI digest</strong>
              <span style={{ color: "var(--text-mute)", fontSize: "var(--font-size-xs, 12px)" }}>
                {digest.count} notes in this view
              </span>
              <span style={{ marginLeft: "auto" }}>
                <button type="button" onClick={() => setDigest(null)} style={CHIP_BUTTON}>
                  Close
                </button>
              </span>
            </div>
            {digest.status === "ok" && digest.digest ? (
              <>
                <Markdown source={digest.digest} onTicker={onTickerChip} />
                <div style={{ color: "var(--text-mute)", fontSize: "var(--font-size-xs, 12px)", marginTop: 6 }}>
                  {digest.label} Model: {digest.model}.
                </div>
              </>
            ) : (
              <div role="status" style={{ color: "var(--text-mute)" }}>
                {digest.status === "not_configured"
                  ? "AI digest needs an LLM key. Add one in Preferences; nothing was sent."
                  : `AI digest did not run: ${digest.reason ?? "unknown error"}`}
              </div>
            )}
          </section>
        ) : null}
        {pullResult ? (
          <section aria-label="Pull result" style={PANEL_STYLE}>
            <div style={{ display: "flex", gap: 8, alignItems: "baseline", marginBottom: 4 }}>
              <strong>Pull from {PULL_LABEL[pullResult.source]}</strong>
              <span style={{ marginLeft: "auto" }}>
                <button type="button" onClick={() => setPullResult(null)} style={CHIP_BUTTON}>
                  Close
                </button>
              </span>
            </div>
            {pullResult.status === "ok" ? (
              <div role="status">
                {pullResult.imported + pullResult.updated === 0
                  ? `Already up to date: ${pullResult.found} meeting notes read.`
                  : `Imported ${pullResult.imported} and updated ${pullResult.updated} of ${pullResult.found} meeting notes read.`}{" "}
                As of {formatSavedAt(pullResult.asOf)}. Pulled notes are copies that keep their source.
                {pullResult.reason ? (
                  <div style={{ color: "var(--text-mute)", marginTop: 4 }}>{pullResult.reason}</div>
                ) : null}
              </div>
            ) : (
              <div role="status" style={{ color: "var(--text-mute)" }}>
                {pullResult.status === "not_configured" ? "Nothing was read. " : "The pull did not finish. "}
                {pullResult.reason ?? "No reason was returned."}
              </div>
            )}
          </section>
        ) : null}
        {rollupOpen ? (
          <TickerRollup notes={rows} onTicker={onTickerChip} onClose={() => setRollupOpen(false)} />
        ) : null}
        {tickerMenu !== null ? (
          <TickerActions
            symbol={tickerMenu}
            groupLabel={noteLinkGroup}
            followers={noteLinkFollowers}
            canLink={noteLinkId !== null}
            onOpen={(code) => openTickerPane(tickerMenu, code)}
            onLink={() => linkTickerToGroup(tickerMenu)}
            onClose={() => setTickerMenu(null)}
          />
        ) : null}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(150px, 180px) minmax(0, 1fr)",
            gap: 0,
            minHeight: 0,
            height: "100%",
          }}
        >
          <aside
            aria-label="Note categories"
            style={{
              borderRight: "1px solid var(--border-subtle)",
              padding: 10,
              display: "grid",
              gap: 10,
              alignContent: "start",
            }}
          >
            <label style={FIELD_LABEL}>
              Search
              <input
                type="search"
                value={query}
                onChange={(e: ChangeEvent<HTMLInputElement>) => setQuery(e.target.value)}
                placeholder="Title, body, tag, ticker"
                style={INPUT}
              />
            </label>
            <label style={FIELD_LABEL}>
              Sort
              <select
                value={sort}
                onChange={(e) => setSort(e.target.value as SortKey)}
                style={INPUT}
              >
                {SORT_OPTIONS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <div role="group" aria-label="Categories" style={{ display: "grid", gap: 2 }}>
              <button
                type="button"
                aria-pressed={category === "all"}
                onClick={() => setCategory("all")}
                style={categoryButton(category === "all")}
              >
                All categories
              </button>
              {(payload?.categories ?? []).map((c) => (
                <button
                  key={c.name}
                  type="button"
                  aria-pressed={category === c.name}
                  onClick={() => setCategory(c.name)}
                  style={categoryButton(category === c.name)}
                >
                  <span>{c.name}</span>
                  <span
                    style={{
                      fontVariantNumeric: "tabular-nums",
                      color: "var(--text-mute)",
                    }}
                  >
                    {c.count}
                  </span>
                </button>
              ))}
            </div>
          </aside>
          <section
            aria-label="Notes"
            style={{
              display: "grid",
              gridTemplateRows: "auto minmax(120px, 34%) minmax(0, 1fr)",
              minHeight: 0,
            }}
          >
            <div style={{ padding: "8px 10px" }}>
              <Tabs
                items={VIEW_TABS.map((t) => ({
                  id: t.id,
                  label: t.label,
                  badge:
                    t.id === "active"
                      ? totals.active
                      : t.id === "favourites"
                        ? totals.favourites
                        : t.id === "archived"
                          ? totals.archived
                          : totals.total,
                }))}
                active={view}
                onChange={(id) => setView(id as NoteView)}
                variant="segmented"
                ariaLabel="Note views"
              />
            </div>
            <div style={{ minHeight: 0, overflow: "auto" }}>
              {list.state === "error" ? (
                <Empty
                  title="Notes unavailable"
                  body="The notes could not be loaded. Nothing has been changed."
                />
              ) : payload?.status === "unreadable" ? (
                <Empty
                  title="Notes file cannot be read"
                  body="Changes are refused until the notes file is readable again. Review it in the app data folder."
                />
              ) : list.state === "ok" && rows.length === 0 ? (
                <Empty
                  title={totals.total === 0 ? "No notes yet" : "No notes match this view"}
                  body={
                    totals.total === 0
                      ? "Write a note with Markdown, and add $TICKER mentions to link it to symbols."
                      : "Change the view, category or search to see other notes."
                  }
                  action={
                    totals.total === 0 ? (
                      <button
                        type="button"
                        onClick={() => void newNote()}
                        style={CHIP_BUTTON}
                      >
                        New note
                      </button>
                    ) : undefined
                  }
                />
              ) : (
                <DataGrid
                  ariaLabel="Notes list"
                  columns={columns}
                  rows={rows}
                  rowKey={(row) => row.id}
                  rowClassName={(row) =>
                    row.id === selectedId ? "is-selected" : undefined
                  }
                  onRowClick={(row) => void selectNote(row)}
                  density="compact"
                />
              )}
            </div>
            <div
              style={{
                borderTop: "1px solid var(--border-subtle)",
                padding: 10,
                overflow: "auto",
                minHeight: 0,
              }}
            >
              <div
                style={{
                  display: "grid",
                  gap: 8,
                  gridTemplateColumns: "minmax(0, 2fr) minmax(0, 1fr)",
                }}
              >
                <label style={FIELD_LABEL}>
                  Title
                  <input
                    aria-label="Note title"
                    value={draft.title}
                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                    maxLength={200}
                    style={INPUT}
                  />
                </label>
                <label style={FIELD_LABEL}>
                  Category
                  <input
                    aria-label="Note category"
                    value={draft.category}
                    onChange={(e) => setDraft({ ...draft, category: e.target.value })}
                    maxLength={40}
                    style={INPUT}
                  />
                </label>
                <label style={FIELD_LABEL}>
                  Priority
                  <select
                    aria-label="Note priority"
                    value={draft.priority}
                    onChange={(e) =>
                      setDraft({ ...draft, priority: e.target.value as NotePriority })
                    }
                    style={INPUT}
                  >
                    {NOTE_PRIORITIES.map((p) => (
                      <option key={p} value={p}>
                        {priorityLabel(p)}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={FIELD_LABEL}>
                  Sentiment
                  <select
                    aria-label="Note sentiment"
                    value={draft.sentiment}
                    onChange={(e) =>
                      setDraft({ ...draft, sentiment: e.target.value as NoteSentiment })
                    }
                    style={INPUT}
                  >
                    {NOTE_SENTIMENTS.map((s) => (
                      <option key={s || "none"} value={s}>
                        {sentimentLabel(s)}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={FIELD_LABEL}>
                  Tags (comma separated)
                  <input
                    aria-label="Note tags"
                    value={draft.tags}
                    onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
                    style={INPUT}
                  />
                </label>
                <label style={FIELD_LABEL}>
                  Tickers (comma separated)
                  <input
                    aria-label="Note tickers"
                    value={draft.tickers}
                    onChange={(e) => setDraft({ ...draft, tickers: e.target.value })}
                    style={INPUT}
                  />
                </label>
              </div>
              <label style={{ ...FIELD_LABEL, marginTop: 8 }}>
                Body (Markdown; use $TICKER to link a symbol)
                <textarea
                  aria-label="Note body"
                  value={draft.body}
                  onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                  rows={6}
                  style={{
                    ...INPUT,
                    fontFamily: "JetBrains Mono, monospace",
                    resize: "vertical",
                  }}
                />
              </label>
              <div
                style={{
                  display: "flex",
                  gap: 8,
                  flexWrap: "wrap",
                  alignItems: "center",
                  marginTop: 8,
                }}
              >
                <button
                  type="button"
                  onClick={() => void saveDraft(draft)}
                  disabled={saving || draft.title.trim() === ""}
                  style={{ ...CHIP_BUTTON, fontWeight: 600 }}
                >
                  Save
                </button>
                <button
                  type="button"
                  onClick={() => void cancelEdits()}
                  disabled={!dirty}
                  style={CHIP_BUTTON}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void exportSelected()}
                  disabled={!selected || dirty}
                  title={dirty ? "Wait for the note to save, then export" : undefined}
                  style={CHIP_BUTTON}
                >
                  Export .md
                </button>
                <button
                  type="button"
                  aria-pressed={selected?.favourite ?? false}
                  onClick={() => void toggleFlag("favourite")}
                  disabled={!selected}
                  style={CHIP_BUTTON}
                >
                  {selected?.favourite ? "Unfavourite" : "Favourite"}
                </button>
                <button
                  type="button"
                  onClick={() => void toggleFlag("archived")}
                  disabled={!selected}
                  style={CHIP_BUTTON}
                >
                  {selected?.archived ? "Unarchive" : "Archive"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteOpen(true)}
                  disabled={!selected}
                  style={{ ...CHIP_BUTTON, color: "var(--negative)" }}
                >
                  Delete
                </button>
                <span
                  style={{
                    marginLeft: "auto",
                    fontSize: "var(--font-size-xs, 12px)",
                    color: "var(--text-mute)",
                  }}
                  aria-live="polite"
                >
                  {saving
                    ? "Saving…"
                    : dirty
                      ? "Unsaved changes"
                      : savedAt
                        ? `Saved ${formatSavedAt(savedAt)}`
                        : "Not saved yet"}
                </span>
              </div>
              {symbols.length > 0 ? (
                <div
                  aria-label="Linked tickers"
                  style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}
                >
                  {symbols.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => onTickerChip(s)}
                      style={{
                        ...CHIP_BUTTON,
                        ...(tickerMenu === s ? { borderColor: "var(--accent)" } : null),
                      }}
                      aria-label={`Actions for ${s}`}
                      aria-expanded={tickerMenu === s}
                    >
                      ${s}
                    </button>
                  ))}
                </div>
              ) : null}
              {symbols.length > 0 ? <NoteSymbolQuotes symbols={symbols} /> : null}
              {draft.body.trim() ? (
                <div
                  style={{
                    marginTop: 10,
                    borderTop: "1px dashed var(--border-subtle)",
                    paddingTop: 8,
                  }}
                >
                  <div
                    style={{
                      fontSize: "var(--font-size-xs, 12px)",
                      color: "var(--text-mute)",
                      marginBottom: 4,
                    }}
                  >
                    Preview
                  </div>
                  <Markdown source={draft.body} onTicker={onTickerChip} />
                </div>
              ) : null}
            </div>
          </section>
        </div>
      </PaneBody>
      <PaneFooter>
        <span style={{ fontSize: "var(--font-size-xs, 12px)", color: "var(--text-mute)" }}>
          Source: {footerSource} · as of {formatSavedAt(asOf)} ·{" "}
          <span style={{ fontVariantNumeric: "tabular-nums" }}>
            {totals.total} notes, {totals.favourites} favourite, {totals.archived} archived
          </span>
        </span>
        {payload?.status === "empty" ? <Pill tone="muted">no notes stored</Pill> : null}
      </PaneFooter>
      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Delete this note?"
        body="The note is removed from this device and cannot be recovered. Export it first if you want a copy."
        confirmLabel="Delete note"
        destructive
        onConfirm={() => void deleteSelected()}
        onCancel={() => setConfirmDeleteOpen(false)}
      />
    </Pane>
  );
}

const PANEL_STYLE = {
  margin: "8px 10px 0",
  padding: "8px 10px",
  maxHeight: 260,
  overflow: "auto",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  background: "var(--surface-1)",
  fontSize: "var(--font-size-sm, 13px)",
} as const;

const ROLLUP_TH = {
  textAlign: "left",
  fontWeight: 600,
  fontSize: "var(--font-size-xs, 12px)",
  color: "var(--text-mute)",
  padding: "4px 6px",
  borderBottom: "1px solid var(--border-subtle)",
} as const;

const ROLLUP_TD = {
  padding: "4px 6px",
  borderBottom: "1px solid var(--border-subtle)",
} as const;

/** Notes in this view grouped by ticker, with the user's and the machine's sentiment counts. */
function TickerRollup({
  notes,
  onTicker,
  onClose,
}: {
  notes: NoteRow[];
  onTicker: (symbol: string) => void;
  onClose: () => void;
}) {
  const rollup = useMemo(() => sentimentRollupByTicker(notes), [notes]);
  return (
    <section aria-label="Sentiment by ticker" style={PANEL_STYLE}>
      <div style={{ display: "flex", gap: 8, alignItems: "baseline", marginBottom: 6 }}>
        <strong>Sentiment by ticker</strong>
        <span style={{ color: "var(--text-mute)", fontSize: "var(--font-size-xs, 12px)" }}>
          {notes.length} notes in this view. Counts only; a note with no machine tag is unscored, not neutral.
        </span>
        <span style={{ marginLeft: "auto" }}>
          <button type="button" onClick={onClose} style={CHIP_BUTTON}>
            Close
          </button>
        </span>
      </div>
      {rollup.length === 0 ? (
        <div role="status" style={{ color: "var(--text-mute)" }}>
          No note in this view names a ticker. Add tickers in the field or as $TICKER in the body.
        </div>
      ) : (
        <table style={{ width: "100%", borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
          <thead>
            <tr>
              <th scope="col" style={ROLLUP_TH}>Ticker</th>
              <th scope="col" style={{ ...ROLLUP_TH, textAlign: "right" }}>Notes</th>
              <th scope="col" style={{ ...ROLLUP_TH, textAlign: "right" }}>You: bull / neutral / bear / unset</th>
              <th scope="col" style={{ ...ROLLUP_TH, textAlign: "right" }}>Machine: pos / neutral / neg / unscored</th>
              <th scope="col" style={{ ...ROLLUP_TH, textAlign: "right" }}>Mean score</th>
            </tr>
          </thead>
          <tbody>
            {rollup.map((row) => (
              <tr key={row.ticker}>
                <td style={ROLLUP_TD}>
                  <button
                    type="button"
                    onClick={() => onTicker(row.ticker)}
                    style={{ ...CHIP_BUTTON, fontWeight: 600 }}
                    title={`Open the description for ${row.ticker}`}
                  >
                    {row.ticker}
                  </button>
                </td>
                <td style={{ ...ROLLUP_TD, textAlign: "right" }}>{row.notes}</td>
                <td style={{ ...ROLLUP_TD, textAlign: "right" }}>
                  {`${row.userBullish} / ${row.userNeutral} / ${row.userBearish} / ${row.userUnset}`}
                </td>
                <td style={{ ...ROLLUP_TD, textAlign: "right" }}>
                  {`${row.machinePositive} / ${row.machineNeutral} / ${row.machineNegative} / ${row.machineUnscored}`}
                </td>
                <td style={{ ...ROLLUP_TD, textAlign: "right" }}>
                  {row.machineScore === null
                    ? "not scored"
                    : `${row.machineScore >= 0 ? "+" : "−"}${Math.abs(row.machineScore).toFixed(2)}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function categoryButton(active: boolean) {
  return {
    display: "flex",
    justifyContent: "space-between",
    gap: 8,
    width: "100%",
    textAlign: "left",
    background: active ? "var(--surface-2)" : "transparent",
    color: "var(--text-primary)",
    border: "1px solid transparent",
    borderLeft: active ? "2px solid var(--accent)" : "2px solid transparent",
    borderRadius: 4,
    padding: "4px 6px",
    cursor: "pointer",
    font: "inherit",
  } as const;
}

export default NOTEPane;
