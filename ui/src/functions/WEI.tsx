/**
 * WEI — World equity indices.
 *
 * Bloomberg `WEI<GO>` analogue: live (or 30 s polled) snapshot table
 * for ~60 indices grouped by region. KPI ribbon + per-row sparkline +
 * DeltaChip pills for every Δ field.
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  DeltaChip,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  ResizableChartFrame,
  Skeleton,
  Sparkline,
  StatCard,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { useUtcStamp } from "@/lib/useUtcStamp";
import { formatNumber, formatMissing } from "@/lib/format";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { useWorkspace } from "@/lib/workspace";
import { maxAbsOf } from "@/lib/maxOf";
import { navigate } from "@/lib/router";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import { Chart } from "@/chart/Chart";
import type { FunctionPaneProps } from "./registry-types";

interface WEIRow {
  symbol?: string;
  ticker?: string;
  name?: string;
  region?: string;
  last?: number;
  price?: number;
  change?: number;
  change_pct?: number;
  changePercent?: number;
  open?: number;
  high?: number;
  low?: number;
  prev_close?: number;
  ts?: string;
  market_state?: string;
  history?: number[];
}

const REGIONS = [
  { id: "all", label: "All" },
  { id: "americas", label: "Americas" },
  { id: "europe", label: "Europe" },
  { id: "asia", label: "Asia" },
  { id: "mea", label: "MEA" },
] as const;
type RegionId = (typeof REGIONS)[number]["id"];
const REGION_IDS = REGIONS.map((r) => r.id);

const REFRESH_MS = 30_000;

/* Chart dialog: default size is a share of the window; the frame is
   resizable and the user's size is remembered. */
const WEI_CHART_FIT = { vh: 0.62, max: 900, min: 320 };

function weiViewport(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  return { width: window.innerWidth || 1280, height: window.innerHeight || 800 };
}

function weiChartDefaultWidth(): number {
  return Math.max(480, Math.min(1080, Math.round(weiViewport().width * 0.9)));
}

/** Largest frame that still leaves the dialog header and margins on screen. */
function weiChartMax(): { width: number; height: number } {
  const vp = weiViewport();
  return {
    width: Math.max(480, Math.round(vp.width * 0.96) - 24),
    height: Math.max(300, Math.round(vp.height * 0.94) - 96),
  };
}

const weiChartFrameStyle: CSSProperties = {
  position: "relative",
  boxSizing: "border-box",
  overflow: "hidden",
};

export function WEIPane({ code }: FunctionPaneProps) {
  const [region, setRegion] = usePersistentOption<RegionId>(
    "showme.wei-region",
    REGION_IDS,
    "all",
  );
  // Bundle D / PERF-04. `useVisibilityTick` pauses the 30s poll on hidden tabs.
  const tick = useVisibilityTick(REFRESH_MS);
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);

  const { state, data, error, refetch } = useFunction<unknown>({
    code,
    params: { region: region === "all" ? undefined : region },
  });

  // Live adoption / audit A3 WEI M: the tick drives `refetch()` and must stay
  // OUT of `params` — a tick in the fetch key made every 30s poll a brand-new
  // request key, which cleared the payload back to a full skeleton (the hook
  // only treats same-key calls as a silent refresh). FORM4 pattern.
  useEffect(() => {
    if (tick === 0) return; // initial mount is useFunction's own load
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tick is the trigger
  }, [tick]);

  // P4: local sort state for the grid (DataGrid is presentation-only —
  // we own the ordering and pass sortBy/sortDir/onSort through).
  // Default = Δ vs previous close descending (world-index board ordering);
  // the first header click cycles descending → ascending → natural.
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({
    key: "change_pct",
    dir: "descending",
  });
  /** Index clicked for deep inspection: opens the chart-engine modal. */
  const [chartSymbol, setChartSymbol] = useState<string | null>(null);

  const baseRows = useMemo(() => {
    const all = normalizeRows(data?.data);
    if (region === "all") return all;
    return all.filter(
      (r) => (r.region ?? "").toLowerCase() === region.toLowerCase(),
    );
  }, [data, region]);
  const rows = useMemo(
    () => sortRows(baseRows, sort.key, sort.dir),
    [baseRows, sort],
  );
  const notice = useMemo(() => statusNotice(data?.data, data?.metadata), [data]);
  // P2: model/fallback detection — true when the payload is the
  // deterministic world-index model, not live market quotes.
  const isModel = useMemo(
    () => isModelData(baseRows, data?.data, data?.metadata),
    [baseRows, data],
  );
  const stats = useMemo(() => deriveStats(rows), [rows]);
  // P2: prefer the server-stamped data freshness (`as_of`) over the client
  // wall clock so the header reflects REAL data age, not render time.
  const asOf = useMemo(() => extractAsOf(data?.data), [data]);
  const clockStamp = useUtcStamp(tick);
  const utcStamp = asOf ?? clockStamp;
  // "live" needs the provider to report a live session state on the rows.
  // The quote provider reports none by default (market_state "unknown"), so a
  // healthy snapshot reads as "snapshot", never as a live claim it cannot back.
  const providerLive = rows.some((r) =>
    ["live", "regular"].includes((r.market_state ?? "").toLowerCase()),
  );
  const isLive = state === "ok" && !notice && !isModel && providerLive;

  function onSort(key: string) {
    setSort((prev) => {
      if (prev.key !== key) return { key: key as SortKey, dir: "descending" };
      // Cycle: descending → ascending → none (back to natural order).
      const next: SortDir =
        prev.dir === "descending"
          ? "ascending"
          : prev.dir === "ascending"
            ? "none"
            : "descending";
      return { key: key as SortKey, dir: next };
    });
  }

  const cols = useMemo<DataGridColumn<WEIRow>[]>(
    () => [
      {
        key: "symbol",
        header: "Index",
        width: 96,
        render: (r) => {
          const sym = r.symbol ?? r.ticker ?? "";
          return (
            <button
              type="button"
              aria-label={sym ? `View ${sym} details` : "View index details"}
              onClick={() => {
                if (!sym) return;
                setFocusedTarget("DES", sym);
                navigate(`/symbol/${sym}/DES`);
              }}
              className="wei-symbol-button"
            >
              {sym || formatMissing}
            </button>
          );
        },
      },
      {
        key: "name",
        header: "Name",
        render: (r) => (
          <span className="u-text-secondary">{r.name ?? formatMissing}</span>
        ),
      },
      {
        key: "region",
        header: "Region",
        width: 96,
        render: (r) => (r.region ? <RegionChip region={r.region} /> : formatMissing),
      },
      {
        key: "last",
        header: "Last",
        numeric: true,
        sortable: true,
        width: 100,
        render: (r) => (
          <span className="terminal-grid-numeric">{fmtIndex(r.last ?? r.price)}</span>
        ),
      },
      {
        key: "change",
        header: "Δ",
        numeric: true,
        sortable: true,
        width: 96,
        render: (r) => {
          const v = rowChange(r);
          if (v == null || !Number.isFinite(v)) return formatMissing;
          return (
            <span className="terminal-grid-numeric">
              <DeltaChip value={v} format="raw" fractionDigits={2} />
            </span>
          );
        },
      },
      {
        key: "change_pct",
        header: "Δ prev close %",
        numeric: true,
        sortable: true,
        width: 118,
        render: (r) => {
          const v = rowChangePct(r);
          if (v == null) return formatMissing;
          return (
            <span className="terminal-grid-numeric">
              <DeltaChip value={v} format="percent" fractionDigits={2} />
            </span>
          );
        },
      },
      {
        key: "trend",
        header: "5d",
        width: 78,
        render: (r) => {
          // No quote this cycle ⇒ no trend line at all. A procedural spark
          // on an "unavailable" row would imply price history we do not have.
          if ((r.market_state ?? "").toLowerCase() === "unavailable") {
            return formatMissing;
          }
          // P2 honesty: a real intraday series (r.history) renders at full
          // opacity; otherwise the line is procedural — de-emphasize it and
          // mark it data-synthetic so it can't masquerade as real history.
          const real = hasRealHistory(r);
          const series = trendSeries(r);
          const dir =
            (r.change_pct ?? r.changePercent ?? 0) >= 0 ? "positive" : "negative";
          return (
            <span
              className={real ? "wei-spark wei-spark--real" : "wei-spark wei-spark--synthetic"}
              data-synthetic={real ? "false" : "true"}
              title={
                real
                  ? "Intraday history"
                  : "Illustrative trend — no real history available"
              }
            >
              <Sparkline values={series} width={62} height={18} tone={dir} />
            </span>
          );
        },
      },
      {
        key: "range",
        header: "Day range",
        width: 138,
        render: (r) => {
          if (r.low == null || r.high == null) return formatMissing;
          return <DayRangeBar row={r} />;
        },
      },
      {
        key: "market_state",
        header: "State",
        width: 84,
        render: (r) =>
          r.market_state ? (
            <Pill
              tone={
                // "live" is the backend's real-time session state (screen
                // _funcs.py stamps it) — treat it as healthy, not a warning.
                ["regular", "live"].includes(r.market_state.toLowerCase())
                  ? "positive"
                  : r.market_state.toLowerCase() === "closed"
                    ? "muted"
                    : "warn"
              }
              variant="soft"
              withDot={false}
            >
              {r.market_state}
            </Pill>
          ) : (
            formatMissing
          ),
      },
    ],
    [setFocusedTarget],
  );

  const sortDir: SortDir = sort.dir;
  const sortBy = sort.dir === "none" ? undefined : sort.key;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="World indices"
          subtitle={`${rows.length} benchmarks · poll ${REFRESH_MS / 1000}s · region ${region}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {rows.length} idx
              </Pill>
              <Pill tone="accent" variant="soft" withDot={false}>
                {asOf ? "" : isModel ? "model " : "fetched "}
                {utcStamp} UTC
              </Pill>
              <Pill
                tone={isLive ? "positive" : isModel || notice ? "warn" : "muted"}
                variant="soft"
              >
                {isLive
                  ? "live"
                  : isModel
                    ? "model"
                    : notice
                      ? "stale"
                      : state === "ok"
                        ? "snapshot"
                        : state}
              </Pill>
              <LoadStatePill state={state} />

            </FunctionControlGroup>
          }
        />
        <div style={tabBarStyle}>
          <Tabs
            variant="segmented"
            items={REGIONS.map((r) => ({ id: r.id, label: r.label }))}
            active={region}
            onChange={(id) => setRegion(id as RegionId)}
          />
        </div>
        <PaneBody>
          {state === "loading" || state === "idle" ? (
            <Skeleton height={300} />
          ) : state === "error" ? (
            <Empty
              title="Function error"
              body={error?.message ?? "—"}
              icon="!"
            />
          ) : rows.length === 0 ? (
            <>
              {isModel ? <ModelDataBadge /> : null}
              {notice ? <StatusNotice notice={notice} /> : null}
              <Empty title="No quotes" body={`No WEI rows for ${region}.`} />
            </>
          ) : (
            <div className="u-grid-gap-14">
              {isModel ? <ModelDataBadge /> : null}
              {notice ? <StatusNotice notice={notice} /> : null}
              <KPIRibbon stats={stats} stamp={utcStamp} />
              <IndexPerformanceStrip rows={rows} onPick={(sym) => setChartSymbol(sym)} />
              <DataGrid
                columns={cols}
                rows={rows}
                rowKey={(r, i) => `${r.symbol ?? r.ticker ?? ""}-${i}`}
                density="compact"
                sortBy={sortBy}
                sortDir={sortDir}
                onSort={onSort}
                onRowClick={(r) => {
                  const sym = r.symbol ?? r.ticker;
                  if (sym) setChartSymbol(sym);
                }}
                onRowDoubleClick={(r) => {
                  const sym = r.symbol ?? r.ticker;
                  if (!sym) return;
                  setFocusedTarget("DES", sym);
                  navigate(`/symbol/${sym}/DES`);
                }}
              />
            </div>
          )}
        </PaneBody>
        {chartSymbol && (
          <div
            className="wei-chart-modal"
            role="dialog"
            aria-modal="true"
            aria-label={`${chartSymbol} chart`}
            data-testid="wei-chart-modal"
          >
            <div className="wei-chart-modal__panel">
              <div className="wei-chart-modal__head">
                <button
                  type="button"
                  className="wei-chart-modal__symbol"
                  data-testid="wei-chart-modal-symbol"
                  title={`Open ${chartSymbol} details`}
                  onClick={() => {
                    setFocusedTarget("DES", chartSymbol);
                    navigate(`/symbol/${chartSymbol}/DES`);
                  }}
                >
                  {displaySymbol(chartSymbol)}
                </button>
                <span className="wei-chart-modal__name">
                  {rows.find((r) => (r.symbol ?? r.ticker) === chartSymbol)?.name ?? ""}
                </span>
                <button
                  type="button"
                  className="wei-chart-modal__close"
                  aria-label="Close chart"
                  onClick={() => setChartSymbol(null)}
                >
                  ×
                </button>
              </div>
              <div className="wei-chart-modal__body">
                {/* The dialog shrink-wraps this frame, so the frame carries
                    the size (remembered per function) and is not clamped to
                    a parent that takes its width from it. */}
                <ResizableChartFrame
                  storageId={`${code.toUpperCase()}.price`}
                  defaultWidth={weiChartDefaultWidth()}
                  defaultHeight={WEI_CHART_FIT}
                  clampToParent={false}
                  minWidth={480}
                  minHeight={300}
                  maxWidth={weiChartMax().width}
                  maxHeight={weiChartMax().height}
                  style={weiChartFrameStyle}
                  ariaLabel="Resize chart"
                >
                  <Chart
                    symbol={chartSymbol}
                    fill
                    layoutScope={code.toUpperCase()}
                    initialInterval="15m"
                  />
                </ResizableChartFrame>
              </div>
            </div>
          </div>
        )}
        <PaneFooter>
          <StatusSection label="provider" value={data?.sources?.join(", ") || "showMe engine"} />
          <StatusDivider />
          <StatusSection label="poll" value={`${REFRESH_MS / 1000}s`} />
          <StatusDivider />
          <StatusSection label="rows" value={rows.length} />
          <StatusDivider />
          <StatusSection label="elapsed" value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`} />
          <StatusDivider />
          <StatusSection label="region" value={region} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

interface DerivedStats {
  count: number;
  weightedChange: number;
  advancers: number;
  decliners: number;
  leader?: { sym: string; name: string; chg: number };
  laggard?: { sym: string; name: string; chg: number };
  /** REAL history only — undefined when no row carries a usable series
   *  (R2-F1: the KPI ribbon must never paint an unlabeled procedural line). */
  trend?: number[];
  leaderTrend?: number[];
  laggardTrend?: number[];
}

function deriveStats(rows: WEIRow[]): DerivedStats {
  if (!rows.length) {
    return {
      count: 0,
      weightedChange: 0,
      advancers: 0,
      decliners: 0,
    };
  }
  let advancers = 0;
  let decliners = 0;
  let acc = 0;
  let counted = 0;
  let leader: DerivedStats["leader"];
  let laggard: DerivedStats["laggard"];
  for (const r of rows) {
    const chg = r.change_pct ?? r.changePercent;
    if (chg == null || !Number.isFinite(chg)) continue;
    if (chg > 0) advancers += 1;
    else if (chg < 0) decliners += 1;
    acc += chg;
    counted += 1;
    const sym = r.symbol ?? r.ticker ?? "";
    const name = r.name ?? sym;
    if (!leader || chg > leader.chg) leader = { sym, name, chg };
    if (!laggard || chg < laggard.chg) laggard = { sym, name, chg };
  }
  const weightedChange = counted ? acc / counted : 0;
  return {
    count: rows.length,
    weightedChange,
    advancers,
    decliners,
    leader,
    laggard,
    trend: aggregateHistory(rows),
    leaderTrend: leader ? rowHistory(rows, leader.sym) : undefined,
    laggardTrend: laggard ? rowHistory(rows, laggard.sym) : undefined,
  };
}

/**
 * Average the REAL per-row history series (R2-F1). Returns undefined unless
 * at least two rows carry a usable series, so the KPI ribbon's aggregate
 * spark either shows real data or nothing at all.
 */
function aggregateHistory(rows: WEIRow[]): number[] | undefined {
  const series = rows
    .map((r) => (Array.isArray(r.history) && r.history.length >= 4 ? r.history.slice(-22) : null))
    .filter((s): s is number[] => s !== null);
  if (series.length < 2) return undefined;
  const len = Math.min(...series.map((s) => s.length));
  const out: number[] = [];
  for (let i = 0; i < len; i += 1) {
    let sum = 0;
    for (const s of series) sum += s[s.length - len + i];
    out.push(sum / series.length);
  }
  return out;
}

/** Real per-symbol history only — undefined when that row carries none. */
function rowHistory(rows: WEIRow[], seed: string): number[] | undefined {
  const found = rows.find(
    (r) => (r.symbol ?? r.ticker) === seed && Array.isArray(r.history) && r.history.length >= 4,
  );
  return found?.history ? found.history.slice(-22) : undefined;
}

function trendForLabel(rows: WEIRow[], seed: string): number[] {
  // Use existing history if any row carries it; else generate a stable
  // pseudo-trend from a string seed so each card gets a unique line.
  const found = rows.find((r) => (r.symbol ?? r.ticker) === seed && Array.isArray(r.history));
  if (found?.history?.length) return found.history.slice(-22);
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 1009;
  const out: number[] = [];
  let v = 50;
  for (let i = 0; i < 22; i++) {
    const x = Math.sin((i + h) * 0.65) * 6 + Math.cos((i * 0.32 + h) * 1.05) * 4;
    v = Math.max(20, Math.min(80, v + x * 0.55));
    out.push(v);
  }
  return out;
}

function trendSeries(row: WEIRow): number[] {
  if (Array.isArray(row.history) && row.history.length >= 4) {
    return row.history.slice(-12);
  }
  return trendForLabel([], row.symbol ?? row.ticker ?? row.name ?? "row").slice(-10);
}

function KPIRibbon({ stats, stamp }: { stats: DerivedStats; stamp: string }) {
  if (!stats.count) return null;
  const breadthPct = stats.count
    ? Math.round((stats.advancers / stats.count) * 100)
    : 0;
  return (
    <section
      style={kpiGridStyle}
      className="terminal-grid-numeric"
      aria-label="WEI KPI ribbon"
    >
      <StatCard
        label="Aggregate Δ"
        value={`${stats.weightedChange >= 0 ? "+" : ""}${stats.weightedChange.toFixed(2)}%`}
        caption={`AS OF ${stamp} UTC · ${stats.count} idx`}
        tone={stats.weightedChange >= 0 ? "positive" : "negative"}
        trend={stats.trend}
      />
      <StatCard
        label="Breadth"
        value={`${stats.advancers} / ${stats.decliners}`}
        caption={`${breadthPct}% advancers`}
        tone={stats.advancers >= stats.decliners ? "positive" : "negative"}
        trend={stats.trend}
      />
      <StatCard
        label="Leader"
        value={stats.leader?.sym ?? formatMissing}
        caption={
          stats.leader
            ? `${stats.leader.chg >= 0 ? "+" : ""}${stats.leader.chg.toFixed(2)}% · ${truncate(stats.leader.name, 18)}`
            : formatMissing
        }
        tone="positive"
        trend={stats.leaderTrend}
      />
      <StatCard
        label="Laggard"
        value={stats.laggard?.sym ?? formatMissing}
        caption={
          stats.laggard
            ? `${stats.laggard.chg.toFixed(2)}% · ${truncate(stats.laggard.name, 18)}`
            : formatMissing
        }
        tone="negative"
        trend={stats.laggardTrend}
      />
    </section>
  );
}

function RegionChip({ region }: { region: string }) {
  const code = region.slice(0, 3).toUpperCase();
  return (
    <span style={regionChip}>
      <span aria-hidden style={regionDot} />
      <span className="u-mono">{code}</span>
    </span>
  );
}

function DayRangeBar({ row }: { row: WEIRow }) {
  const last = row.last ?? row.price ?? 0;
  const lo = row.low ?? 0;
  const hi = row.high ?? 0;
  const span = hi - lo;
  const pct = span > 0 ? Math.max(0, Math.min(100, ((last - lo) / span) * 100)) : 50;
  return (
    <span style={rangeWrap} className="terminal-grid-numeric">
      <span style={rangeLabel}>{fmtIndex(lo)}</span>
      <span style={rangeTrack}>
        <span style={{ ...rangeFill, left: `${pct}%` }} aria-hidden />
      </span>
      <span style={rangeLabel}>{fmtIndex(hi)}</span>
    </span>
  );
}

function normalizeRows(payload: unknown): WEIRow[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload as WEIRow[];
  if (typeof payload === "object") {
    const o = payload as Record<string, unknown>;
    const items = o.items ?? o.rows ?? o.indices ?? null;
    if (Array.isArray(items)) return items as WEIRow[];
  }
  return [];
}

function statusNotice(
  payload: unknown,
  metadata: Record<string, unknown> | undefined,
): { title: string; body: string } | null {
  if (!payload || typeof payload !== "object") return null;
  const o = payload as Record<string, unknown>;
  const status = String(o.status ?? "").toLowerCase();
  // A deterministic model envelope is labelled by ModelDataBadge + the model
  // pill; it is not a degraded provider outage, so no outage banner.
  if (status === "model") return null;
  const degraded = Boolean(metadata?.fallback || metadata?.degraded);
  // Honesty fix: a healthy live snapshot (status "ok"/"" and not degraded)
  // must NOT raise a "Degraded WEI snapshot" notice. Only surface the
  // banner for genuinely non-OK or degraded payloads.
  const okStatus = status === "" || status === "ok";
  if (okStatus && !degraded) return null;
  const reason = String(
    o.reason ?? "Live quote provider did not return a complete WEI snapshot.",
  );
  const model = degraded
    ? "Model rows are labelled as model, not live market quotes."
    : "";
  return {
    title:
      status === "provider_unavailable"
        ? "Provider unavailable"
        : "Degraded WEI snapshot",
    body: [reason, model].filter(Boolean).join(" "),
  };
}

/** Stable, prominent "model data — not live" banner. */
function ModelDataBadge() {
  return (
    <div className="wei-model-badge" role="status" aria-label="Model data — not live">
      <span className="wei-model-badge__dot" aria-hidden />
      <strong>Model data — not live</strong>
      <span className="u-text-secondary">
        These rows are a deterministic world-index model, not live market quotes.
      </span>
    </div>
  );
}

// ── Sort ────────────────────────────────────────────────────────────────
type SortKey = "last" | "change" | "change_pct";
type SortDir = "ascending" | "descending" | "none";

function rowChange(r: WEIRow): number | undefined {
  if (r.change != null && Number.isFinite(r.change)) return r.change;
  const last = r.last ?? r.price;
  const prev = r.prev_close;
  if (last == null || prev == null) return undefined;
  return last - prev;
}

/**
 * Δ vs previous close in PERCENT. Prefers the provider's `change_pct`
 * (already computed against the previous close in the backend) and falls
 * back to deriving it from `last`/`prev_close` only when the payload omits
 * it but carries both ends — never invented, `—` otherwise.
 */
function rowChangePct(r: WEIRow): number | undefined {
  const direct = r.change_pct ?? r.changePercent;
  if (direct != null && Number.isFinite(direct)) return direct;
  const last = r.last ?? r.price;
  const prev = r.prev_close;
  if (last == null || prev == null || prev === 0) return undefined;
  if (!Number.isFinite(last) || !Number.isFinite(prev)) return undefined;
  return (last / prev - 1) * 100;
}

function sortValue(r: WEIRow, key: SortKey): number | undefined {
  if (key === "last") return r.last ?? r.price;
  if (key === "change") return rowChange(r);
  return rowChangePct(r);
}

function sortRows(rows: WEIRow[], key: SortKey, dir: SortDir): WEIRow[] {
  if (dir === "none") return rows;
  const factor = dir === "ascending" ? 1 : -1;
  // Stable sort; missing values always sink to the bottom regardless of dir.
  return [...rows]
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const va = sortValue(a.r, key);
      const vb = sortValue(b.r, key);
      const aMissing = va == null || !Number.isFinite(va);
      const bMissing = vb == null || !Number.isFinite(vb);
      if (aMissing && bMissing) return a.i - b.i;
      if (aMissing) return 1;
      if (bMissing) return -1;
      if (va !== vb) return (va < vb ? -1 : 1) * factor;
      return a.i - b.i;
    })
    .map((x) => x.r);
}

// ── Data honesty helpers ─────────────────────────────────────────────────
/** True when a row carries a usable real intraday series. */
function hasRealHistory(r: WEIRow): boolean {
  return Array.isArray(r.history) && r.history.length >= 4;
}

/** Extract server data-freshness (`as_of`) as an HH:MM UTC stamp, if present. */
function extractAsOf(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const raw = (payload as Record<string, unknown>).as_of;
  if (typeof raw !== "string" || !raw) return undefined;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString().slice(11, 16);
}

/**
 * Detect model / fallback data: the deterministic world-index template the
 * backend returns when the live provider is unavailable. Treated as model
 * when the metadata flags it degraded/fallback, the payload source mode is
 * the template, or every row is explicitly market_state "model".
 */
function isModelData(
  rows: WEIRow[],
  payload: unknown,
  metadata: Record<string, unknown> | undefined,
): boolean {
  if (metadata?.degraded === true || metadata?.fallback === true) return true;
  const o = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const mode = String(o.source_mode ?? "").toLowerCase();
  if (mode === "world_index_template") return true;
  if (String(o.status ?? "").toLowerCase() === "provider_unavailable") return true;
  if (rows.length && rows.every((r) => (r.market_state ?? "").toLowerCase() === "model")) {
    return true;
  }
  return false;
}

function StatusNotice({ notice }: { notice: { title: string; body: string } }) {
  return (
    <div style={noticeStyle}>
      <strong className="u-text-warn">{notice.title}</strong>
      <span className="u-text-secondary">{notice.body}</span>
    </div>
  );
}

function IndexPerformanceStrip({
  rows,
  onPick,
}: {
  rows: WEIRow[];
  onPick?: (symbol: string) => void;
}) {
  // Honesty (audit A3 WEI M): a row with no change data must NOT paint as a
  // confident 0.00% tile. Rows without a finite change are skipped entirely —
  // the strip is a performance view, and "no data" has no performance.
  const points = rows
    .map((row) => {
      const raw = row.change_pct ?? row.changePercent;
      return {
        symbol: row.symbol ?? row.ticker ?? "-",
        name: row.name ?? row.symbol ?? row.ticker ?? "-",
        change: typeof raw === "number" && Number.isFinite(raw) ? raw : null,
        state: row.market_state ?? "-",
      };
    })
    .filter(
      (p): p is { symbol: string; name: string; change: number; state: string } =>
        p.change != null,
    )
    .slice(0, 16);
  if (!points.length) return null;
  // UA-HIGH-12: stack-safe.
  const maxAbs = maxAbsOf(points.map((p) => p.change), 1);
  return (
    <section style={indexStrip} aria-label="World index performance strip">
      {points.map((point) => {
        const intensity = 0.18 + Math.min(Math.abs(point.change) / maxAbs, 1) * 0.5;
        const tone = point.change >= 0 ? "var(--positive)" : "var(--negative)";
        const bg = `color-mix(in srgb, ${tone} ${(intensity * 100).toFixed(0)}%, transparent)`;
        const sign = point.change >= 0 ? "+" : "";
        const pickable = Boolean(onPick && point.symbol && point.symbol !== "-");
        return (
          <button
            key={point.symbol}
            type="button"
            className="wei-index-tile"
            disabled={!pickable}
            aria-label={`${point.symbol} ${sign}${point.change.toFixed(2)}%`}
            onClick={() => pickable && onPick?.(point.symbol)}
            style={{
              ...indexTile,
              ["--wei-bg" as string]: bg,
              ["--wei-tone" as string]: tone,
            }}
          >
            <strong className="wei-index-tile__sym">
              {displaySymbol(point.symbol)}
            </strong>
            <span className="u-text-secondary u-text-10">{truncate(point.name, 16)}</span>
            <b className="wei-index-tile__chg terminal-grid-numeric">
              {sign}
              {point.change.toFixed(2)}%
            </b>
            <small className="wei-index-tile__state">{point.state}</small>
          </button>
        );
      })}
    </section>
  );
}

/**
 * Index-level numeric formatter — thin wrapper over the shared
 * {@link formatNumber} helper pinned to 2 decimals (DRY; replaces the old
 * local `fmtNum`). Missing values render the shared {@link formatMissing}
 * sentinel.
 */
function fmtIndex(v: number | undefined | null): string {
  return formatNumber(v, 2);
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/**
 * Yahoo index tickers carry a leading caret ("^N225") that reads like an
 * up-arrow glyph in the tiles — users reported "falling markets show an up
 * sign". Strip it for DISPLAY only; navigation and quote lookups keep the
 * raw symbol.
 */
function displaySymbol(sym: string): string {
  return sym.startsWith("^") ? sym.slice(1) : sym;
}

const tabBarStyle: CSSProperties = {
  padding: "8px 14px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
};

// P4: responsive KPI ribbon — wraps to fewer columns in a narrow pane
// instead of squeezing four fixed columns.
const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
  gap: 10,
};

const indexStrip: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(118px, 1fr))",
  gap: 6,
};

const indexTile: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  minHeight: 72,
  padding: "8px 10px",
  display: "grid",
  gap: 2,
  color: "var(--text-primary)",
  fontVariantNumeric: "tabular-nums",
  transition: "transform var(--motion-base), border-color var(--motion-base)",
};

const noticeStyle: CSSProperties = {
  border: "1px solid color-mix(in srgb, var(--warn) 40%, transparent)",
  background: "var(--warn-soft)",
  borderRadius: "var(--radius-sm)",
  padding: "9px 10px",
  display: "grid",
  gap: 4,
};

const regionChip: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  padding: "1px 7px",
  height: 18,
  borderRadius: 9,
  background: "var(--surface-3)",
  fontSize: "var(--font-size-2xs)",
  fontWeight: 600,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--text-secondary)",
};

const regionDot: CSSProperties = {
  width: 5,
  height: 5,
  borderRadius: 3,
  background: "var(--accent)",
  boxShadow: "0 0 6px var(--accent)",
};

const rangeWrap: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
};

const rangeLabel: CSSProperties = {
  flex: "0 0 auto",
};

const rangeTrack: CSSProperties = {
  position: "relative",
  flex: "1 1 auto",
  minWidth: 38,
  height: 4,
  background: "var(--surface-3)",
  borderRadius: 999,
};

const rangeFill: CSSProperties = {
  position: "absolute",
  top: -1,
  width: 6,
  height: 6,
  borderRadius: 3,
  background: "var(--accent)",
  transform: "translateX(-50%)",
  boxShadow: "0 0 6px var(--accent)",
};
