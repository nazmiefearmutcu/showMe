/**
 * WATCH — Bloomberg-grade live watchlist with inline sparklines.
 *
 * Each row is a dense quote line: symbol (accent link), tag, last (tabular),
 * delta chip, sparkline, age, stream pill, source, remove. Top KPI strip
 * surfaces #symbols / median Δ% / advancers / decliners.
 *
 * S02 — quote+stream lifecycle now lives in `lib/market-data`. WATCH no longer
 * owns bespoke polling, WebSocket subscription, or per-symbol state shapes.
 * It consumes `useLiveQuotes(symbols)`, which preserves last-good snapshots
 * across refreshes, exposes `connecting / live / stale / reconnecting /
 * offline / error` transport states, and tears sockets/timers down cleanly on
 * symbol change. Sparkline fetch stays local — S03 owns the chart contract.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DataGrid,
  type DataGridColumn,
  DeltaChip,
  Empty,
  FlashValue,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  Sparkline,
  StatCard,
} from "@/design-system";
import {
  MAX_SYMBOLS_PER_WATCHLIST,
  MAX_WATCHLISTS,
  addSymbol,
  addSymbolToList,
  createWatchlist,
  deleteWatchlist,
  importSymbolsToList,
  isValidWatchSymbol,
  listWatchlists,
  loadWatchlist,
  loadWatchlistStore,
  moveWatchlist,
  normalizeWatchSymbol,
  removeSymbol,
  removeSymbolFromList,
  renameWatchlist,
  setActiveWatchlist,
  type WatchlistRow,
  type WatchlistSummary,
} from "@/lib/watchlist";
import { exportWatchlistCsv, parseWatchlistCsv } from "@/lib/watchlist-csv";
import { symbolSuggestions } from "@/lib/symbol-suggest";
import { createListFromBasketPreset, loadBasketPresets, type BasketPreset } from "@/lib/basket-presets";
import { usePersistentOption } from "./function-control-state";
import "./WATCH.lists.css";
import { useLiveQuotes, type TransportState } from "@/lib/market-data";
import { sidecarFetch } from "@/lib/sidecar";
import { inferAssetClassName } from "@/lib/symbols";
import { useAppStore } from "@/lib/store";
import { isInTauri } from "@/lib/tauri";
import { useWorkspace } from "@/lib/workspace";
import { navigate } from "@/lib/router";
import { openBacktestWith } from "@/lib/backtest-handoff";
import { createDebouncedWriter } from "@/lib/debounced-writer";
import {
  createGridLayoutSaver,
  EMPTY_GRID_LAYOUT,
  fullColumnOrder,
  moveKey,
  readGridLayout,
  resolveMovableOrder,
  writeGridLayout,
  type GridLayout,
} from "@/lib/grid-layout";
import { ColumnOrderMenu, type ColumnMenuItem } from "./column-order-menu";
import { SymbolRowMenu } from "./symbol-row-menu";
import {
  formatCompactNumber,
  formatCurrency,
  formatMissing,
  formatPercent,
  formatPrice,
} from "@/lib/format";
import {
  formatTime as formatTzTime,
  readTimezone as readTzId,
  timezoneOffsetLabel as tzOffset,
} from "@/lib/timezone";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";

interface SparkPoint {
  time: string;
  value: number;
}

/** Default cadence used when no refresh choice is stored. */
const REFRESH_MS = 30_000;
/** Refresh cadences offered in the header (seconds). Default is 30 s. */
const REFRESH_CHOICES = ["5", "15", "30", "60", "300"] as const;
type RefreshChoice = (typeof REFRESH_CHOICES)[number];
/** Columns the user may hide per list; symbol and remove are always shown. */
const OPTIONAL_COLUMNS: Array<{ key: string; label: string }> = [
  { key: "name", label: "Name" },
  { key: "open", label: "Open" },
  { key: "high", label: "High" },
  { key: "low", label: "Low" },
  { key: "bid", label: "Bid" },
  { key: "ask", label: "Ask" },
  { key: "label", label: "Tag" },
  { key: "volume", label: "Volume" },
  { key: "notional", label: "Notional" },
  { key: "sparkline", label: "Trend" },
  { key: "fetched_at", label: "Updated" },
  { key: "stream", label: "Stream" },
  { key: "source", label: "Source" },
];
const SORTABLE_COLUMNS = new Set([
  "symbol",
  "name",
  "last",
  "change_pct",
  "open",
  "high",
  "low",
  "bid",
  "ask",
  "volume",
  "notional",
]);
/** Quote fields WATCH reads from the snapshot. Structural, so no direct lib/quotes import. */
interface QuoteDetail {
  source: string;
  volume?: number | null;
  name?: string | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  bid?: number | null;
  ask?: number | null;
}
/**
 * Quote-detail columns that start hidden so the default grid stays calm. They
 * are one click away in the Columns menu. A list with no saved choice gets these.
 */
const DEFAULT_HIDDEN_COLUMNS: readonly string[] = ["name", "open", "high", "low", "bid", "ask"];
const COLUMN_STORE_KEY = "showme.watch.hiddenColumns";
/** Symbol always leads and the actions and remove controls always trail; the middle is user-ordered per list. */
const PINNED_FIRST = ["symbol"];
const PINNED_LAST = ["actions", "remove"];
/** Columns the user can move, in declared order. Only OPTIONAL_COLUMNS can also be hidden. */
const MOVABLE_COLUMNS = [
  "name",
  "last",
  "change_pct",
  "open",
  "high",
  "low",
  "bid",
  "ask",
  "label",
  "volume",
  "notional",
  "sparkline",
  "fetched_at",
  "stream",
  "source",
];
const COLUMN_LABELS: Record<string, string> = {
  name: "Name",
  open: "Open",
  high: "High",
  low: "Low",
  bid: "Bid",
  ask: "Ask",
  label: "Tag",
  last: "Last",
  change_pct: "Δ %",
  volume: "Volume",
  notional: "Notional",
  sparkline: "Trend",
  fetched_at: "Updated",
  stream: "Stream",
  source: "Source",
};
/**
 * Cap the age display with an honest STALE badge while the live transport
 * continues reconnecting and requesting quotes automatically.
 */
const STALE_CAP_MS = 5 * 60_000;

/** Hidden-column map per list id. Storage failures fall back to showing everything. */
function readHiddenColumns(listId: string): string[] {
  if (hiddenWriter.has(listId)) return [...(hiddenWriter.peek(listId) ?? [])];
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(COLUMN_STORE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const value = map[listId];
    if (value === undefined) return [...DEFAULT_HIDDEN_COLUMNS];
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** Persisted sort per list. Default is notional, largest first. */
const SORT_STORE_KEY = "showme.watch.sort";
type WatchSort = { key: string; dir: "ascending" | "descending" | "none" };
const DEFAULT_WATCH_SORT: WatchSort = {
  key: "notional",
  dir: "descending",
};

/** Reads the saved sort for a list. `null` means nothing saved, so the default applies. */
function readWatchSort(listId: string): WatchSort | null {
  // A choice still inside the debounce window is the newest one; null means "default".
  if (sortWriter.has(listId)) return sortWriter.peek(listId) ?? null;
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(SORT_STORE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const value = map[listId] as { key?: unknown; dir?: unknown } | undefined;
    if (!value || typeof value.key !== "string") return null;
    if (value.dir !== "ascending" && value.dir !== "descending" && value.dir !== "none") return null;
    return { key: value.key, dir: value.dir };
  } catch {
    return null;
  }
}

function writeWatchSort(listId: string, sort: WatchSort | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(SORT_STORE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (sort) map[listId] = sort;
    else delete map[listId];
    localStorage.setItem(SORT_STORE_KEY, JSON.stringify(map));
  } catch {
    /* Storage is a convenience; the in-memory sort still applies. */
  }
}

function writeHiddenColumns(listId: string, hidden: string[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(COLUMN_STORE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    map[listId] = hidden;
    localStorage.setItem(COLUMN_STORE_KEY, JSON.stringify(map));
  } catch {
    /* Storage is a convenience; the in-memory choice still applies. */
  }
}

/**
 * Sort and hidden-column choices are written after a short quiet period, like the
 * column layout. The writers are module-level so a pending choice survives a
 * re-render or a list switch inside the window, and page hide flushes them.
 */
const sortWriter = createDebouncedWriter<WatchSort | null>((listId, sort) =>
  writeWatchSort(listId, sort),
);
const hiddenWriter = createDebouncedWriter<string[]>((listId, cols) =>
  writeHiddenColumns(listId, cols),
);
function flushPendingWatchSettings(): void {
  sortWriter.flush();
  hiddenWriter.flush();
}
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushPendingWatchSettings);
}

export function WATCHPane({ code }: FunctionPaneProps) {
  const [rows, setRows] = useState<WatchlistRow[]>([]);
  const [lists, setLists] = useState<WatchlistSummary[]>([]);
  const [activeListId, setActiveListId] = useState<string>("");
  // Hidden columns are read from storage for the active list during render (like the
  // sort), so a list never renders once with every column before its saved choice applies.
  const [hiddenState, setHiddenState] = useState<{ listId: string; cols: string[] }>({
    listId: "",
    cols: [],
  });
  const storedHidden = useMemo(() => readHiddenColumns(activeListId), [activeListId]);
  const hiddenCols =
    activeListId && hiddenState.listId === activeListId ? hiddenState.cols : storedHidden;
  const [gridEpoch, setGridEpoch] = useState(0);
  // Sort is read straight from storage for the active list during render. Keeping
  // it in state would lag one render behind a list switch, and the grid is
  // uncontrolled, so it would keep the previous list's sort.
  const watchSort: WatchSort = (activeListId && readWatchSort(activeListId)) || DEFAULT_WATCH_SORT;
  const [filterText, setFilterText] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const renameCancelled = useRef(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [importNote, setImportNote] = useState<string | null>(null);
  const [basketPresets, setBasketPresets] = useState<BasketPreset[]>([]);
  const [basketPresetState, setBasketPresetState] = useState<"idle" | "loading" | "ready" | "unavailable">("idle");
  const [refreshSeconds, setRefreshSeconds] = usePersistentOption<RefreshChoice>(
    "showme.watch.refreshSeconds",
    REFRESH_CHOICES,
    String(REFRESH_MS / 1000) as RefreshChoice,
  );
  const [autoRefresh, setAutoRefresh] = usePersistentOption<"on" | "off">(
    "showme.watch.autoRefresh",
    ["on", "off"],
    "on",
  );
  const [sparks, setSparks] = useState<Record<string, SparkPoint[]>>({});
  const [draft, setDraft] = useState("");
  const [suggestIndex, setSuggestIndex] = useState(-1);
  const [lastRemoved, setLastRemoved] = useState<{ row: WatchlistRow; listId: string } | null>(
    null,
  );
  // Column widths and order for the active list. The stored layout is read once
  // per list; edits live in `layoutState` (tagged with its list) until the
  // debounced saver writes them, so a list switch never shows another list's widths.
  const [layoutState, setLayoutState] = useState<GridLayout & { listId: string }>({
    ...EMPTY_GRID_LAYOUT,
    listId: "",
  });
  const layoutSaver = useState(createGridLayoutSaver)[0];
  const [rowMenu, setRowMenu] = useState<{
    symbol: string;
    anchor: { x: number; y: number };
  } | null>(null);
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  const sidecarStatus = useAppStore((s) => s.sidecarStatus);
  const sidecarReady = !isInTauri() || sidecarStatus === "healthy";
  const pollMs = Number(refreshSeconds) * 1000;
  const paused = autoRefresh === "off";

  const watchedSymbols = useMemo(() => rows.map((r) => r.symbol), [rows]);
  const quotes = useLiveQuotes(watchedSymbols, {
    enabled: sidecarReady && !paused,
    pollMs,
  });

  const busy = useMemo(
    () => Object.values(quotes).some((v) => v.loading || v.refreshing),
    [quotes],
  );
  const quoteErrorCount = useMemo(
    () => Object.values(quotes).filter((v) => Boolean(v.error) && v.price == null).length,
    [quotes],
  );
  const liveStreamCount = useMemo(
    () =>
      Object.values(quotes).filter(
        // QA-2026-05-24 (A12): align header/footer counters with the per-row
        // pill rule — only count rows with both a live transport AND a price
        // payload. Otherwise KPI says "LIVE · 1" while every row reads idle.
        (v) => v.transportState === "live" && !v.error && v.price != null,
      ).length,
    [quotes],
  );

  /* Typeahead: the local symbol catalog (no network). Current list members
     are offered first so re-adding is one keystroke away. */
  const suggestions = useMemo(
    () =>
      draft.trim()
        ? symbolSuggestions(draft, undefined, rows.map((r) => r.symbol)).slice(0, 8)
        : [],
    [draft, rows],
  );
  const visibleRows = useMemo(() => {
    const needle = filterText.trim().toUpperCase();
    if (!needle) return rows;
    return rows.filter(
      (r) => r.symbol.includes(needle) || (r.label ?? "").toUpperCase().includes(needle),
    );
  }, [rows, filterText]);

  const summary = useMemo(() => {
    const changes: number[] = [];
    let advancers = 0;
    let decliners = 0;
    let unchanged = 0;
    let completed = 0;
    for (const r of rows) {
      const view = quotes[r.symbol];
      // QA-2026-05-23: median was computed mid-flight, so the UI flashed
      // "MEDIAN Δ% -3.28% (1 SAMPLED)" before the other 6 fetches resolved.
      // Treat a row as completed only once its first fetch has settled.
      const settled = Boolean(view && !view.loading && (view.snapshot || view.lastTick || view.error));
      if (settled) completed += 1;
      if (!view) continue;
      const c = view.changePct;
      if (c == null || !Number.isFinite(c)) continue;
      changes.push(c);
      if (c > 0) advancers += 1;
      else if (c < 0) decliners += 1;
      else unchanged += 1;
    }
    const total = rows.length;
    const allCompleted = total > 0 && completed === total;
    const sorted = [...changes].sort((a, b) => a - b);
    const median =
      !allCompleted
        ? null
        : sorted.length === 0
          ? null
          : sorted.length % 2 === 1
            ? sorted[Math.floor(sorted.length / 2)]
            : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
    return {
      median,
      advancers,
      decliners,
      unchanged,
      sampled: changes.length,
      completed,
      total,
      allCompleted,
    };
  }, [quotes, rows]);

  /** Re-read the active list rows and the list sidebar after any change. */
  const refreshAll = useCallback(async () => {
    const [store, activeRows] = await Promise.all([loadWatchlistStore(), loadWatchlist()]);
    setLists(listWatchlists());
    setActiveListId(store.activeId);
    setRows(activeRows);
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Saved widths and order for the active list (read once per list change).
  const storedLayout = useMemo(() => readGridLayout(activeListId), [activeListId]);
  const layout: GridLayout =
    activeListId && layoutState.listId === activeListId ? layoutState : storedLayout;
  const movableOrder = useMemo(
    () => resolveMovableOrder(MOVABLE_COLUMNS, layout.order),
    [layout.order],
  );
  // Debounced write of the layout for the list being edited. The guard keeps a
  // list switch from writing the previous list's widths under the new id.
  useEffect(() => {
    if (!activeListId || layoutState.listId !== activeListId) return;
    layoutSaver.queue(activeListId, { widths: layoutState.widths, order: layoutState.order });
  }, [activeListId, layoutState, layoutSaver]);
  // A pending drag is written when the pane unmounts, so a quick remount keeps it.
  useEffect(() => () => layoutSaver.flush(), [layoutSaver]);
  // Pending sort and hide choices are written when the pane unmounts too.
  useEffect(() => () => flushPendingWatchSettings(), []);

  // Sparkline fetch — small historical preview, intentionally separate from
  // the live quote layer. S03 will fold this into the chart-series contract.
  useEffect(() => {
    if (rows.length === 0 || !sidecarReady) return;
    let cancelled = false;
    void (async () => {
      const results = await Promise.all(
        rows.map(async (r) => {
          try {
            return [r.symbol, await fetchSparkline(r.symbol)] as const;
          } catch {
            return [r.symbol, [] as SparkPoint[]] as const;
          }
        }),
      );
      if (cancelled) return;
      setSparks((prev) => {
        const next: Record<string, SparkPoint[]> = { ...prev };
        for (const [symbol, points] of results) {
          if (points.length >= 2) next[symbol] = points;
        }
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [rows, sidecarReady]);

  // Round 24 HIGH 10 — local in-flight guard on the composer. Enter-spam
  // (or a hardware double-click) used to fire two addSymbol calls before
  // the first completed; the underlying storage layer (lib/watchlist.ts)
  // already serializes the write, but the UI state would briefly show two
  // pending rows which broke the row-key invariant in DataGrid.
  const [addingSymbol, setAddingSymbol] = useState(false);
  const onAdd = async () => {
    if (addingSymbol) return;
    const sym = normalizeWatchSymbol(draft);
    if (!sym) return;
    // Same ticker rule as CSV import, so a typo cannot reach storage or export.
    if (!isValidWatchSymbol(sym)) {
      setImportNote(`"${draft.trim()}" is not a valid ticker. Use letters, digits and . - = ^ : / (max 20).`);
      return;
    }
    setAddingSymbol(true);
    try {
      setRows(await addSymbol(sym));
      setDraft("");
      setLastRemoved(null);
      setImportNote(null);
    } finally {
      setAddingSymbol(false);
    }
  };

  const onRemove = useCallback(async (sym: string) => {
    const row = rows.find((r) => r.symbol === sym) ?? { symbol: sym };
    setRows(await removeSymbol(sym));
    // Remember the list the row came from so Undo restores it there, even if
    // the user switched lists in the meantime.
    setLastRemoved({ row, listId: activeListId });
    setSparks((p) => {
      const { [sym]: _gone, ...rest } = p;
      void _gone;
      return rest;
    });
  }, [rows, activeListId]);

  const onUndoRemove = async () => {
    if (!lastRemoved) return;
    const { row, listId } = lastRemoved;
    setLastRemoved(null);
    await addSymbolToList(listId, row.symbol, row.label);
    await refreshAll();
  };

  /* List sidebar + CSV handlers. Every action is a plain click or key press:
     nothing opens a modal, and delete needs a second, visible confirm. */
  useEffect(() => {
    setLists(listWatchlists());
  }, [rows]);

  const selectList = async (id: string) => {
    if (id === activeListId) return;
    await setActiveWatchlist(id);
    setFilterText("");
    setPendingDeleteId(null);
    setImportNote(null);
    await refreshAll();
  };

  /** Basket presets load the first time the menu is opened; the catalogue carries no quotes. */
  const ensureBasketPresets = () => {
    if (basketPresetState === "loading" || basketPresetState === "ready") return;
    setBasketPresetState("loading");
    loadBasketPresets()
      .then((presets) => {
        setBasketPresets(presets);
        setBasketPresetState(presets.length > 0 ? "ready" : "unavailable");
      })
      .catch(() => setBasketPresetState("unavailable"));
  };

  const onPickBasketPreset = async (basket: string) => {
    const preset = basketPresets.find((p) => p.basket === basket);
    if (!preset) return;
    const outcome = await createListFromBasketPreset(preset);
    if (!outcome.group) {
      setImportNote(`Could not create a list: the list limit is reached.`);
      return;
    }
    const added = outcome.import?.added.length ?? 0;
    const duplicates = outcome.import?.duplicates.length ?? 0;
    setImportNote(`${preset.label}: ${added} added${duplicates ? `, ${duplicates} already present` : ""}. Quotes stream once the list is open.`);
    await refreshAll();
  };

  const onCreateList = async () => {
    const created = await createWatchlist(`New list ${lists.length + 1}`);
    if (!created) return;
    await setActiveWatchlist(created.id);
    await refreshAll();
    renameCancelled.current = false;
    setRenamingId(created.id);
    setRenameDraft(created.name);
  };

  const commitRename = async () => {
    const id = renamingId;
    const name = renameDraft.trim();
    setRenamingId(null);
    if (renameCancelled.current) {
      renameCancelled.current = false;
      return;
    }
    if (!id || !name) return;
    await renameWatchlist(id, name);
    await refreshAll();
  };

  const onDeleteList = async (id: string) => {
    if (pendingDeleteId !== id) {
      setPendingDeleteId(id);
      return;
    }
    setPendingDeleteId(null);
    await deleteWatchlist(id);
    await refreshAll();
  };

  const onMoveList = async (index: number, delta: number) => {
    await moveWatchlist(index, index + delta);
    setLists(listWatchlists());
  };

  /** Restore the default columns, order, widths and sort for the active list. */
  const onResetLayout = () => {
    setHiddenState({ listId: activeListId, cols: [...DEFAULT_HIDDEN_COLUMNS] });
    hiddenWriter.cancel(activeListId);
    sortWriter.cancel(activeListId);
    writeHiddenColumns(activeListId, [...DEFAULT_HIDDEN_COLUMNS]);
    writeWatchSort(activeListId, null);
    layoutSaver.cancel();
    writeGridLayout(activeListId, EMPTY_GRID_LAYOUT);
    setLayoutState({ ...EMPTY_GRID_LAYOUT, listId: activeListId });
    setGridEpoch((n) => n + 1);
  };

  /** Column resize: a drag step or a reset (width null). Writes go through the debounced saver. */
  const onColumnWidthChange = useCallback(
    (key: string, width: number | null) => {
      setLayoutState((prev) => {
        const base = prev.listId === activeListId ? prev : { ...storedLayout, listId: activeListId };
        const widths = { ...base.widths };
        if (width == null) delete widths[key];
        else widths[key] = width;
        return { listId: activeListId, widths, order: base.order };
      });
    },
    [activeListId, storedLayout],
  );

  const onMoveColumn = (key: string, delta: -1 | 1) => {
    const nextOrder = moveKey(movableOrder, key, delta);
    setLayoutState((prev) => {
      const base = prev.listId === activeListId ? prev : { ...storedLayout, listId: activeListId };
      return { listId: activeListId, widths: base.widths, order: nextOrder };
    });
  };

  const onToggleColumn = (key: string) => {
    const next = hiddenCols.includes(key)
      ? hiddenCols.filter((k) => k !== key)
      : [...hiddenCols, key];
    setHiddenState({ listId: activeListId, cols: next });
    hiddenWriter.queue(activeListId, next);
  };

  const onImportFile = async (file: File | undefined) => {
    if (!file || !activeListId) return;
    try {
      const symbols = parseWatchlistCsv(await file.text());
      const result = await importSymbolsToList(activeListId, symbols);
      const parts = [`Added ${result.added.length}`];
      if (result.duplicates.length) parts.push(`${result.duplicates.length} already present`);
      if (result.invalid.length) parts.push(`${result.invalid.length} invalid: ${result.invalid.slice(0, 5).join(", ")}`);
      if (result.limited.length) parts.push(`${result.limited.length} not added (list full at ${MAX_SYMBOLS_PER_WATCHLIST})`);
      setImportNote(parts.join(" · "));
      await refreshAll();
    } catch {
      setImportNote("Import failed: the file could not be read.");
    }
  };

  const activeListName = lists.find((l) => l.active)?.name ?? "Watchlist";

  const cols = useMemo<DataGridColumn<WatchlistRow>[]>(
    () => [
      {
        key: "symbol",
        header: "Symbol",
        width: 110,
        render: (r) => (
          <button
            type="button"
            onClick={() => {
              setFocusedTarget("DES", r.symbol);
              navigate(`/symbol/${r.symbol}/DES`);
            }}
            className="u-symbol-link"
          >
            {r.symbol}
          </button>
        ),
      },
      {
        key: "name",
        header: "Name",
        width: 170,
        render: (r) => {
          const view = quotes[r.symbol];
          const name = view?.snapshot?.name;
          if (name) {
            return (
              <span
                className="u-text-secondary"
                title={name}
                style={{ display: "inline-block", maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", verticalAlign: "bottom" }}
              >
                {name}
              </span>
            );
          }
          return quoteFieldCell(view?.snapshot, "name", "Name");
        },
      },
      {
        key: "label",
        header: "Tag",
        width: 90,
        /* Owner 2026-09-16: the column sat empty ("—") for every row that
           the user had not labelled manually. When no custom label exists,
           derive a deterministic class tag from the symbol shape so the
           column always reads. */
        render: (r) => {
          const tag = r.label || symbolTag(r.symbol);
          return (
            <Pill tone="muted" variant="soft" withDot={false}>
              {tag}
            </Pill>
          );
        },
      },
      {
        key: "last",
        header: "Last",
        numeric: true,
        width: 110,
        render: (r) => {
          const view = quotes[r.symbol];
          if (!view) return <span className="u-text-mute">—</span>;
          if (view.error && view.price == null)
            return <span className="u-text-negative">err</span>;
          if (view.price == null)
            return <span className="u-text-mute">{formatMissing}</span>;
          const tone = (view.changePct ?? 0) >= 0 ? "positive" : "negative";
          // Row-level DOM stability is guaranteed by rowKey={(r)=>r.symbol} on
          // the DataGrid (a per-tick React key here would force a remount and
          // flicker the column). FlashValue keeps the SAME node across ticks
          // and paints the shared themed pulse (.flash-pos/.flash-neg) on it,
          // so the cell flashes on each price update without jitter. Tone
          // drives the red/green color via className.
          return (
            <FlashValue
              value={view.price}
              className={`${liveCellClass(tone)} terminal-grid-numeric`}
            >
              {formatPrice(view.price)}
            </FlashValue>
          );
        },
      },
      {
        key: "change_pct",
        header: "Δ %",
        numeric: true,
        width: 96,
        render: (r) => {
          const c = quotes[r.symbol]?.changePct;
          if (c == null || !Number.isFinite(c))
            return <span className="u-text-mute">{formatMissing}</span>;
          // Row identity is anchored by rowKey={(r)=>r.symbol} on the DataGrid;
          // <FlashValue> pulses the themed class on the stable node keyed on
          // the changePct value so the chip flashes per tick without a
          // remount. children render the DeltaChip unchanged.
          return (
            <FlashValue value={c} className="terminal-grid-numeric">
              <DeltaChip value={c} format="percent" fractionDigits={2} />
            </FlashValue>
          );
        },
      },
      {
        key: "open",
        header: "Open",
        numeric: true,
        width: 92,
        render: (r) => quoteFieldCell(quotes[r.symbol]?.snapshot, "open", "Open"),
      },
      {
        key: "high",
        header: "High",
        numeric: true,
        width: 92,
        render: (r) => quoteFieldCell(quotes[r.symbol]?.snapshot, "high", "High"),
      },
      {
        key: "low",
        header: "Low",
        numeric: true,
        width: 92,
        render: (r) => quoteFieldCell(quotes[r.symbol]?.snapshot, "low", "Low"),
      },
      {
        key: "bid",
        header: "Bid",
        numeric: true,
        width: 92,
        render: (r) => quoteFieldCell(quotes[r.symbol]?.snapshot, "bid", "Bid"),
      },
      {
        key: "ask",
        header: "Ask",
        numeric: true,
        width: 92,
        render: (r) => quoteFieldCell(quotes[r.symbol]?.snapshot, "ask", "Ask"),
      },
      {
        key: "volume",
        header: "Volume",
        numeric: true,
        width: 92,
        render: (r) => {
          // Volume lives on the snapshot (lib/quotes QuoteSnapshot.volume).
          // Live ticks also carry volume, but the snapshot is the canonical
          // 24h figure; render honest "—" when the provider omits it.
          const vol = quotes[r.symbol]?.snapshot?.volume;
          return (
            <span className="terminal-grid-numeric u-text-secondary">
              {formatCompactNumber(vol, { fixedDigits: 2 })}
            </span>
          );
        },
      },
      {
        key: "notional",
        header: "Notional",
        numeric: true,
        width: 100,
        render: (r) => {
          const view = quotes[r.symbol];
          const vol = view?.snapshot?.volume;
          const price = view?.price;
          const notional =
            vol != null && Number.isFinite(vol) && price != null && Number.isFinite(price)
              ? vol * price
              : null;
          return (
            <span className="terminal-grid-numeric u-text-secondary">
              {notional == null ? formatMissing : formatCurrency(notional, { compact: true })}
            </span>
          );
        },
      },
      {
        key: "sparkline",
        header: "Trend",
        width: 96,
        render: (r) => {
          const points = sparks[r.symbol] ?? [];
          if (points.length < 2)
            return <span className="u-text-mute">—</span>;
          const c = quotes[r.symbol]?.changePct ?? 0;
          const tone: "positive" | "negative" | "neutral" =
            c > 0 ? "positive" : c < 0 ? "negative" : "neutral";
          return (
            <span key={`${r.symbol}-spark-${sparkMotionKey(points)}`}>
              <Sparkline
                values={points.map((p) => p.value)}
                width={64}
                height={16}
                tone={tone}
              />
            </span>
          );
        },
      },
      {
        key: "fetched_at",
        header: "Updated",
        width: 110,
        render: (r) => {
          const view = quotes[r.symbol];
          if (!view) return <span className="u-text-mute">—</span>;
          if (view.fetchedAt == null)
            return <span className="u-text-mute">—</span>;
          // Cap the displayed age at 5 minutes; the live feed keeps retrying.
          const freshness = view.freshnessMs ?? 0;
          if (freshness >= STALE_CAP_MS) {
            return (
              <span
                className="showme-watch__stale-cap"
                data-testid={`watch-row-stale-${r.symbol}`}
              >
                <Pill tone="warn" variant="soft" withDot={false}>
                  STALE
                </Pill>
              </span>
            );
          }
          return (
            <span className="u-mono-xs u-text-secondary terminal-grid-numeric">
              {formatFreshness(freshness)}
              {view.stale ? " · stale" : ""}
            </span>
          );
        },
      },
      {
        key: "stream",
        header: "Stream",
        width: 92,
        render: (r) => {
          const view = quotes[r.symbol];
          // QA-2026-05-24 (A12): pill was painting "live" for rows whose
          // socket reported `live` but had no price payload yet — the header
          // KPI said "LIVE · 1", footer "ws · 1/7", but every row glowed
          // green. A row is only truly live when transport reports `live`
          // AND we have a price tick to back it up. Otherwise fall through
          // to "snapshot" (snapshot fetch landed) or "idle" (nothing yet).
          let state: TransportState | "error" | "snapshot";
          if (view?.error && view.price == null) {
            state = "error";
          } else if (view?.transportState === "live" && view.price != null) {
            state = "live";
          } else if (view?.price != null) {
            state = "snapshot";
          } else if (view?.transportState === "live") {
            // Transport says live but no price yet — demote to "connecting"
            // so the row stops glowing green ahead of real data.
            state = "connecting";
          } else {
            state = view?.transportState ?? "idle";
          }
          const { tone, label, withDot } = streamPillStyling(state);
          return (
            <span className={`showme-watch__stream showme-watch__stream--${state}`}>
              <Pill tone={tone} variant="soft" withDot={withDot}>
                {label}
              </Pill>
            </span>
          );
        },
      },
      {
        key: "source",
        header: "Source",
        width: 96,
        render: (r) => {
          const view = quotes[r.symbol];
          if (!view) {
            return <span className="u-text-mute u-text-11">—</span>;
          }
          if (view.error && view.price == null) {
            return (
              <span title={view.error} className="u-text-negative u-text-11">
                quote err
              </span>
            );
          }
          return (
            <span
              className="u-text-secondary u-text-11"
              title={view.sourceKind === "tick" ? "live tick overlay" : "snapshot fetch"}
            >
              {view.source ?? "—"}
              {view.sourceKind === "tick" ? " · live" : ""}
            </span>
          );
        },
      },
      {
        key: "actions",
        header: "",
        width: 150,
        render: (r) => (
          <span className="u-inline-flex u-items-center u-gap-4">
            <button
              type="button"
              className="btn btn--ghost u-btn-mini"
              onClick={() => {
                setFocusedTarget("GP", r.symbol);
                navigate(`/symbol/${r.symbol}/GP`);
              }}
              aria-label={`Open ${r.symbol} in chart (GP)`}
            >
              GP
            </button>
            <button
              type="button"
              className="btn btn--ghost u-btn-mini"
              onClick={() => openBacktestWith([r.symbol], "watchlist")}
              aria-label={`Backtest ${r.symbol} (BTFW)`}
            >
              BT
            </button>
            <button
              type="button"
              className="btn btn--ghost u-btn-mini"
              onClick={() => {
                // Clipboard can be denied or absent (insecure context); a failed copy must not reject unhandled.
                void navigator.clipboard?.writeText(r.symbol)?.catch(() => undefined);
              }}
              aria-label={`Copy symbol ${r.symbol}`}
            >
              Copy
            </button>
          </span>
        ),
      },
      {
        key: "remove",
        header: "",
        width: 36,
        render: (r) => (
          <button
            type="button"
            className="btn btn--ghost watch-remove-btn"
            onClick={() => onRemove(r.symbol)}
            title={`Remove ${r.symbol}`}
            aria-label={`Remove ${r.symbol} from watchlist`}
          >
            ✕
          </button>
        ),
      },
    ],
    [quotes, sparks, setFocusedTarget, onRemove],
  );

  const gridColumns = useMemo<DataGridColumn<WatchlistRow>[]>(
    () =>
      cols
        .filter((c) => !hiddenCols.includes(c.key))
        .map((c) => {
          const sortable = SORTABLE_COLUMNS.has(c.key);
          return {
            ...c,
            sortable,
            sortValue: sortable ? (r: WatchlistRow) => sortAccessor(c.key, r, quotes) : undefined,
          };
        }),
    [cols, hiddenCols, quotes],
  );

  // Full column order: symbol first, the movable middle, the actions and remove controls last.
  const fullOrder = useMemo(
    () => fullColumnOrder(PINNED_FIRST, movableOrder, PINNED_LAST),
    [movableOrder],
  );
  const columnMenuItems = useMemo<ColumnMenuItem[]>(
    () =>
      movableOrder.map((key) => ({
        key,
        label: COLUMN_LABELS[key] ?? key,
        hideable: OPTIONAL_COLUMNS.some((c) => c.key === key),
        hidden: hiddenCols.includes(key),
      })),
    [movableOrder, hiddenCols],
  );
  const onRowContextMenu = useCallback(
    (row: WatchlistRow, _index: number, anchor: { x: number; y: number }) =>
      setRowMenu({ symbol: row.symbol, anchor }),
    [],
  );
  const closeRowMenu = useCallback(() => setRowMenu(null), []);

  const utcNow = formatTzTime(new Date()) + " " + tzOffset(readTzId(), new Date());
  const medianTone: "positive" | "negative" | "neutral" =
    summary.median == null
      ? "neutral"
      : summary.median > 0
        ? "positive"
        : summary.median < 0
          ? "negative"
          : "neutral";

  const hasAnyData = rows.length > 0 && Object.values(quotes).some(
    (v) => v.snapshot != null || v.lastTick != null,
  );

  return (
    <div className="showme-watch showme-watch-motion port-pane-host">
      <h2 className="u-sr-only">{code} — Watchlist</h2>
      <Pane>
        <PaneHeader
          code={code}
          title="Watchlist"
          subtitle={`${activeListName} · ${rows.length} symbol(s) · ${paused ? "paused" : `refresh ${pollMs / 1000}s`}`}
          help={
            <div className="fn-help-grid">
              <strong>WATCH · Live watchlist</strong>
              <span className="fn-help-grid__hint">
                Add symbols such as AAPL or BTCUSDT, follow automatic live quotes, open a symbol by clicking it, and remove rows with the x button.
              </span>
              <span className="fn-help-grid__hint-mute">
                Prices come from the canonical market-data layer (snapshot + tick overlay). Provider failures are shown as err instead of template prices.
              </span>
            </div>
          }
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {rows.length} sym
              </Pill>
              <Pill
                tone={liveStreamCount > 0 ? "positive" : "muted"}
                variant="soft"
                withDot={liveStreamCount > 0}
              >
                {liveStreamCount > 0 ? `LIVE · ${liveStreamCount}` : "OFFLINE"}
              </Pill>
              <label className="watch-refresh">
                <span className="u-sr-only">Refresh interval</span>
                <select
                  value={refreshSeconds}
                  onChange={(e) => setRefreshSeconds(e.target.value as RefreshChoice)}
                  aria-label="Refresh interval"
                  className="watch-refresh__select"
                >
                  <option value="5">5 s</option>
                  <option value="15">15 s</option>
                  <option value="30">30 s</option>
                  <option value="60">1 min</option>
                  <option value="300">5 min</option>
                </select>
              </label>
              <button
                type="button"
                className="btn btn--ghost watch-refresh__toggle"
                aria-pressed={!paused}
                onClick={() => setAutoRefresh(paused ? "on" : "off")}
                title={paused ? "Resume automatic quote updates" : "Pause automatic quote updates"}
              >
                {paused ? "Paused" : "Auto"}
              </button>
              <LoadStatePill state={paused ? "idle" : busy ? "loading" : rows.length ? "ok" : "idle"} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div className="watch-workspace">
          <aside className="watch-lists" aria-label="Watchlists">
            <div className="watch-lists__head">
              <span className="u-text-mute">Lists</span>
              <button
                type="button"
                className="btn btn--ghost watch-lists__new"
                onClick={onCreateList}
                disabled={lists.length >= MAX_WATCHLISTS}
              >
                + New
              </button>
              <label className="watch-lists__preset">
                <span className="u-sr-only">Create a list from a regional basket</span>
                <select
                  aria-label="Create a list from a regional basket"
                  className="watch-refresh__select"
                  value=""
                  onFocus={ensureBasketPresets}
                  onPointerDown={ensureBasketPresets}
                  onChange={(e) => { if (e.target.value) void onPickBasketPreset(e.target.value); }}
                  disabled={lists.length >= MAX_WATCHLISTS || basketPresetState === "unavailable"}
                >
                  <option value="">
                    {basketPresetState === "unavailable" ? "Baskets unavailable" : basketPresetState === "loading" ? "Loading baskets…" : "Basket preset…"}
                  </option>
                  {basketPresets.map((p) => (
                    <option key={p.basket} value={p.basket}>{`${p.label} (${p.symbols.length})`}</option>
                  ))}
                </select>
              </label>
            </div>
            <ul className="watch-lists__items">
              {lists.map((l, index) => (
                <li key={l.id} className={l.active ? "watch-lists__item is-active" : "watch-lists__item"}>
                  {renamingId === l.id ? (
                    <input
                      autoFocus
                      aria-label="List name"
                      className="watch-lists__rename"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void commitRename()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void commitRename();
                        if (e.key === "Escape") {
                          // Flag the cancel so a blur that follows cannot commit it.
                          renameCancelled.current = true;
                          setRenamingId(null);
                        }
                      }}
                      maxLength={40}
                    />
                  ) : (
                    <button
                      type="button"
                      className="watch-lists__select"
                      aria-pressed={l.active}
                      onClick={() => void selectList(l.id)}
                    >
                      <span>{l.name}</span>
                      <span className="u-mono-xs u-text-mute">{l.count}</span>
                    </button>
                  )}
                  {l.active && renamingId !== l.id ? (
                    <span className="watch-lists__tools">
                      <button
                        type="button"
                        className="btn btn--ghost"
                        aria-label={`Rename ${l.name}`}
                        onClick={() => {
                          renameCancelled.current = false;
                          setRenamingId(l.id);
                          setRenameDraft(l.name);
                        }}
                      >
                        Rename
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost"
                        aria-label={`Move ${l.name} up`}
                        disabled={index === 0}
                        onClick={() => void onMoveList(index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost"
                        aria-label={`Move ${l.name} down`}
                        disabled={index === lists.length - 1}
                        onClick={() => void onMoveList(index, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost"
                        aria-label={pendingDeleteId === l.id ? `Confirm delete ${l.name}` : `Delete ${l.name}`}
                        disabled={lists.length <= 1}
                        onClick={() => void onDeleteList(l.id)}
                      >
                        {pendingDeleteId === l.id ? "Confirm delete" : "Delete"}
                      </button>
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </aside>
          <div className="watch-main">
          {/* Top KPI strip */}
          {rows.length > 0 ? (
            <div className="watch-kpi-strip">
              <h3 className="u-sr-only">Watchlist KPIs</h3>
              <StatCard
                label="Symbols"
                value={String(rows.length)}
                caption={`AS OF ${utcNow}`}
                tone="neutral"
              />
              <StatCard
                label="Median Δ%"
                value={
                  summary.allCompleted
                    ? formatPercent(summary.median, { signed: true })
                    : "—"
                }
                caption={
                  summary.allCompleted
                    ? `${summary.sampled} sampled`
                    : `computing · ${summary.completed}/${summary.total}`
                }
                tone={summary.allCompleted ? medianTone : "neutral"}
              />
              <StatCard
                label="Advancers"
                value={String(summary.advancers)}
                caption={`${summary.unchanged} flat`}
                tone={summary.advancers > summary.decliners ? "positive" : "neutral"}
              />
              <StatCard
                label="Decliners"
                value={String(summary.decliners)}
                caption={`live · ${liveStreamCount}/${rows.length}`}
                tone={summary.decliners > summary.advancers ? "negative" : "neutral"}
              />
            </div>
          ) : null}

          {/* Composer */}
          <form
            className="showme-watch__composer watch-composer"
            onSubmit={(e) => {
              // Round 24 HIGH 10 — Enter-from-input fires this submit.
              // Inline guard short-circuits before onAdd() so the local
              // `addingSymbol` flag doesn't have to win a React race.
              e.preventDefault();
              if (addingSymbol) return;
              onAdd();
            }}
          >
            <div className="watch-composer__field">
              <input
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setSuggestIndex(-1);
                }}
                onKeyDown={(e) => {
                  if (suggestions.length === 0) return;
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSuggestIndex((i) => (i + 1) % suggestions.length);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSuggestIndex((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
                  } else if (e.key === "Enter" && suggestIndex >= 0) {
                    e.preventDefault();
                    setDraft(suggestions[suggestIndex]);
                    setSuggestIndex(-1);
                  } else if (e.key === "Escape") {
                    setDraft("");
                    setSuggestIndex(-1);
                  }
                }}
                placeholder="add symbol — AAPL, BTCUSDT…"
                className="watch-composer__input"
                aria-label="Add symbol to watchlist"
                aria-autocomplete="list"
                aria-expanded={suggestions.length > 0}
                aria-controls="watch-suggest-list"
                role="combobox"
                disabled={addingSymbol}
              />
              {suggestions.length > 0 ? (
                <ul id="watch-suggest-list" role="listbox" className="watch-suggest" aria-label="Symbol suggestions">
                  {suggestions.map((item, i) => (
                    <li
                      key={item}
                      role="option"
                      aria-selected={i === suggestIndex}
                      className={i === suggestIndex ? "watch-suggest__item is-active" : "watch-suggest__item"}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setDraft(item);
                        setSuggestIndex(-1);
                      }}
                    >
                      {item}
                    </li>
                  ))}
                </ul>
              ) : null}
              {draft.trim() && suggestions.length > 0 ? (
                <span className="u-text-mute u-text-11 watch-suggest__source">
                  suggestions from the local symbol catalog
                </span>
              ) : null}
            </div>
            <button
              type="submit"
              className="btn btn--accent u-btn-26"
              disabled={addingSymbol || !draft.trim()}
            >
              {addingSymbol ? "..." : "Add"}
            </button>
          </form>
          <div className="watch-toolbar" role="toolbar" aria-label="Watchlist tools">
            <input
              type="search"
              className="watch-toolbar__filter"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="filter symbol or tag"
              aria-label="Filter watchlist rows"
            />
            <ColumnOrderMenu
              items={columnMenuItems}
              onToggle={onToggleColumn}
              onMove={onMoveColumn}
            />
            <button type="button" className="btn btn--ghost" onClick={onResetLayout}>
              Reset layout
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={rows.length === 0}
              title="Open BTFW with every symbol in this list staged. BTFW runs one symbol at a time."
              onClick={() => openBacktestWith(rows.map((r) => r.symbol), "watchlist")}
            >
              Open list in BTFW
            </button>
            <label className="btn btn--ghost watch-toolbar__import">
              Import CSV
              <input
                type="file"
                accept=".csv,text/csv,.txt"
                className="u-sr-only"
                aria-label="Import symbols from CSV"
                onChange={(e) => {
                  void onImportFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </label>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={rows.length === 0}
              onClick={() => exportWatchlistCsv(rows, activeListName)}
            >
              Export CSV
            </button>
          </div>
          {importNote ? (
            <p className="watch-toolbar__note u-text-11 u-text-secondary" role="status">
              {importNote}
            </p>
          ) : null}
          {lastRemoved ? (
            <div
              className="showme-watch__undo watch-undo"
              role="alert"
              aria-live="assertive"
            >
              <span>Removed {lastRemoved.row.symbol}</span>
              <button
                type="button"
                className="btn btn--ghost watch-undo__btn"
                onClick={onUndoRemove}
              >
                Undo
              </button>
            </div>
          ) : null}

          {rows.length === 0 ? (
            <Empty title="Empty watchlist" body="Add a symbol above to start." />
          ) : !hasAnyData ? (
            <div role="status" aria-label="Loading watchlist">
              <Skeleton height={120} />
            </div>
          ) : (
            <DataGrid
              className="showme-watch__grid showme-motion-grid"
              columns={gridColumns}
              rows={visibleRows}
              empty={<Empty title="No match" body="No row matches the filter." />}
              rowKey={(r) => r.symbol}
              rowClassName={(r, idx) => {
                const view = quotes[r.symbol];
                const hasError = Boolean(view?.error) && view?.price == null;
                // QA-2026-05-24 (A12): "live" row class also requires price
                // data — keeps row-glow in lockstep with the pill.
                const live = view?.transportState === "live" && view?.price != null;
                return [
                  "showme-motion-grid__row",
                  "showme-row-reveal",
                  `showme-motion-grid__row--${Math.min(idx, 10)}`,
                  hasError ? "showme-motion-grid__row--error" : "",
                  live ? "showme-motion-grid__row--live" : "",
                ].filter(Boolean).join(" ");
              }}
              density="compact"
              key={`${activeListId}:${gridEpoch}`}
              defaultSortKey={watchSort.key}
              defaultSortDir={watchSort.dir}
              onSortChange={(key, dir) => {
                // "none" is kept as an explicit no-sort, so a cleared sort stays cleared after a reload.
                const next: WatchSort = dir === "none" ? { key: "", dir: "none" } : { key, dir };
                sortWriter.queue(activeListId, next);
              }}
              resizable
              columnOrder={fullOrder}
              columnWidths={layout.widths}
              onColumnWidthChange={onColumnWidthChange}
              onRowContextMenu={onRowContextMenu}
            />
          )}
          </div>
          </div>
          {rowMenu ? (
            <SymbolRowMenu
              symbol={rowMenu.symbol}
              anchor={rowMenu.anchor}
              onClose={closeRowMenu}
              onListsChanged={() => void refreshAll()}
              onRemoveFromList={async (listId, sym) => {
                if (listId === activeListId) await onRemove(sym);
                else await removeSymbolFromList(listId, sym);
                await refreshAll();
              }}
            />
          ) : null}
        </PaneBody>
        <PaneFooter>
          <span>{paused ? "polling paused" : `polling quote · ${pollMs / 1000}s`}</span>
          <span>source per row · see Source column</span>
          <span>
            ws · {liveStreamCount}
            /{rows.length} live
          </span>
          {quoteErrorCount > 0 ? <span>errors · {quoteErrorCount}</span> : null}
          <span>{busy ? "refreshing…" : "idle"}</span>
        </PaneFooter>
      </Pane>
    </div>
  );
}

/**
 * Deterministic class tag for watchlist rows without a custom label (owner
 * 2026-09-16: the Tag column looked broken, "—" on every row). Mirrors the
 * desk symbol conventions: crypto quotes pair against a stablecoin, Yahoo
 * FX pairs end in "=X", futures in "=F", indexes start with "^".
 */
function symbolTag(symbol: string): string {
  const s = String(symbol || "").trim().toUpperCase();
  if (!s) return "—";
  if (/(USDT|USDC|BUSD|FDUSD|TUSD)$/.test(s) || /-USD$/.test(s)) return "Crypto";
  if (s.endsWith("=X")) return "FX";
  if (s.endsWith("=F")) return "Commodity";
  if (s.startsWith("^")) return "Index";
  if (s.length === 6 && /^[A-Z]+$/.test(s)) return "FX";
  return "Equity";
}

/** Sort key for a watchlist column; missing values stay null so they sink. */
function sortAccessor(
  key: string,
  row: WatchlistRow,
  quotes: Record<
    string,
    {
      price?: number | null;
      changePct?: number | null;
      snapshot?: QuoteDetail | null;
    }
  >,
): unknown {
  if (key === "symbol") return row.symbol;
  const view = quotes[row.symbol];
  if (key === "last") return view?.price ?? null;
  if (key === "change_pct") return view?.changePct ?? null;
  if (key === "name") return view?.snapshot?.name ?? null;
  if (key === "open" || key === "high" || key === "low" || key === "bid" || key === "ask") {
    const snap = view?.snapshot;
    if (!snap || snap.source === "showme_quote_template") return null;
    return snap[key] ?? null;
  }
  if (key === "volume") return view?.snapshot?.volume ?? null;
  if (key === "notional") {
    const vol = view?.snapshot?.volume;
    const price = view?.price;
    return vol != null && price != null ? vol * price : null;
  }
  return null;
}

/**
 * One quote-detail cell. A value the provider did not return (or a template
 * quote, which is not market data) renders as a dash whose title says why.
 * Nothing is zero-filled.
 */
function quoteFieldCell(
  snapshot: QuoteDetail | null | undefined,
  field: "name" | "open" | "high" | "low" | "bid" | "ask",
  label: string,
) {
  if (!snapshot) {
    return <span className="u-text-mute" title={`${label}: quote not loaded yet`}>{formatMissing}</span>;
  }
  if (snapshot.source === "showme_quote_template") {
    return <span className="u-text-mute" title={`${label}: offline template quote, not market data`}>{formatMissing}</span>;
  }
  const value = snapshot[field];
  if (field === "name") {
    return <span className="u-text-mute" title={`${label}: not returned by ${snapshot.source}`}>{formatMissing}</span>;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return <span className="u-text-mute" title={`${label}: not returned by ${snapshot.source}`}>{formatMissing}</span>;
  }
  return <span className="terminal-grid-numeric u-text-secondary">{formatPrice(value)}</span>;
}

function formatFreshness(ms: number | null): string {
  if (ms == null) return "—";
  if (ms < 1500) return "now";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 3_600_000)}h`;
}

function streamPillStyling(state: TransportState | "error" | "snapshot"): {
  tone: "positive" | "negative" | "muted" | "warn" | "accent";
  label: string;
  withDot: boolean;
} {
  switch (state) {
    case "live":
      return { tone: "positive", label: "live", withDot: true };
    case "snapshot":
      // Snapshot fetched but no live tick yet — neutral, not green.
      return { tone: "muted", label: "snapshot", withDot: false };
    case "stale":
      return { tone: "warn", label: "stale", withDot: false };
    case "reconnecting":
      return { tone: "warn", label: "retry", withDot: false };
    case "connecting":
      return { tone: "warn", label: "connecting", withDot: false };
    case "offline":
      return { tone: "muted", label: "offline", withDot: false };
    case "error":
      return { tone: "negative", label: "error", withDot: false };
    case "idle":
    default:
      return { tone: "muted", label: "idle", withDot: false };
  }
}

async function fetchSparkline(symbol: string): Promise<SparkPoint[]> {
  const qs = new URLSearchParams({
    symbol,
    asset_class: inferAssetClassName(symbol),
    days: "45",
    range: "1M",
    interval: "1d",
    bars: "90",
  });
  const payload = await sidecarFetch<{
    data?: {
      ohlcv?: Array<Record<string, unknown>>;
      bars?: Array<Record<string, unknown>>;
      rows?: Array<Record<string, unknown>>;
    };
  }>(`/api/fn/GP?${qs.toString()}`);
  const rows = payload.data?.ohlcv ?? payload.data?.bars ?? payload.data?.rows ?? [];
  return rows
    .map((row) => {
      const rawValue = row.close ?? row.value ?? row.price;
      const value = typeof rawValue === "number" ? rawValue : Number(rawValue);
      const rawTime = row.date ?? row.time ?? row.ts;
      const time = typeof rawTime === "string" ? rawTime.slice(0, 10) : "";
      return Number.isFinite(value) && time ? { time, value } : null;
    })
    .filter((point): point is SparkPoint => Boolean(point))
    .slice(-36);
}

function sparkMotionKey(points: SparkPoint[]): string {
  const last = points[points.length - 1];
  return last ? `${points.length}-${last.time}-${last.value}` : "empty";
}

/**
 * Tone class set for the live "Last" cell. Deliberately does NOT carry the
 * legacy `showme-live-value` pulse animation class: the themed flash comes
 * from `FlashValue`'s `.flash-pos` / `.flash-neg` (single animation source,
 * one shared keyframe pair), while these classes keep the per-row red/green
 * color and compact metrics.
 */
function liveCellClass(tone: "positive" | "negative", compact = false): string {
  return [
    "showme-live-cell",
    compact ? "showme-live-value--compact" : "",
    `showme-live-value--${tone}`,
    `showme-live-cell--${tone === "positive" ? "up" : "down"}`,
  ].filter(Boolean).join(" ");
}
