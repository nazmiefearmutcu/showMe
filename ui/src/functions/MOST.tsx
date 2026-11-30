/**
 * MOST — Most active multi-asset top-50.
 *
 * Bloomberg-grade redesign: asset-class preset deck, criteria filter
 * chips, KPI summary strip (matched / median |Δ| / live count / source),
 * and dense volume-weighted leaders table with in-cell volume bars,
 * mini sparklines and delta chips.
 *
 * Bloomberg `MOST<GO>` analogue. Tab through asset classes (equities,
 * crypto, fx) and surface the top movers by volume / |%Δ| / dollar
 * volume. Sortable DataGrid; symbol click jumps into DES.
 */
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  Card,
  CardBody,
  CardHeader,
  CommandTile,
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
  StatCard,
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { useWorkspace } from "@/lib/workspace";
import { maxOf } from "@/lib/maxOf";
import { navigate } from "@/lib/router";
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
import { mostSortWriter, queueMostSort, readMostSort } from "./most-sort";
import {
  currentMostHiddenColumns,
  MOST_HIDEABLE_COLUMNS,
  mostHiddenWriter,
  queueMostHiddenColumns,
  toggleHiddenColumn,
  writeMostHiddenColumns,
} from "./most-hidden-columns";
import { formatTime } from "@/lib/timezone";
import { formatCompactNumber, formatMissing, formatPrice } from "@/lib/format";
import { FunctionControlGroup, LoadStatePill, RowLimitControl } from "./function-controls";
import {
  ROW_LIMITS,
  type RowLimit,
  usePersistentOption,
} from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

interface MostRow {
  symbol?: string;
  ticker?: string;
  name?: string;
  asset_class?: string;
  exchange?: string;
  last?: number;
  prev_close?: number;
  price?: number;
  change?: number;
  change_pct?: number;
  changePercent?: number;
  volume?: number;
  dollar_volume?: number;
  market_cap?: number;
  quote_state?: string;
  /** Provider quote timestamp (ISO, UTC) for this row's price, when stamped. */
  quote_time?: string | null;
  /** "24h_open" for crypto (change vs the 24h open); "previous_close" otherwise. */
  change_basis?: string;
  activity_score?: number;
}

interface MostPayload {
  status?: string;
  rows: MostRow[];
  universe?: string[];
  universe_size?: number;
  asset_class_filter?: string;
  sort?: string;
  live?: boolean;
  /** Newest provider quote time across rows; null when no provider stamped one. */
  as_of?: string | null;
  /** When the backend served this payload (not a market timestamp). */
  requested_at?: string;
  market_session?: { equity?: string; fx?: string; crypto?: string };
  reason?: string | null;
  methodology?: string;
  field_dictionary?: Array<{ field?: string; meaning?: string }>;
}

const ASSET_TABS = [
  { id: "all", label: "All", asset_class: undefined },
  { id: "equities", label: "Equities", asset_class: "equities" },
  { id: "crypto", label: "Crypto", asset_class: "crypto" },
  { id: "fx", label: "FX", asset_class: "fx" },
] as const;
type AssetTabId = (typeof ASSET_TABS)[number]["id"];
const ASSET_TAB_IDS = ASSET_TABS.map((t) => t.id);

const SORT_TABS = [
  { id: "volume", label: "Volume" },
  { id: "abs_change", label: "|Δ%|" },
  { id: "dollar_volume", label: "$ Vol" },
] as const;
type SortKey = (typeof SORT_TABS)[number]["id"];
const SORT_IDS = SORT_TABS.map((t) => t.id);

const PRESET_TILES: Array<{
  code: string;
  description: string;
  tab: AssetTabId;
  sort: SortKey;
}> = [
  { code: "EQ-VOL", description: "Equities · volume", tab: "equities", sort: "volume" },
  { code: "EQ-DLR", description: "Equities · $ vol", tab: "equities", sort: "dollar_volume" },
  { code: "CR-MOV", description: "Crypto · |Δ%|", tab: "crypto", sort: "abs_change" },
  { code: "FX-MOV", description: "FX · |Δ%|", tab: "fx", sort: "abs_change" },
];

/** Live adoption: visibility-paused 30s poll (campaign 2026-09-11). */
const REFRESH_MS = 30_000;

function numOrNull(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Scope key for the saved MOST column widths and order (one table, so no list id). */
const MOST_LAYOUT_SCOPE = "most";
/** Rank and symbol lead the table; every other column can be moved. */
const MOST_PINNED_FIRST = ["rank", "symbol"];
const MOST_MOVABLE_COLUMNS = [
  "name",
  "asset_class",
  "exchange",
  "last",
  "change_pct",
  "volume",
  "dollar_volume",
  "quote_state",
];
/** Labels match the grid headers, so the Columns menu names what the user sees. */
const MOST_COLUMN_LABELS: Record<string, string> = {
  name: "Name",
  asset_class: "Class",
  exchange: "Venue",
  last: "Last",
  change_pct: "Δ %",
  volume: "Vol",
  dollar_volume: "$ Vol",
  quote_state: "State",
};

export function MOSTPane({ code }: FunctionPaneProps) {
  const [tab, setTab] = usePersistentOption<AssetTabId>(
    "showme.most-asset-tab",
    ASSET_TAB_IDS,
    "all",
  );
  // Sort is persisted through the debounced writer (most-sort.ts), not an effect per change.
  const [sort, setSortState] = useState<SortKey>(() => readMostSort(SORT_IDS, "volume"));
  const setSort = useCallback((next: SortKey) => {
    setSortState(next);
    queueMostSort(next);
  }, []);
  useEffect(() => () => mostSortWriter.flush(), []);
  const [limit, setLimit] = usePersistentOption<RowLimit>(
    "showme.most-limit",
    ROW_LIMITS,
    50,
  );
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  const assetClass = useMemo(
    () => ASSET_TABS.find((t) => t.id === tab)!.asset_class,
    [tab],
  );
  const { state, data, error, refetch } = useFunction<unknown>({
    code,
    params: { asset_class: assetClass, limit, sort, live_screen: true },
  });

  // Live adoption (campaign 2026-09-11): visibility-paused 30s refetch. The
  // tick drives `refetch()` only — putting it in `params` would change the
  // useFunction fetch key every cycle and flash the skeleton (UA-HIGH-16).
  const tick = useVisibilityTick(REFRESH_MS);
  useEffect(() => {
    if (tick === 0) return; // initial mount is useFunction's own load
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tick is the trigger
  }, [tick]);

  const payload = useMemo(() => normalizePayload(data?.data), [data]);
  const rows = useMemo(() => {
    const base = payload?.rows ?? [];
    return [...base]
      .sort((a, b) => sortVal(b, sort) - sortVal(a, sort))
      .slice(0, limit);
  }, [payload, sort, limit]);
  const sourceLabel = data?.sources?.length ? data.sources.join(" + ") : "—";
  const warnings = data?.warnings ?? [];

  const liveCount = useMemo(
    () => rows.filter((r) => r.quote_state === "live").length,
    [rows],
  );
  // wb1-g17 / MOST#3: a closed-session quote is the last close, not a live print.
  const lastCloseCount = useMemo(
    () => rows.filter((r) => r.quote_state === "last_close").length,
    [rows],
  );
  const medianAbsChange = useMemo(
    () =>
      median(
        rows
          .map((r) => {
            const raw = r.change_pct ?? r.changePercent;
            return raw == null ? null : Math.abs(Number(raw));
          })
          .filter((v): v is number => v != null && Number.isFinite(v)),
      ),
    [rows],
  );
  const totalVolume = useMemo(
    () => rows.reduce((acc, r) => acc + (Number(r.volume ?? 0) || 0), 0),
    [rows],
  );
  // UA-HIGH-12: stack-safe.
  const maxVolume = useMemo(
    () => Math.max(0, maxOf(rows.map((r) => Number(r.volume ?? 0)))),
    [rows],
  );
  const maxDollarVolume = useMemo(
    () => Math.max(0, maxOf(rows.map((r) => Number(r.dollar_volume ?? estimateDollar(r) ?? 0)))),
    [rows],
  );

  // Column widths and order persist per table (one scope). Writes are debounced
  // and flushed on unmount, the same as WATCH.
  const [layoutState, setLayoutState] = useState<GridLayout>(() => readGridLayout(MOST_LAYOUT_SCOPE));
  const layoutSaver = useState(createGridLayoutSaver)[0];
  useEffect(() => {
    layoutSaver.queue(MOST_LAYOUT_SCOPE, layoutState);
  }, [layoutState, layoutSaver]);
  useEffect(() => () => layoutSaver.flush(), [layoutSaver]);
  const movableOrder = useMemo(
    () => resolveMovableOrder(MOST_MOVABLE_COLUMNS, layoutState.order),
    [layoutState.order],
  );
  // Optional columns the user hid in the Columns menu. Persisted under one key
  // (MOST is a single table); a hidden column drops out of the grid and its order.
  // Hide toggles are written after a short quiet period; a pending choice is read
  // back from the writer so a remount inside that window still shows it.
  const [hiddenCols, setHiddenCols] = useState<string[]>(() => currentMostHiddenColumns());
  useEffect(() => () => mostHiddenWriter.flush(), []);
  const visibleOrder = useMemo(
    () => movableOrder.filter((key) => !hiddenCols.includes(key)),
    [movableOrder, hiddenCols],
  );
  const fullOrder = useMemo(
    () => fullColumnOrder(MOST_PINNED_FIRST, visibleOrder, []),
    [visibleOrder],
  );
  const columnMenuItems = useMemo<ColumnMenuItem[]>(
    () =>
      movableOrder.map((key) => ({
        key,
        label: MOST_COLUMN_LABELS[key] ?? key,
        hideable: MOST_HIDEABLE_COLUMNS.includes(key),
        hidden: hiddenCols.includes(key),
      })),
    [movableOrder, hiddenCols],
  );
  const onToggleColumn = useCallback(
    (key: string) => {
      const next = toggleHiddenColumn(hiddenCols, key);
      setHiddenCols(next);
      queueMostHiddenColumns(next);
    },
    [hiddenCols],
  );
  const onColumnWidthChange = useCallback((key: string, width: number | null) => {
    setLayoutState((prev) => {
      const widths = { ...prev.widths };
      if (width == null) delete widths[key];
      else widths[key] = width;
      return { widths, order: prev.order };
    });
  }, []);
  const onMoveColumn = (key: string, delta: -1 | 1) => {
    const nextOrder = moveKey(movableOrder, key, delta);
    setLayoutState((prev) => ({ widths: prev.widths, order: nextOrder }));
  };
  const onResetLayout = () => {
    layoutSaver.cancel();
    writeGridLayout(MOST_LAYOUT_SCOPE, EMPTY_GRID_LAYOUT);
    setLayoutState(EMPTY_GRID_LAYOUT);
    mostHiddenWriter.cancel();
    writeMostHiddenColumns([]);
    setHiddenCols([]);
  };
  const [rowMenu, setRowMenu] = useState<{ symbol: string; anchor: { x: number; y: number } } | null>(
    null,
  );
  const onRowContextMenu = useCallback(
    (row: MostRow, _index: number, anchor: { x: number; y: number }) => {
      const sym = row.symbol ?? row.ticker;
      if (sym) setRowMenu({ symbol: sym, anchor });
    },
    [],
  );
  const closeRowMenu = useCallback(() => setRowMenu(null), []);

  const cols = useMemo<DataGridColumn<MostRow>[]>(
    () => [
      {
        key: "rank",
        header: "#",
        width: 36,
        numeric: true,
        render: (_r, idx) => (
          <span className="scan-rank terminal-grid-numeric">
            {String(idx + 1).padStart(2, "0")}
          </span>
        ),
      },
      {
        key: "symbol",
        header: "Symbol",
        width: 110,
        render: (r) => {
          const sym = r.symbol ?? r.ticker ?? "";
          // R1-2 — no symbol means no DES target: honest dash, no focusable
          // control that activates into a no-op.
          if (!sym) return <span className="u-text-mute">—</span>;
          // Bundle D / A11Y-01. Same fix as EQS — single click + Enter/Space
          // navigate to DES so keyboard users can reach the detail surface.
          const goDES = () => {
            setFocusedTarget("DES", sym);
            navigate(`/symbol/${sym}/DES`);
          };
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
              aria-label={`Open DES for ${sym}`}
              title="Open DES"
            >
              {sym}
            </button>
          );
        },
      },
      {
        key: "name",
        header: "Name",
        render: (r) => (
          <span className="most-name-cell">
            {r.name ?? r.exchange ?? "—"}
          </span>
        ),
      },
      {
        key: "asset_class",
        header: "Class",
        width: 84,
        render: (r) =>
          r.asset_class ? (
            <Pill tone="muted" variant="soft" withDot={false}>
              {r.asset_class}
            </Pill>
          ) : (
            "—"
          ),
      },
      {
        key: "exchange",
        header: "Venue",
        width: 96,
        render: (r) => (
          <span className="scan-class">{r.exchange ?? "—"}</span>
        ),
      },
      {
        key: "last",
        header: "Last",
        numeric: true,
        width: 96,
        render: (r) => (
          <FlashValue
            value={numOrNull(r.last ?? r.price)}
            className="most-price-cell terminal-grid-numeric"
          >
            {formatPrice(r.last ?? r.price)}
          </FlashValue>
        ),
      },
      {
        key: "change_pct",
        header: "Δ %",
        numeric: true,
        width: 92,
        render: (r) => {
          const v = r.change_pct ?? r.changePercent;
          if (v == null)
            return (
              <span className="u-text-mute terminal-grid-numeric">
                {formatMissing}
              </span>
            );
          return (
            <FlashValue value={numOrNull(v)} className="terminal-grid-numeric">
              <span
                title={
                  r.change_basis === "24h_open"
                    ? "Crypto: change versus the 24h open"
                    : undefined
                }
              >
                <DeltaChip value={Number(v)} format="percent" fractionDigits={2} />
              </span>
            </FlashValue>
          );
        },
      },
      {
        key: "volume",
        header: "Vol",
        numeric: true,
        width: 110,
        render: (r) => {
          const v = Number(r.volume ?? 0);
          const ratio = maxVolume > 0 ? v / maxVolume : 0;
          return (
            <FlashValue value={numOrNull(r.volume)} className="u-block">
              <NumericBar
                value={formatCompactNumber(r.volume, { fixedDigits: 2 })}
                ratio={ratio}
              />
            </FlashValue>
          );
        },
      },
      {
        key: "dollar_volume",
        header: "$ Vol",
        numeric: true,
        width: 110,
        render: (r) => {
          const estimated = r.dollar_volume == null;
          const dollar = r.dollar_volume ?? estimateDollar(r);
          // wb1-g17 / MOST#5: no price x volume (FX publishes none) means no value, not zero.
          if (dollar == null)
            return (
              <span className="u-text-mute terminal-grid-numeric">
                {formatMissing}
              </span>
            );
          const ratio = maxDollarVolume > 0 ? dollar / maxDollarVolume : 0;
          const label = formatCompactNumber(dollar, { fixedDigits: 2 });
          return (
            <FlashValue value={numOrNull(r.dollar_volume ?? dollar)} className="u-block">
              <NumericBar
                value={estimated ? `≈ ${label}` : label}
                ratio={ratio}
              />
            </FlashValue>
          );
        },
      },
      {
        key: "quote_state",
        header: "State",
        width: 90,
        render: (r) => (
          <Pill
            tone={r.quote_state === "live" ? "positive" : "muted"}
            variant="soft"
            withDot={r.quote_state === "live"}
          >
            {quoteStateLabel(r.quote_state, payload?.live)}
          </Pill>
        ),
      },
    ],
    [payload?.live, setFocusedTarget, maxVolume, maxDollarVolume],
  );
  const visibleCols = useMemo(
    () => cols.filter((c) => !hiddenCols.includes(c.key)),
    [cols, hiddenCols],
  );

  const activeFilters: Array<{ id: string; label: string; onRemove?: () => void }> = [
    { id: "asset", label: `ASSET · ${tab.toUpperCase()}` },
    { id: "sort", label: `SORT · ${sortLabel(sort)}` },
    { id: "limit", label: `LIMIT · ${limit}` },
    { id: "screen", label: "LIVE SCREEN" },
  ];

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Most active"
          subtitle={`${rows.length} row(s) · ${payload?.asset_class_filter ?? assetClass ?? "all"} · sorted by ${sort}`}
          trailing={
            <div role="group" aria-label="Most-active controls">
              <FunctionControlGroup>
              <Pill tone="accent" variant="soft" withDot={false}>
                MATCHED {rows.length} / {payload?.universe_size ?? "—"}
              </Pill>
              <Pill
                tone={liveCount > 0 ? "positive" : "muted"}
                variant="soft"
                withDot={liveCount > 0}
              >
                {liveCount > 0
                  ? `LIVE ${liveCount}`
                  : lastCloseCount > 0
                    ? `LAST CLOSE ${lastCloseCount}`
                    : "REFERENCE"}
              </Pill>
              <Pill tone="muted" variant="soft" withDot={false}>
                BY {sortLabel(sort)} ↓
              </Pill>
              <RowLimitControl
                value={limit}
                onChange={(next) => setLimit(next as RowLimit)}
                disabled={state === "loading"}
              />
              <Tabs
                variant="segmented"
                items={SORT_TABS.map((s) => ({ id: s.id, label: s.label }))}
                active={sort}
                onChange={(id) => setSort(id as SortKey)}
              />
              <LoadStatePill state={state} />

              </FunctionControlGroup>
            </div>
          }
        />
        <div className="most-tab-strip">
          <Tabs
            variant="segmented"
            items={ASSET_TABS.map((t) => ({ id: t.id, label: t.label }))}
            active={tab}
            onChange={(id) => setTab(id as AssetTabId)}
          />
        </div>
        <PaneBody>
          <div className="u-flex u-flex-col u-gap-14">
            <Card variant="elev-2">
              <CardHeader
                trailing={
                  <Pill tone="muted" variant="soft" withDot={false}>
                    {PRESET_TILES.length} PRESETS
                  </Pill>
                }
              >
                Saved screens
              </CardHeader>
              <CardBody>
                <div style={presetGridStyle}>
                  {PRESET_TILES.map((p) => (
                    <CommandTile
                      key={p.code}
                      code={p.code}
                      description={p.description}
                      active={tab === p.tab && sort === p.sort}
                      onClick={() => {
                        setTab(p.tab);
                        setSort(p.sort);
                      }}
                    />
                  ))}
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                trailing={
                  <span className="u-inline-flex u-gap-6 u-items-center btn btn--ghost u-btn-mini btn--accent">
                    <button
                      type="button"
                      aria-label="Reset filters"
                      onClick={() => {
                        setTab("all");
                        setSort("volume");
                        setLimit(50);
                      }}
                    >
                      Reset
                    </button>
                    <button
                      type="button"
                      aria-label="Apply filters"
                      onClick={refetch}
                    >
                      Apply
                    </button>
                  </span>
                }
              >
                Filter rail
              </CardHeader>
              <CardBody>
                <div style={filterChipRowStyle}>
                  {activeFilters.map((f) => (
                    <FilterChip key={f.id} label={f.label} onRemove={f.onRemove} />
                  ))}
                </div>
              </CardBody>
            </Card>

            {state === "loading" || state === "idle" ? (
              <Card>
                <CardBody>
                  <Skeleton height={320} />
                </CardBody>
              </Card>
            ) : state === "error" ? (
              <Empty
                title="Function error"
                body={error?.message ?? "—"}
                icon="!"
                action={
                  <button
                    type="button"
                    onClick={refetch}
                    className="btn"
                    aria-label="Retry loading most-active data"
                  >
                    Retry
                  </button>
                }
              />
            ) : rows.length === 0 ? (
              <Empty
                title="No matches with current filters"
                body={payload?.reason ?? `No ${tab} payload right now.`}
                action={
                  <button
                    type="button"
                    className="btn btn--accent"
                    aria-label="Reset filters and retry"
                    onClick={() => {
                      setTab("all");
                      setSort("volume");
                      refetch();
                    }}
                  >
                    Reset & retry
                  </button>
                }
              />
            ) : (
              <>
                <div style={kpiStripStyle}>
                  <StatCard
                    label="Active"
                    value={String(rows.length)}
                    caption={`OF ${payload?.universe_size ?? "—"} UNIVERSE`}
                    tone="neutral"
                  />
                  <StatCard
                    label="Median |Δ%|"
                    value={medianAbsChange != null ? `${medianAbsChange.toFixed(2)}%` : "—"}
                    caption={`SORTED BY ${sortLabel(sort)}`}
                    tone={
                      medianAbsChange == null
                        ? "neutral"
                        : medianAbsChange > 2
                          ? "positive"
                          : "neutral"
                    }
                  />
                  <StatCard
                    label="Volume sum"
                    value={formatCompactNumber(totalVolume, { fixedDigits: 2 })}
                    caption={`LIVE ${liveCount}/${rows.length}`}
                    tone="neutral"
                  />
                  <StatCard
                    label="Source"
                    value={sourceLabel.toUpperCase()}
                    caption={`AS OF ${payload?.as_of ? formatTime(payload.as_of, { seconds: true }) : "—"}`}
                    tone="neutral"
                  />
                </div>

                <MostMethodology payload={payload} warnings={warnings} />

                <Card>
                  <CardHeader
                    trailing={
                      <span className="u-inline-flex u-gap-6 u-flex-wrap">
                        <Pill tone="positive" variant="soft" withDot={false}>
                          {rows.length} LEADERS
                        </Pill>
                        <Pill tone="muted" variant="soft" withDot={false}>
                          {payload?.asset_class_filter ?? assetClass ?? "ALL"}
                        </Pill>
                        <Pill tone="muted" variant="soft" withDot={false}>
                          BY {sortLabel(sort)}
                        </Pill>
                      </span>
                    }
                  >
                    Volume-weighted leaders
                  </CardHeader>
                  <CardBody>
                    <ActivityBars rows={rows} sort={sort} />
                    <div className="u-inline-flex u-gap-6" style={{ justifyContent: "flex-end", marginBottom: 6 }}>
                      <ColumnOrderMenu
                        items={columnMenuItems}
                        onToggle={onToggleColumn}
                        onMove={onMoveColumn}
                      />
                      <button type="button" className="btn btn--ghost" onClick={onResetLayout}>
                        Reset layout
                      </button>
                    </div>
                    <DataGrid
                      columns={visibleCols}
                      rows={rows}
                      rowKey={(r, i) => `${r.symbol ?? r.ticker ?? ""}-${i}`}
                      density="compact"
                      onRowDoubleClick={(r) => {
                        const sym = r.symbol ?? r.ticker;
                        if (!sym) return;
                        setFocusedTarget("DES", sym);
                        navigate(`/symbol/${sym}/DES`);
                      }}
                      resizable
                      columnOrder={fullOrder}
                      columnWidths={layoutState.widths}
                      onColumnWidthChange={onColumnWidthChange}
                      onRowContextMenu={onRowContextMenu}
                    />
                  </CardBody>
                </Card>
              </>
            )}
          </div>
        </PaneBody>
        {rowMenu ? (
          <SymbolRowMenu symbol={rowMenu.symbol} anchor={rowMenu.anchor} onClose={closeRowMenu} />
        ) : null}
        <PaneFooter>
          <span>provider · {sourceLabel}</span>
          <span>elapsed · {data?.elapsed_ms?.toFixed(0) ?? "—"} ms</span>
          <span>asset · {assetClass ?? "all"}</span>
          <span>rows · {rows.length}/{limit}</span>
          <span>sort · {sort}</span>
        </PaneFooter>
      </Pane>
    </div>
  );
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
      <span className="most-numeric-bar__label terminal-grid-numeric">{value}</span>
    </span>
  );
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

function normalizePayload(payload: unknown): MostPayload | null {
  if (!payload) return null;
  if (Array.isArray(payload)) return { rows: payload as MostRow[] };
  if (typeof payload === "object") {
    const o = payload as Record<string, unknown>;
    const items = o.items ?? o.rows ?? o.movers ?? o.most_active ?? null;
    if (Array.isArray(items)) {
      return {
        ...o,
        rows: items as MostRow[],
      } as MostPayload;
    }
  }
  return null;
}

function MostMethodology({
  payload,
  warnings,
}: {
  payload: MostPayload | null;
  warnings: string[];
}) {
  const fields = payload?.field_dictionary?.slice(0, 4) ?? [];
  if (!payload?.methodology && !fields.length && !warnings.length) return null;
  return (
    <Card>
      <CardHeader>Methodology & dictionary</CardHeader>
      <CardBody>
        <div className="u-grid-gap-8">
          {payload?.methodology ? (
            <div className="most-methodology">{payload.methodology}</div>
          ) : null}
          {fields.length ? (
            <div className="u-flex u-gap-6 u-flex-wrap">
              {fields.map((field) => (
                <Pill
                  key={field.field ?? field.meaning}
                  tone="muted"
                  variant="soft"
                  withDot={false}
                >
                  {field.field}: {field.meaning}
                </Pill>
              ))}
            </div>
          ) : null}
          {warnings.length ? (
            <div className="most-warnings">{warnings.join(" · ")}</div>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}

function ActivityBars({ rows, sort }: { rows: MostRow[]; sort: SortKey }) {
  const visible = rows.slice(0, 8);
  // UA-HIGH: stack-safe. `Math.max(1, ...arr)` spreads the array onto the
  // call stack and overflows on large inputs; maxOf() is O(n) constant-stack.
  const max = maxOf([1, ...visible.map((row) => Math.abs(sortVal(row, sort)))]);
  return (
    <div className="most-bars" aria-hidden="true">
      {visible.map((row) => {
        const symbol = row.symbol ?? row.ticker ?? "—";
        const value = Math.abs(sortVal(row, sort));
        const pct = Math.max(3, Math.min(100, (value / max) * 100));
        const change = row.change_pct ?? row.changePercent;
        const negative = change != null && change < 0;
        return (
          <div key={symbol} className="most-bars__row">
            <span className="most-bars__symbol">{symbol}</span>
            <div className="most-bars__track">
              <div
                className={`most-bars__fill${negative ? " most-bars__fill--neg" : ""}`}
                style={{ ["--u-pct" as string]: `${pct}%` }}
              />
            </div>
            <span className="most-bars__value">{formatSortValue(row, sort)}</span>
          </div>
        );
      })}
    </div>
  );
}

function sortVal(r: MostRow, key: SortKey): number {
  if (key === "volume") return Number(r.volume ?? 0);
  if (key === "abs_change")
    return Math.abs(Number(r.change_pct ?? r.changePercent ?? 0));
  if (key === "dollar_volume")
    return Number(r.dollar_volume ?? estimateDollar(r) ?? 0);
  return 0;
}

function sortLabel(key: SortKey): string {
  if (key === "volume") return "VOLUME";
  if (key === "abs_change") return "|Δ%|";
  return "$ VOL";
}

function formatSortValue(r: MostRow, key: SortKey): string {
  if (key === "abs_change") {
    const v = Math.abs(Number(r.change_pct ?? r.changePercent ?? 0));
    return `${v.toFixed(2)}%`;
  }
  if (key === "dollar_volume") {
    const estimated = r.dollar_volume == null;
    const dollar = r.dollar_volume ?? estimateDollar(r);
    if (dollar == null) return "—";
    const label = formatCompactNumber(dollar, { fixedDigits: 2 });
    return estimated ? `≈ ${label}` : label;
  }
  return formatCompactNumber(r.volume, { fixedDigits: 2 });
}

/** Human label for a row's quote state; unknown states keep the raw value. */
function quoteStateLabel(state: string | undefined, live: boolean | undefined): string {
  if (state === "last_close") return "LAST CLOSE";
  if (state === "stale") return "STALE";
  return state ?? (live ? "live" : "reference");
}

/** price x volume when both are reported; null when either is unknown. */
function estimateDollar(r: MostRow): number | null {
  const p = r.last ?? r.price;
  if (p == null || r.volume == null) return null;
  return p * r.volume;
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

const kpiStripStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};
