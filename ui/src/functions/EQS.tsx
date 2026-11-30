/**
 * EQS — Equity screener.
 *
 * Bloomberg-grade redesign: saved-screen presets, criteria filter chips,
 * KPI summary strip (matched count / median delta / source count) and a
 * dense factor-screening table with mini sparklines + delta chips.
 *
 * The ShowMe EQS function takes a DSL string + optional universe/limit and
 * returns a list of matching tickers with their evaluated metrics.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  Card,
  CardBody,
  CardHeader,
  CommandTile,
  DataGrid,
  type DataGridColumn,
  DeltaChip,
  Empty,
  Field,
  FieldRow,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
} from "@/design-system";
import { downloadGridCsv, gridCsvFilename } from "@/design-system/grid-csv";
import {
  runFunction,
  FunctionCallError,
  type FunctionCallResult,
} from "@/lib/functions";
import { formatPercent } from "@/lib/format";
import { isText, usePaneState } from "@/lib/workspace";
import { navigate } from "@/lib/router";
import { openBacktestWith } from "@/lib/backtest-handoff";
import { useDailyTrends } from "@/lib/useDailyTrend";
import {
  addSymbol,
  addSymbolToList,
  isWatched,
  normalizeWatchSymbol,
  useWatchlistStore,
  MAX_SYMBOLS_PER_WATCHLIST,
} from "@/lib/watchlist";
import {
  DEFAULT_EQS_SORT,
  EQS_SORT_OPTIONS,
  compileCriteria,
  newCriterion,
  readFacetCoverage,
  readFacets,
  type Criterion,
} from "@/lib/screener/criteria";
import { freshnessClause, readFreshness } from "@/lib/screener/freshness";
import { nextSelection } from "@/lib/screener/selection";
import {
  findSavedScreen,
  matchDelta,
  normalizeScreenName,
  readSavedScreens,
  recordScreenRun,
  removeSavedScreen,
  upsertSavedScreen,
  writeSavedScreens,
  type SavedScreen,
} from "@/lib/screener/saved-screens";
import {
  buildScreenerCsv,
  filterRows,
  numericKeys,
  paginate,
  sortRows,
  type SortDirection,
} from "@/lib/screener/results";
import { EQSCriteriaBuilder } from "./EQS.builder";
import {
  FunctionControlGroup,
  LoadStatePill,
  RowLimitControl,
} from "./function-controls";
import {
  ROW_LIMITS,
  type RowLimit,
  usePersistentOption,
} from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { ScreenerTrendCell } from "./ScreenerTrendCell";
import sp500Data from "@/data/sp500.json";

const SAMPLES = [
  'sector = "Technology" AND marketCap > 50000000000',
  "pe < 35 AND beta < 1.3",
  'country = "US" AND marketCap > 100000000000',
];

const PRESET_SCREENS: Array<{
  code: string;
  description: string;
  query: string;
  universe?: string;
}> = [
  { code: "TECH-LG", description: "Tech mega-caps", query: 'sector = "Technology" AND marketCap > 50000000000' },
  { code: "VAL-LBT", description: "Low PE, low beta", query: "pe < 35 AND beta < 1.3" },
  { code: "US-MEGA", description: "US mega-caps", query: 'country = "US" AND marketCap > 100000000000' },
  { code: "DIV-Y", description: "High-yield dividends", query: "dividendYield > 0.04 AND marketCap > 10000000000" },
];

const NUMERIC_LIKE_KEYS = new Set([
  "change",
  "change_pct",
  "changePercent",
  "change_percent",
  "delta",
  "return",
  "returnPercent",
]);

const PERCENT_LIKE_KEYS = new Set([
  "change_pct",
  "changePercent",
  "change_percent",
  "returnPercent",
  "yield",
  "growth",
]);

/**
 * UI-6: decimal fractions (0.0123 = 1.23%), per the EQS/DES backend contract
 * (`rows[].dividend_yield` is unit "ratio"). Rendered through fromFraction so
 * they are not shown as a bare decimal or as 0.01%.
 */
const FRACTION_PERCENT_KEYS = new Set(["dividend_yield", "dividendYield"]);

/**
 * Sparklines were removed on purpose: the screener payload has no history
 * series, so any drawn trend would be invented. KPI tiles show real values only.
 */

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmtCompact(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return v.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

export function EQSPane({ code }: FunctionPaneProps) {
  const [query, setQuery] = useState(SAMPLES[0]);
  const [limit, setLimit] = usePersistentOption<RowLimit>(
    "showme.eqs-limit",
    ROW_LIMITS,
    50,
  );
  const [universe, setUniverse] = useState("SP500");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<FunctionCallResult<unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [criteria, setCriteria] = useState<Criterion[]>([]);
  const [builderOpen, setBuilderOpen] = useState(true);
  const [savedScreens, setSavedScreens] = useState<SavedScreen[]>(() => readSavedScreens());
  const [activeScreen, setActiveScreen] = useState<string | null>(null);
  // Backend sort (`sort_by`): decides which rows the row limit keeps. Persisted per user.
  const [sortBy, setSortBy] = usePersistentOption<string>(
    "showme.eqs.sortBy",
    EQS_SORT_OPTIONS.map((o) => o.key),
    DEFAULT_EQS_SORT,
  );
  const [saveName, setSaveName] = useState("");
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [pendingReplace, setPendingReplace] = useState<string | null>(null);
  const [filterText, setFilterText] = usePaneState<string>("filter-text", "", isText);
  const [sortKey, setSortKey] = useState<string>("");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [pageSize, setPageSize] = useState<number>(25);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // The last row clicked on the checkbox column; a Shift click selects the run from here.
  const anchorRef = useRef<string | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const watchStore = useWatchlistStore();
  const [targetListId, setTargetListId] = useState<string>("");
  const [resultDsl, setResultDsl] = useState<string>("");

  // TS-LINT-04 P1: cancel any in-flight EQS request on unmount.
  useEffect(() => () => abortRef.current?.abort(), []);

  const persistScreens = (next: SavedScreen[]) => {
    setSavedScreens(next);
    writeSavedScreens(next);
  };

  const run = async (override?: {
    query: string;
    universe: string;
    screen: string | null;
    sortBy?: string;
  }) => {
    const q = override ? override.query : query;
    const u = override ? override.universe : universe;
    const screen = override ? override.screen : activeScreen;
    const sort = override?.sortBy ?? sortBy;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setError(null);
    setResult(null);
    setRunId(null);
    setElapsed(null);
    setSelected(new Set());
    anchorRef.current = null;
    setActionStatus(null);
    setPage(1);
    try {
      const parsedUniverse = parseUniverse(u);
      const res = await runFunction<unknown>(code, {
        params: {
          query: q,
          limit,
          sort_by: sort,
          // Session 16 BugHunt: without `live_screen` (or `deep`) the
          // backend short-circuits to `_screen_template_rows` and serves
          // five hard-coded sample rows. The dedicated EQS pane must run
          // the live yfinance-backed screener — match the generic
          // FunctionStub which already sets `live: true`.
          live_screen: true,
          ...(parsedUniverse ? { universe: parsedUniverse } : {}),
        },
        signal: controller.signal,
      });
      setResult(res);
      setElapsed(res.elapsed_ms);
      const now = new Date().toISOString();
      setFetchedAt(now);
      // The run id is minted by the backend (metadata.run_id) so an export can
      // be traced to the server run. No client-side id is invented.
      const serverRunId = res.metadata?.run_id;
      setRunId(typeof serverRunId === "string" && serverRunId ? serverRunId : null);
      setResultDsl(q);
      const matchedNow = completedMatchCount(res);
      if (screen && matchedNow != null) {
        // Functional update: the run may finish after other saves or deletes.
        setSavedScreens((prev) => {
          const next = recordScreenRun(prev, screen, matchedNow, now);
          writeSavedScreens(next);
          return next;
        });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const msg =
        err instanceof FunctionCallError
          ? `${err.status}: ${err.body}`
          : err instanceof Error
            ? err.message
            : String(err);
      setError(msg);
    } finally {
      if (!controller.signal.aborted) {
        setRunning(false);
      }
    }
  };

  const rows = useMemo(() => normalizeRows(result?.data), [result?.data]);

  // Client-side view over the rows the backend returned: local text filter,
  // sort, then paging. None of this re-queries the provider.
  const visibleRows = useMemo(
    () => sortRows(filterRows(rows, filterText), sortKey || null, sortDir),
    [rows, filterText, sortKey, sortDir],
  );
  const pageInfo = useMemo(
    () => paginate(visibleRows, page, pageSize),
    [visibleRows, page, pageSize],
  );
  const sortableKeys = useMemo(() => numericKeys(rows), [rows]);

  // Symbols in the order the current page shows them; a Shift click selects the run between two rows.
  const pageOrder = useMemo(
    () =>
      pageInfo.pageRows
        .map((r) => String(r.symbol ?? r.ticker ?? ""))
        .filter((sym) => sym !== ""),
    [pageInfo.pageRows],
  );

  const selectRow = useCallback(
    (symbol: string, shift: boolean) => {
      setSelected((prev) => nextSelection(prev, pageOrder, anchorRef.current, symbol, shift));
      anchorRef.current = symbol;
    },
    [pageOrder],
  );

  const watchLists = watchStore?.lists ?? [];
  const effectiveTargetId =
    watchLists.find((l) => l.id === targetListId)?.id ?? watchStore?.activeId ?? "";

  const addSelectedToWatchlist = async () => {
    const symbols = [...selected];
    const target = watchLists.find((l) => l.id === effectiveTargetId);
    let added = 0;
    let already = 0;
    let full = 0;
    let rejected = 0;
    try {
      for (const s of symbols) {
        // The active list keeps the canonical isWatched check; other lists read their own rows.
        const inTarget =
          target && target.id !== watchStore?.activeId
            ? target.rows.some((r) => r.symbol === s)
            : isWatched(s);
        if (inTarget) {
          already += 1;
        } else if (target && target.rows.length + added >= MAX_SYMBOLS_PER_WATCHLIST) {
          full += 1;
        } else if (!target) {
          await addSymbol(s);
          added += 1;
        } else {
          // addSymbolToList silently ignores invalid symbols and full lists, so count
          // a symbol as added only when the returned store really holds it.
          const next = await addSymbolToList(target.id, s);
          const sym = normalizeWatchSymbol(s);
          const present = next.lists.find((l) => l.id === target.id)?.rows.some((r) => r.symbol === sym) ?? false;
          if (present) added += 1;
          else rejected += 1;
        }
      }
      const listSuffix = watchLists.length > 1 && target ? ` "${target.name}"` : "";
      setActionStatus(
        `Added ${added} to watchlist${listSuffix}${already ? `, ${already} already watched` : ""}${full ? `, ${full} skipped (list full)` : ""}${rejected ? `, ${rejected} not added (invalid symbol or list full)` : ""}.`,
      );
    } catch {
      setActionStatus("Could not update the watchlist. Try again.");
    }
  };

  const copySelectedSymbols = async () => {
    const text = [...selected].join(", ");
    try {
      await navigator.clipboard.writeText(text);
      setActionStatus(`Copied ${selected.size} symbol${selected.size === 1 ? "" : "s"}.`);
    } catch {
      setActionStatus("Clipboard is unavailable in this window.");
    }
  };

  const exportCsv = () => {
    const keys = rows.length ? Object.keys(rows[0]) : [];
    const csv = buildScreenerCsv(visibleRows, keys, {
      dsl: resultDsl,
      universe: typeof result?.metadata?.universe === "string" ? result.metadata.universe : universe,
      sources: result?.sources ?? [],
      dataMode: typeof result?.metadata?.data_mode === "string" ? result.metadata.data_mode : null,
      asOf: fetchedAt ?? new Date().toISOString(),
      matched: result?.metadata?.matched != null ? Number(result.metadata.matched) : null,
      scanned: result?.metadata?.scanned != null ? Number(result.metadata.scanned) : null,
      runId: runId ?? "not-returned-by-server",
    });
    downloadGridCsv(gridCsvFilename("eqs"), csv);
  };

  const saveCurrent = () => {
    const name = normalizeScreenName(saveName);
    if (!name) {
      setSaveMessage("Name the screen before saving.");
      return;
    }
    if (!query.trim()) {
      setSaveMessage("The query is empty, so there is nothing to save.");
      return;
    }
    if (findSavedScreen(savedScreens, name) && pendingReplace !== name) {
      setPendingReplace(name);
      setSaveMessage(`"${name}" already exists. Replace it?`);
      return;
    }
    const { list } = upsertSavedScreen(savedScreens, {
      name,
      dsl: query,
      universe,
      limit,
    });
    persistScreens(list);
    setActiveScreen(name);
    setSaveName("");
    setPendingReplace(null);
    setSaveMessage(`Saved "${name}".`);
  };

  const deleteScreen = (name: string) => {
    persistScreens(removeSavedScreen(savedScreens, name));
    if (activeScreen === name) setActiveScreen(null);
    if (pendingReplace === name) setPendingReplace(null);
  };

  const runSavedScreen = (screen: SavedScreen) => {
    setQuery(screen.dsl);
    setUniverse(screen.universe);
    setActiveScreen(screen.name);
    void run({ query: screen.dsl, universe: screen.universe, screen: screen.name });
  };

  // Backend truth surfaced to the pane (F6):
  //  - `dsl_parse_error` must render the parser error verbatim instead of the
  //    generic "No matches" empty state;
  //  - the universe label must come from the response metadata so the pane
  //    cannot claim SP500 coverage when the MEGA15 stub was actually scanned.
  const payloadRecord = useMemo(
    () => (isRecord(result?.data) ? result.data : null),
    [result?.data],
  );
  const payloadStatus =
    typeof payloadRecord?.status === "string" ? payloadRecord.status : null;
  const parseError =
    typeof payloadRecord?.error === "string" ? payloadRecord.error : null;
  const universeLabel =
    typeof result?.metadata?.universe === "string" &&
    result.metadata.universe.length > 0
      ? result.metadata.universe
      : universe;
  const isModeled = result?.metadata?.template === true;
  // Region / exchange / sector values the last scan reported, for the builder pickers.
  const facets = useMemo(() => readFacets(result?.metadata?.facets), [result?.metadata]);
  const facetCoverage = useMemo(
    () => readFacetCoverage(result?.metadata?.facet_coverage),
    [result?.metadata],
  );
  // Provider as-of and cache age from the backend. Modeled rows have none.
  const freshness = useMemo(() => readFreshness(result?.metadata), [result?.metadata]);
  const freshnessText = isModeled ? "" : freshnessClause(freshness);

  // Derived KPI summaries
  const matchedCount = Number(result?.metadata?.matched ?? rows.length);
  const scannedCount = result?.metadata?.scanned != null ? Number(result.metadata.scanned) : null;
  // Session-17 coverage honesty: the pane chip may hold e.g. 503 symbols while
  // the provider only produced rows for a subset (delisted names). Surface the
  // real universe size next to the scanned count instead of implying full
  // coverage.
  const universeSize =
    result?.metadata?.universe_size != null ? Number(result.metadata.universe_size) : null;
  const partialCoverage =
    scannedCount != null && universeSize != null && universeSize > scannedCount;
  const sources = result?.sources ?? [];

  const changeKey = useMemo(() => {
    if (!rows.length) return null;
    const sample = rows[0];
    return Object.keys(sample).find((k) => NUMERIC_LIKE_KEYS.has(k)) ?? null;
  }, [rows]);

  const medianChange = useMemo(() => {
    if (!changeKey) return null;
    const vals = rows
      .map((r) => r[changeKey])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return median(vals);
  }, [rows, changeKey]);

  const topSector = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) {
      const sector = (r["sector"] ?? r["industry"] ?? r["category"]) as
        | string
        | undefined;
      if (sector) counts.set(sector, (counts.get(sector) ?? 0) + 1);
    }
    let best: [string, number] | null = null;
    counts.forEach((count, sector) => {
      if (!best || count > best[1]) best = [sector, count];
    });
    return best;
  }, [rows]);

  const cols = useMemo<DataGridColumn<Record<string, unknown>>[]>(() => {
    if (!rows.length) return [];
    const sample = rows[0];
    const keys = Object.keys(sample);
    const numericMaxes = new Map<string, number>();
    for (const k of keys) {
      if (typeof sample[k] === "number") {
        let max = 0;
        for (const r of rows) {
          const v = r[k];
          if (typeof v === "number" && Number.isFinite(v)) {
            const a = Math.abs(v);
            if (a > max) max = a;
          }
        }
        numericMaxes.set(k, max);
      }
    }
    return keys.map((key) => ({
      key,
      header: FRACTION_PERCENT_KEYS.has(key) ? `${key} (%)` : key,
      numeric: typeof sample[key] === "number",
      render: (r) => {
        const v = r[key];
        if (key === "symbol" || key === "ticker") {
          // Bundle D / A11Y-01. Double-click hid the affordance from keyboard
          // users and from anyone scanning with a tap interface (touchpad).
          // Single-click navigates; Enter/Space mirrors so the cell is fully
          // keyboard-operable. Title hint updated to match the new behaviour.
          const goDES = () => navigate(`/symbol/${String(v)}/DES`);
          return (
            <button
              type="button"
              onClick={goDES}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  goDES();
                }
              }}
              className="scan-symbol"
              title="Open DES"
            >
              {String(v)}
            </button>
          );
        }
        if (typeof v === "number" && Number.isFinite(v)) {
          if (FRACTION_PERCENT_KEYS.has(key)) {
            return (
              <span className="fa-cell-numeric">
                {formatPercent(v, { fromFraction: true, digits: 2 })}
              </span>
            );
          }
          if (PERCENT_LIKE_KEYS.has(key)) {
            return <DeltaChip value={v} format="percent" fractionDigits={2} />;
          }
          if (NUMERIC_LIKE_KEYS.has(key)) {
            return <DeltaChip value={v} format="raw" fractionDigits={2} />;
          }
          // Volume / dollar volume / market cap → bar fill
          if (
            key === "volume" ||
            key === "marketCap" ||
            key === "market_cap" ||
            key === "dollarVolume" ||
            key === "dollar_volume"
          ) {
            const max = numericMaxes.get(key) ?? 0;
            const ratio = max > 0 ? Math.abs(v) / max : 0;
            return <NumericBar value={fmtCompact(v)} ratio={ratio} />;
          }
          return (
            <span className="fa-cell-numeric">{fmtCompact(v)}</span>
          );
        }
        if (key === "sector" || key === "industry" || key === "category") {
          return v == null ? (
            <span className="u-text-mute">—</span>
          ) : (
            <Pill tone="muted" variant="soft" withDot={false}>
              {String(v)}
            </Pill>
          );
        }
        return v == null ? (
          <span className="u-text-mute">—</span>
        ) : (
          <span className="u-text-secondary">{String(v)}</span>
        );
      },
    }));
  }, [rows]);

  // 30-day daily-close trend for the rows on the current page only (bounded).
  const pageSymbols = useMemo(
    () =>
      pageInfo.pageRows
        .map((r) => String(r.symbol ?? r.ticker ?? ""))
        .filter((sym) => sym !== ""),
    [pageInfo.pageRows],
  );
  const trends = useDailyTrends(pageSymbols, { enabled: pageSymbols.length > 0 });

  const gridCols = useMemo<DataGridColumn<Record<string, unknown>>[]>(() => {
    if (!cols.length) return [];
    const selectCol: DataGridColumn<Record<string, unknown>> = {
      key: "__select",
      header: "Sel",
      sortable: false,
      width: 44,
      align: "center",
      render: (r) => {
        const sym = String(r.symbol ?? r.ticker ?? "");
        if (!sym) return null;
        return (
          <input
            type="checkbox"
            aria-label={`Select ${sym}`}
            checked={selected.has(sym)}
            onChange={(event) =>
              selectRow(sym, Boolean((event.nativeEvent as MouseEvent).shiftKey))
            }
          />
        );
      },
    };
    const openCol: DataGridColumn<Record<string, unknown>> = {
      key: "__open",
      header: "Open",
      sortable: false,
      width: 210,
      render: (r) => {
        const sym = String(r.symbol ?? r.ticker ?? "");
        if (!sym) return null;
        const path = encodeURIComponent(sym);
        return (
          <span style={{ display: "inline-flex", gap: 4 }}>
            <button
              type="button"
              className="btn btn--ghost u-btn-mini"
              aria-label={`Open ${sym} in Equity Research`}
              onClick={() => navigate(`/symbol/${path}/DES`)}
            >
              Research
            </button>
            <button
              type="button"
              className="btn btn--ghost u-btn-mini"
              aria-label={`Open ${sym} news`}
              onClick={() => navigate(`/symbol/${path}/NEWS`)}
            >
              News
            </button>
            <button
              type="button"
              className="btn btn--ghost u-btn-mini"
              aria-label={`Open ${sym} in Paper Trading`}
              onClick={() => navigate(`/symbol/${path}/PAPR`)}
            >
              Trade
            </button>
          </span>
        );
      },
    };
    const trendCol: DataGridColumn<Record<string, unknown>> = {
      key: "__trend30d",
      header: "30d",
      sortable: false,
      width: 88,
      render: (r) => {
        const sym = String(r.symbol ?? r.ticker ?? "");
        return (
          <ScreenerTrendCell
            symbol={sym}
            closes={trends[sym.toUpperCase()]}
            loaded={pageSymbols.length > 0}
          />
        );
      },
    };
    return [selectCol, ...cols, trendCol, openCol];
  }, [cols, selected, trends, pageSymbols.length, selectRow]);

  const activeFilters: Array<{ id: string; label: string; onRemove?: () => void }> = [];
  activeFilters.push({ id: "universe", label: `UNIV · ${universe}` });
  activeFilters.push({ id: "limit", label: `LIMIT · ${limit}` });
  if (query.trim()) {
    activeFilters.push({
      id: "dsl",
      label: `DSL · ${query.length > 36 ? query.slice(0, 36) + "…" : query}`,
    });
  }

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Equity screener"
          subtitle={`Universe · ${universeLabel}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="accent" variant="soft" withDot={false}>
                MATCHED {matchedCount} / {scannedCount ?? "—"}
              </Pill>
              <Pill
                tone={running ? "warn" : result ? "positive" : "muted"}
                variant="soft"
                withDot
              >
                {running ? "RUNNING" : result ? "READY" : "IDLE"}
              </Pill>
              <RowLimitControl
                value={limit}
                onChange={(next) => setLimit(next as RowLimit)}
                disabled={running}
              />
              <LoadStatePill state={running ? "loading" : error ? "error" : result ? "ok" : "idle"} />
              <button
                type="button"
                onClick={() => run()}
                disabled={running || !query.trim()}
                className="btn btn--accent u-btn-24"
                
              >
                {running ? "Running..." : "Run"}
              </button>
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div className="u-flex u-flex-col u-gap-14">
            <Card variant="elev-2">
              <CardHeader
                trailing={
                  <Pill tone="muted" variant="soft" withDot={false}>
                    {savedScreens.length} SAVED
                  </Pill>
                }
              >
                Screens
              </CardHeader>
              <CardBody>
                <div style={presetGridStyle}>
                  {PRESET_SCREENS.map((p) => (
                    <CommandTile
                      key={p.code}
                      code={p.code}
                      description={p.description}
                      active={query === p.query}
                      onClick={() => {
                        setQuery(p.query);
                        setActiveScreen(null);
                        if (p.universe) setUniverse(p.universe);
                      }}
                    />
                  ))}
                </div>
                <div style={savedSectionStyle} data-testid="eqs-saved-section">
                  <span className="scan-field-label">Your screens</span>
                  {savedScreens.length === 0 && (
                    <p className="u-text-mute u-text-10">
                      No saved screens yet. Build a query, name it below and save it.
                    </p>
                  )}
                  {savedScreens.map((s) => {
                    const delta = matchDelta(s);
                    return (
                      <div key={s.name} style={savedRowStyle}>
                        <button
                          type="button"
                          className="btn btn--ghost u-btn-mini"
                          aria-pressed={activeScreen === s.name}
                          onClick={() => runSavedScreen(s)}
                          disabled={running}
                          title={s.dsl}
                        >
                          Run {s.name}
                        </button>
                        <span className="u-text-10 u-text-mute u-mono">
                          {s.last_matched != null ? `last ${s.last_matched} matched` : "not run yet"}
                          {delta != null ? ` · ${delta >= 0 ? "+" : ""}${delta} since previous run` : ""}
                        </span>
                        <span style={{ flex: 1 }} />
                        <button
                          type="button"
                          className="btn btn--ghost u-btn-mini"
                          aria-label={`Delete saved screen ${s.name}`}
                          onClick={() => deleteScreen(s.name)}
                        >
                          Delete
                        </button>
                      </div>
                    );
                  })}
                  <div style={savedRowStyle}>
                    <input
                      type="text"
                      aria-label="Screen name"
                      placeholder="Name this query"
                      value={saveName}
                      maxLength={40}
                      onChange={(e) => {
                        setSaveName(e.target.value);
                        setPendingReplace(null);
                        setSaveMessage(null);
                      }}
                      style={{ ...inputStyle, width: 200, textAlign: "left" }}
                    />
                    <button type="button" className="btn btn--accent u-btn-mini" onClick={saveCurrent}>
                      Save screen
                    </button>
                    {pendingReplace && (
                      <>
                        <button type="button" className="btn btn--accent u-btn-mini" onClick={saveCurrent}>
                          Replace
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost u-btn-mini"
                          onClick={() => {
                            setPendingReplace(null);
                            setSaveMessage(null);
                          }}
                        >
                          Cancel
                        </button>
                      </>
                    )}
                  </div>
                  {saveMessage && (
                    <p className="u-text-mute u-text-10" role="status" aria-live="polite">
                      {saveMessage}
                    </p>
                  )}
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                trailing={
                  <span className="u-inline-flex u-gap-6 u-items-center">
                    <button
                      type="button"
                      className="btn btn--ghost u-btn-mini"
                      onClick={() => {
                        setQuery(SAMPLES[0]);
                        setUniverse("SP500");
                      }}
                    >
                      Reset
                    </button>
                    <button
                      type="button"
                      className="btn btn--accent u-btn-mini"
                      onClick={() => run()}
                      disabled={running || !query.trim()}
                    >
                      Apply
                    </button>
                  </span>
                }
              >
                Filter rail
              </CardHeader>
              <CardBody>
                <div className="u-flex u-flex-col u-gap-12">
                  <div style={filterChipRowStyle}>
                    {activeFilters.map((f) => (
                      <FilterChip key={f.id} label={f.label} onRemove={f.onRemove} />
                    ))}
                  </div>

                  <div>
                    <div style={modeRowStyle} role="group" aria-label="Query mode">
                      <button
                        type="button"
                        className="btn btn--ghost u-btn-mini"
                        aria-pressed={builderOpen}
                        onClick={() => setBuilderOpen(true)}
                      >
                        Visual builder
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost u-btn-mini"
                        aria-pressed={!builderOpen}
                        onClick={() => setBuilderOpen(false)}
                      >
                        DSL only
                      </button>
                    </div>
                    {builderOpen && (
                      <div style={{ marginBottom: 10 }}>
                        <EQSCriteriaBuilder
                          criteria={criteria}
                          facets={facets}
                          facetCoverage={facetCoverage}
                          sortBy={sortBy}
                          onSortByChange={(key) => {
                            setSortBy(key);
                            // The sort is applied by the scan, so a finished scan is re-run in the new order.
                            if (result && !running) {
                              void run({ query, universe, screen: activeScreen, sortBy: key });
                            }
                          }}
                          onChange={setCriteria}
                          onUseDsl={(dsl) => {
                            setQuery(dsl);
                            setActiveScreen(null);
                          }}
                        />
                        {compileCriteria(criteria).issues.length === 0 && criteria.length === 0 && (
                          <button
                            type="button"
                            className="btn btn--ghost u-btn-mini"
                            style={{ marginTop: 6 }}
                            onClick={() => setCriteria([newCriterion({ field: "sector", op: "=" })])}
                          >
                            Start with a sector
                          </button>
                        )}
                      </div>
                    )}
                    <FieldLabel>DSL query</FieldLabel>
                    <textarea
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setActiveScreen(null);
                      }}
                      rows={3}
                      spellCheck={false}
                      style={textareaStyle}
                      aria-label="EQS DSL query"
                    />
                    <div style={sampleRowStyle}>
                      {SAMPLES.map((s) => (
                        <button
                          key={s}
                          type="button"
                          className="btn btn--ghost u-text-10 u-mono"
                          onClick={() => setQuery(s)}
                        >
                          {s.length > 50 ? s.slice(0, 50) + "…" : s}
                        </button>
                      ))}
                    </div>
                  </div>

                  <FieldRow>
                    <Field
                      label="Universe"
                      value={universe}
                      onChange={(e) => setUniverse(e.target.value)}
                      placeholder="SP500"
                    />
                  </FieldRow>
                </div>
              </CardBody>
            </Card>

            {error && <Empty title="Function error" body={error} icon="!" />}
            {running && (
              <Card>
                <CardBody>
                  <div className="u-grid-gap-8">
                    <Skeleton height={56} />
                    <Skeleton height={20} />
                    <Skeleton height={20} width="80%" />
                    <Skeleton height={20} width="64%" />
                  </div>
                </CardBody>
              </Card>
            )}
            {!running && result && (
              <>
                <div style={kpiStripStyle}>
                  <StatCard
                    label="Matched"
                    value={`${matchedCount}`}
                    caption={scannedCount != null ? `OF ${scannedCount} SCANNED` : "PROVIDER"}
                    tone="neutral"
                  />
                  <StatCard
                    label="Median Δ"
                    value={medianChange != null ? `${medianChange >= 0 ? "+" : ""}${medianChange.toFixed(2)}%` : "—"}
                    caption={changeKey ? `FIELD · ${changeKey}` : "NO Δ FIELD"}
                    tone={medianChange == null ? "neutral" : medianChange >= 0 ? "positive" : "negative"}
                  />
                  <StatCard
                    label="Top sector"
                    value={topSector ? topSector[0] : "—"}
                    caption={topSector ? `${topSector[1]} TICKERS` : "NO SECTOR FIELD"}
                    tone="neutral"
                  />
                  <StatCard
                    label="Source"
                    value={(sources.join(", ") || "—").toUpperCase()}
                    caption={`ELAPSED ${elapsed != null ? elapsed.toFixed(0) : "—"}MS`}
                    tone="neutral"
                  />
                </div>
                <p className="u-text-mute u-text-10" data-testid="eqs-provenance-line">
                  Source {(sources.join(", ") || "none").toUpperCase()}
                  {fetchedAt ? ` · received ${fetchedAt.slice(11, 19)} UTC` : ""}
                  {freshnessText}
                  {" · KPI tiles show returned values only, no history is drawn."}
                </p>
                {!isModeled && matchedCount > rows.length && (
                  <p className="u-text-mute u-text-10" data-testid="eqs-truncation-note">
                    Showing the first {rows.length} of {matchedCount.toLocaleString("en-US")} matches
                    {" "}— raise the row limit to see more.
                  </p>
                )}
                {isModeled && (
                  <p className="u-text-mute u-text-10" data-testid="eqs-model-notice">
                    Rows are the labelled equity-screener model template — not live market data.
                  </p>
                )}

                <Card>
                  <CardHeader
                    trailing={
                      <span className="u-inline-flex u-gap-6 u-flex-wrap">
                        <Pill tone="positive" variant="soft" withDot={false}>
                          MATCHED {matchedCount}
                        </Pill>
                        {scannedCount != null && (
                          <Pill
                            tone={partialCoverage ? "warn" : "muted"}
                            variant="soft"
                            withDot={false}
                            aria-label={
                              partialCoverage
                                ? `Scanned ${scannedCount} of ${universeSize} universe symbols`
                                : `Scanned ${scannedCount} symbols`
                            }
                          >
                            SCANNED {scannedCount}
                            {partialCoverage ? ` / ${universeSize}` : ""}
                          </Pill>
                        )}
                        <Pill tone="muted" variant="soft" withDot={false}>
                          SOURCE · {(sources.join(", ") || "NONE").toUpperCase()}
                        </Pill>
                      </span>
                    }
                  >
                    Results
                  </CardHeader>
                  <CardBody>
                    {rows.length === 0 ? (
                      payloadStatus === "dsl_parse_error" ? (
                        <Empty
                          title="DSL parse error"
                          body={
                            parseError ??
                            "The query could not be parsed. Check the field names and operators."
                          }
                          icon="!"
                          action={
                            <button
                              type="button"
                              className="btn btn--accent"
                              onClick={() => run()}
                            >
                              Fix & retry
                            </button>
                          }
                        />
                      ) : (
                        <Empty
                          title={
                            payloadStatus === "provider_unavailable"
                              ? "Live screen unavailable"
                              : "No matches with current filters"
                          }
                          body={
                            payloadStatus === "provider_unavailable"
                              ? String(
                                  (payloadRecord?.reason as string) ??
                                    "No live screener rows were produced; template rows are not substituted on the live path.",
                                )
                              : "Try a less restrictive DSL query or widen the universe."
                          }
                          action={
                            <button
                              type="button"
                              className="btn btn--accent"
                              onClick={() => {
                                setQuery(SAMPLES[0]);
                                setUniverse("SP500");
                                setActiveScreen(null);
                                void run({ query: SAMPLES[0], universe: "SP500", screen: null });
                              }}
                            >
                              Reset & retry
                            </button>
                          }
                        />
                      )
                    ) : (
                      <div className="u-flex u-flex-col u-gap-8">
                        <div style={resultToolbarStyle}>
                          <input
                            type="search"
                            aria-label="Filter results"
                            placeholder="Filter symbol, name or sector"
                            value={filterText}
                            onChange={(e) => {
                              setFilterText(e.target.value);
                              setPage(1);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                setFilterText("");
                                setPage(1);
                              }
                            }}
                            style={{ ...inputStyle, width: 220, textAlign: "left" }}
                          />
                          <select
                            aria-label="Sort results"
                            value={sortKey}
                            onChange={(e) => {
                              setSortKey(e.target.value);
                              setPage(1);
                            }}
                            style={selectStyle}
                          >
                            <option value="">Backend order</option>
                            {sortableKeys.map((k) => (
                              <option key={k} value={k}>
                                {k}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="btn btn--ghost u-btn-mini"
                            aria-label={`Sort direction ${sortDir === "asc" ? "ascending" : "descending"}`}
                            disabled={!sortKey}
                            onClick={() => setSortDir((d) => (d === "asc" ? "desc" : "asc"))}
                          >
                            {sortDir === "asc" ? "Ascending" : "Descending"}
                          </button>
                          <span className="u-text-mute u-text-10">
                            {filterText.trim()
                              ? `${visibleRows.length} of ${rows.length} rows match`
                              : `${rows.length} rows returned`}
                          </span>
                          <span style={{ flex: 1 }} />
                          <button
                            type="button"
                            className="btn btn--ghost u-btn-mini"
                            onClick={exportCsv}
                            disabled={visibleRows.length === 0}
                          >
                            Export CSV
                          </button>
                        </div>

                        {selected.size > 0 && (
                          <div style={selectionBarStyle} data-testid="eqs-selection-bar">
                            <span className="u-text-10">{selected.size} selected</span>
                            {watchLists.length > 1 && (
                              <select
                                aria-label="Target watchlist"
                                value={effectiveTargetId}
                                onChange={(e) => setTargetListId(e.target.value)}
                                style={selectStyle}
                              >
                                {watchLists.map((l) => (
                                  <option key={l.id} value={l.id}>
                                    {l.name}
                                  </option>
                                ))}
                              </select>
                            )}
                            <button type="button" className="btn btn--accent u-btn-mini" onClick={addSelectedToWatchlist}>
                              Add to watchlist
                            </button>
                            <button type="button" className="btn btn--ghost u-btn-mini" onClick={copySelectedSymbols}>
                              Copy symbols
                            </button>
                            <button
                              type="button"
                              className="btn btn--ghost u-btn-mini"
                              onClick={() => openBacktestWith([...selected], "screener")}
                            >
                              Open {selected.size} in BTFW
                            </button>
                            <button
                              type="button"
                              className="btn btn--ghost u-btn-mini"
                              onClick={() => setSelected(new Set())}
                            >
                              Clear
                            </button>
                          </div>
                        )}
                        {actionStatus && (
                          <p className="u-text-mute u-text-10" role="status" aria-live="polite">
                            {actionStatus}
                          </p>
                        )}

                        {visibleRows.length === 0 ? (
                          <Empty
                            title="No rows match the filter"
                            body="Clear the filter box to see every returned row."
                            icon="?"
                          />
                        ) : (
                          <DataGrid
                            columns={gridCols}
                            rows={pageInfo.pageRows}
                            density="compact"
                            columnsMenu
                            persistKey="eqs-screener"
                          />
                        )}

                        <div style={pagerStyle} data-testid="eqs-pager">
                          <span className="u-text-10 u-text-mute">
                            {pageInfo.total
                              ? `${pageInfo.from}–${pageInfo.to} of ${pageInfo.total.toLocaleString("en-US")} · page ${pageInfo.page} / ${pageInfo.pageCount}`
                              : "0 rows"}
                          </span>
                          <span style={{ flex: 1 }} />
                          <select
                            aria-label="Rows per page"
                            value={pageSize}
                            onChange={(e) => {
                              setPageSize(Number(e.target.value));
                              setPage(1);
                            }}
                            style={selectStyle}
                          >
                            {[25, 50, 100, 250].map((n) => (
                              <option key={n} value={n}>
                                {n} / page
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="btn btn--ghost u-btn-mini"
                            disabled={pageInfo.page <= 1}
                            onClick={() => setPage(pageInfo.page - 1)}
                          >
                            Previous
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost u-btn-mini"
                            disabled={pageInfo.page >= pageInfo.pageCount}
                            onClick={() => setPage(pageInfo.page + 1)}
                          >
                            Next
                          </button>
                        </div>
                        <button
                          type="button"
                          className="btn btn--ghost u-btn-mini"
                          style={{ alignSelf: "flex-start" }}
                          disabled={pageInfo.pageRows.length === 0}
                          onClick={() => {
                            const keys = pageInfo.pageRows.map((r) => String(r.symbol ?? r.ticker ?? "")).filter(Boolean);
                            setSelected(new Set(keys));
                          }}
                        >
                          Select page
                        </button>
                      </div>
                    )}
                  </CardBody>
                </Card>
              </>
            )}
          </div>
        </PaneBody>
        <PaneFooter>
          <span>provider · {(sources.join(", ") || "—")}</span>
          <span>elapsed · {elapsed != null ? elapsed.toFixed(0) : "—"} ms</span>
          <span>rows · {rows.length}/{limit}</span>
          <span>universe · {universeLabel}</span>
        </PaneFooter>
      </Pane>
    </div>
  );
}

/**
 * Match count for a saved-screen run, or null when the run did not complete
 * (DSL error, provider down, or no count returned). A failed run must never be
 * recorded as "0 matched", because that reads as a real change in the screen.
 */
function completedMatchCount(res: FunctionCallResult<unknown>): number | null {
  const status = isRecord(res.data) && typeof res.data.status === "string" ? res.data.status : null;
  if (status === "dsl_parse_error" || status === "provider_unavailable") return null;
  const matched = res.metadata?.matched;
  return typeof matched === "number" && Number.isFinite(matched) ? matched : null;
}

function NumericBar({ value, ratio }: { value: string; ratio: number }) {
  const pct = Math.max(0, Math.min(100, ratio * 100));
  return (
    <span className="most-numeric-bar">
      <span
        aria-hidden
        className="most-numeric-bar__track"
        style={{ ["--u-empty" as string]: `${100 - pct}%` }}
      />
      <span className="most-numeric-bar__label">{value}</span>
    </span>
  );
}

function FieldLabel({ children }: { children: ReactNode }) {
  return <span className="scan-field-label">{children}</span>;
}

function FilterChip({
  label,
  onRemove,
}: {
  label: string;
  onRemove?: () => void;
}) {
  return (
    <span style={filterChipStyle}>
      <span>{label}</span>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          style={filterChipCloseStyle}
          title="Remove filter"
          aria-label={`Remove filter ${label}`}
        >
          ×
        </button>
      )}
    </span>
  );
}

function normalizeRows(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) return payload.filter(isRecord);
  if (!isRecord(payload)) return [];
  const rows = payload.rows ?? payload.data ?? payload.items;
  return Array.isArray(rows) ? rows.filter(isRecord) : [];
}

/**
 * Static SP500 constituents lookup table. Wikipedia/S&P-derived snapshot
 * shipped in `ui/src/data/sp500.json`. When the user asks for the
 * `SP500` universe the screener now sends all ~500 tickers instead of
 * returning `null` (which fell through to a 5-stock hardcoded sample
 * — Bug #18). Source line + last-snapshot date live in the JSON.
 */
export const NAMED_UNIVERSES: Record<string, string[]> = {
  SP500: (sp500Data as { constituents: string[] }).constituents,
};

export function parseUniverse(value: string): string[] | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Named universes first (only "SP500" today; add NDX/DJIA/etc. by
  // dropping more JSON files into `ui/src/data/` and registering here).
  const named = NAMED_UNIVERSES[trimmed.toUpperCase()];
  if (named && named.length > 0) return [...named];
  // Otherwise parse a free-form ticker list (comma- or whitespace-delimited).
  const symbols = trimmed
    .split(/[\s,]+/)
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
  return symbols.length ? symbols : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const presetGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))",
  gap: 8,
};

const filterChipRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6,
  alignItems: "center",
};

const filterChipStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  height: 22,
  padding: "0 8px",
  background: "var(--surface-3)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 11,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.06em",
  color: "var(--text-secondary)",
};

const filterChipCloseStyle: CSSProperties = {
  all: "unset",
  cursor: "default",
  width: 14,
  height: 14,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  borderRadius: "50%",
  color: "var(--text-mute)",
  fontSize: "var(--font-size-md)",
  lineHeight: 1,
};

const textareaStyle: CSSProperties = {
  width: "100%",
  resize: "vertical",
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-md)",
  padding: 8,
  outline: "none",
};

const sampleRowStyle: CSSProperties = {
  display: "flex",
  gap: 6,
  marginTop: 6,
  flexWrap: "wrap",
};

const kpiStripStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const selectStyle: CSSProperties = {
  height: 26,
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
  fontSize: "var(--font-size-sm)",
  padding: "0 6px",
};

const inputStyle: CSSProperties = {
  ...selectStyle,
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};

const modeRowStyle: CSSProperties = {
  display: "flex",
  gap: 6,
  marginBottom: 8,
};

const resultToolbarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
};

const selectionBarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
  padding: "6px 8px",
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
};

const pagerStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
};

const savedSectionStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  marginTop: 12,
};

const savedRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
};
