/**
 * GP / TECH — Price chart + technical indicator rail.
 *
 * The chart itself is rendered by the in-house showMe chart engine
 * (`@/chart/Chart`), which owns the timeframe/type pickers, the searchable
 * indicator picker, zoom/pan and theming. GP keeps the function payload
 * (range/interval) that feeds the header strip, key-level rail and footer,
 * plus the resizable frame, the 52-week rail and the honest transport pills.
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { useLiveQuote } from "@/lib/market-data";
import type { TransportState } from "@/lib/market-data";
import {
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
  StatusSection,
  StatusDivider,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { maxOf, minOf } from "@/lib/maxOf";
import { SymbolBar } from "@/shell/SymbolBar";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { Chart } from "@/chart/Chart";
import { buildPositionLines } from "@/chart/position-lines";
import { usePortfolioStore } from "@/lib/portfolio-store";
import { useTradingStore } from "@/lib/trading-store";
import { ChartTradeTicket } from "./ChartTradeTicket";
import { loadLayout } from "@/chart/chart-layout";
import { timeframeById } from "@/chart/timeframes";
import { formatPrice } from "@/lib/format";
import { safeHref } from "@/lib/safe-href";

interface OHLCRow {
  date?: string;
  ts?: string;
  time?: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

interface GPData {
  ohlcv?: OHLCRow[] | Record<string, unknown>;
  [key: string]: unknown;
}

const RANGES = [
  { id: "1M", label: "1M", days: 30 },
  { id: "3M", label: "3M", days: 90 },
  { id: "6M", label: "6M", days: 180 },
  { id: "1Y", label: "1Y", days: 365 },
  { id: "5Y", label: "5Y", days: 365 * 5 },
  { id: "MAX", label: "Max", days: 365 * 25 },
] as const;
type RangeId = (typeof RANGES)[number]["id"];
const RANGE_IDS = RANGES.map((r) => r.id);

const INTERVALS = [
  { id: "1m", label: "1m" },
  { id: "5m", label: "5m" },
  { id: "15m", label: "15m" },
  { id: "1h", label: "1h" },
  { id: "4h", label: "4h" },
  { id: "1d", label: "1D" },
  { id: "1w", label: "1W" },
] as const;
type IntervalId = (typeof INTERVALS)[number]["id"];
const INTERVAL_IDS = INTERVALS.map((i) => i.id);

// Floor for the bars requested from the engine. The engine caps history at
// 20k bars; `barsForWindow` raises the request so a window is not cut short.
const DEFAULT_BARS = 1000;
const MAX_REQUEST_BARS = 20_000;
// Below this share of the requested window the subtitle states the real span.
const SPAN_TOLERANCE = 0.9;

const INTERVAL_SECONDS: Record<IntervalId, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14_400,
  "1d": 86_400,
  "1w": 604_800,
};

/**
 * Bars to request for a window: the window's span at the interval, five
 * trading days in seven, with DEFAULT_BARS as the floor. Provider limits
 * (e.g. Yahoo's 7-day 1m history) are still reported by the engine.
 */
export function barsForWindow(days: number, interval: string): number {
  // GP#5: the timeframe may be any chart id; unknown ones use the chart catalog's seconds.
  const known: Partial<Record<string, number>> = INTERVAL_SECONDS;
  const seconds = known[interval] ?? timeframeById(interval)?.seconds ?? 86_400;
  const needed = Math.ceil(((days * 86_400) / seconds) * (5 / 7)) + 10;
  return Math.min(MAX_REQUEST_BARS, Math.max(DEFAULT_BARS, needed));
}

/** Epoch seconds of a candle, or null when its time is unknown. */
function candleSeconds(row: OHLCRow): number | null {
  const raw = row.time ?? row.date ?? row.ts;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw >= 10_000_000_000 ? raw / 1000 : raw;
  }
  if (typeof raw === "string" && raw.length) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed / 1000 : null;
  }
  return null;
}

/** Calendar days between the first and last candle, or null when unknown. */
function spanDaysOf(rows: OHLCRow[]): number | null {
  if (rows.length < 2) return null;
  const first = candleSeconds(rows[0]);
  const last = candleSeconds(rows[rows.length - 1]);
  if (first == null || last == null) return null;
  return (last - first) / 86_400;
}

type ChartStyle = "candle" | "line" | "area";

/**
 * The engine's timeframe catalog is case-sensitive in ways GP's ids were
 * not: "1d"/"1w" (GP) map to the engine's "1D"/"1W", while "1m" (minute)
 * and "1M" (month) stay distinct instruments.
 */
function mapInterval(interval: IntervalId): string {
  if (interval === "1d") return "1D";
  if (interval === "1w") return "1W";
  return interval;
}

/**
 * GP#5: the price engine's interval id for a chart timeframe id, or null when
 * the engine serves no such history. Never a substitute: the engine's
 * normaliser turns an unknown id into daily bars and "1M" (month) into "1m"
 * (minute), so an unmapped id must withhold the rail instead of being sent.
 * 2h and 3m are left out on purpose: the engine's Yahoo leg has no such
 * interval and falls back to daily bars without saying so.
 */
const ENGINE_INTERVAL_BY_CHART_ID: Readonly<Record<string, string>> = {
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1h",
  "4h": "4h",
  "1D": "1d",
  "1W": "1w",
  "1M": "1mo",
};
function payloadIntervalFor(chartId: string): string | null {
  return Object.prototype.hasOwnProperty.call(ENGINE_INTERVAL_BY_CHART_ID, chartId)
    ? ENGINE_INTERVAL_BY_CHART_ID[chartId]
    : null;
}

/** GP's historical default chart style, mapped to the engine vocabulary. */
const GP_CHART_STYLE: ChartStyle = "candle";

function mapStyle(style: ChartStyle): "candles" | "line" | "area" {
  return style === "candle" ? "candles" : style;
}

export function GPPane({ code, symbol }: FunctionPaneProps) {
  // 2026-05-11 hotfix: default-symbol fallback so palette-cold GP renders.
  const effectiveSymbol = symbol || defaultSymbolForFunction(code);
  const [range, setRange] = usePersistentOption<RangeId>(
    `showme.${code.toLowerCase()}-range`,
    RANGE_IDS,
    "1Y",
  );
  // GP#5: the chart owns the live timeframe. The persisted GP interval only
  // seeds the chart's default; the timeframe in use is the chart's own saved
  // layout for this surface, or what the chart reports on mount and on change.
  const [persistedInterval] = usePersistentOption<IntervalId>(
    `showme.${code.toLowerCase()}-interval`,
    INTERVAL_IDS,
    "1d",
  );
  const [interval, setChartInterval] = useState<string>(
    () =>
      loadLayout(effectiveSymbol, undefined, code.toUpperCase())?.interval ??
      mapInterval(persistedInterval),
  );
  const payloadInterval = payloadIntervalFor(interval);
  const days = useMemo(
    () => RANGES.find((r) => r.id === range)?.days ?? 365,
    [range],
  );
  const { state, data, error, refetch } = useFunction<GPData>({
    code,
    symbol: effectiveSymbol,
    // GP#5: a timeframe the engine does not serve is not requested at all.
    enabled: !!effectiveSymbol && payloadInterval != null,
    params: {
      days,
      range,
      interval: payloadInterval ?? "",
      bars: barsForWindow(days, interval),
    },
  });

  // GP#5: the engine states the interval it actually served; a different one
  // means the rail would be computed from another timeframe, so it is withheld.
  const engineReported = (data as { metadata?: { interval?: unknown } } | undefined)
    ?.metadata?.interval;
  const engineMismatch =
    payloadInterval != null &&
    typeof engineReported === "string" &&
    engineReported !== payloadInterval
      ? engineReported
      : null;
  const engineUnavailable = payloadInterval == null || engineMismatch != null;

  const ohlc = useMemo(
    () => (engineMismatch ? [] : normalizeOHLC(data?.data?.ohlcv)),
    [data, engineMismatch],
  );
  // Full series incl. the indicator warm-up before the window; the rail's
  // RSI/MACD/ATR read it so they are not computed from the window's first bar.
  const warmupOhlc = useMemo(
    () =>
      engineMismatch
        ? []
        : normalizeOHLC(
            (data?.data as { indicator_ohlcv?: GPData["ohlcv"] } | undefined)
              ?.indicator_ohlcv,
          ),
    [data, engineMismatch],
  );
  const spanDays = useMemo(() => spanDaysOf(ohlc), [ohlc]);
  const spanShort =
    spanDays != null && spanDays < days * SPAN_TOLERANCE;

  const last = ohlc[ohlc.length - 1];
  const prev = ohlc[ohlc.length - 2];
  const lastClose = last ? Number(last.close) : null;
  const prevClose = prev ? Number(prev.close) : null;
  const change = lastClose != null && prevClose != null ? lastClose - prevClose : null;
  const changePct =
    lastClose != null && prevClose ? ((lastClose - prevClose) / prevClose) * 100 : null;

  const sparkValues = useMemo(() => {
    if (!ohlc.length) return [] as number[];
    return ohlc
      .slice(-32)
      .map((c) => Number(c.close))
      .filter((v) => Number.isFinite(v));
  }, [ohlc]);

  const computed = useMemo(
    () => computeIndicators(warmupOhlc.length ? warmupOhlc : ohlc),
    [warmupOhlc, ohlc],
  );
  const stats = useMemo(() => {
    if (!ohlc.length) return null;
    const highs = ohlc.map((c) => Number(c.high));
    const lows = ohlc.map((c) => Number(c.low));
    // UA-CRITICAL-01: stack-safe; OHLC arrays cross ~100k on intraday history.
    return {
      high: maxOf(highs),
      low: minOf(lows),
      n: ohlc.length,
    };
  }, [ohlc]);

  // GP-specific news is not wired into the backend yet. Until the news plug
  // lands we surface an honest empty state instead of fabricating headlines.
  // See S03-R: no mock news is allowed in the chart pane.
  const newsItems: { headline: string; ts: string; url?: string }[] = [];
  const newsState: "empty" | "loading" | "ok" = "empty";
  const provider = data?.sources?.[0] ?? "pending";
  // GP wire-truth: the alias now emits 52-week provider meta + a
  // `deep_history` flag; when the winning provider carries neither the rail
  // labels range extremes honestly and the history chip reads "windowed".
  const payloadExtras = data?.data as
    | {
        deep_history?: boolean;
        fifty_two_week_high?: number | null;
        fifty_two_week_low?: number | null;
      }
    | undefined;
  const deepHistory = payloadExtras?.deep_history === true;
  const week52High =
    typeof payloadExtras?.fifty_two_week_high === "number" &&
    Number.isFinite(payloadExtras.fifty_two_week_high)
      ? payloadExtras.fifty_two_week_high
      : null;
  const week52Low =
    typeof payloadExtras?.fifty_two_week_low === "number" &&
    Number.isFinite(payloadExtras.fifty_two_week_low)
      ? payloadExtras.fifty_two_week_low
      : null;
  const week52 =
    week52High != null && week52Low != null
      ? { high: week52High, low: week52Low }
      : null;

  // S03-R: the pane keeps a live quote subscription so the header strip can
  // show a real transport state and the current price without waiting for the
  // next function refetch. The chart itself is refreshed by the engine.
  const liveQuote = useLiveQuote(effectiveSymbol, { enabled: !!effectiveSymbol });
  const transportState: TransportState = liveQuote.transportState;
  const isStale =
    !!liveQuote.snapshot &&
    typeof liveQuote.freshnessMs === "number" &&
    liveQuote.stale;
  const isRefreshing = state === "ok" && (liveQuote.refreshing ?? false);
  const isOffline =
    transportState === "offline" || transportState === "error";
  const isReconnecting =
    transportState === "reconnecting" ||
    transportState === "connecting" ||
    transportState === "stale";
  const snapshotOnly = state === "ok" && ohlc.length === 0 && !!liveQuote.snapshot;
  const liveTickPrice = liveQuote.lastTick?.price ?? null;

  /* Open positions and working orders on this symbol, across every
     connected account, drawn as locked lines; right-click Buy / Sell opens
     the chart ticket (the confirm modal still gates every order). */
  const portfolioGroups = usePortfolioStore((s) => s.groups);
  const portfolioFetchedAt = usePortfolioStore((s) => s.lastFetchedAt);
  const portfolioLoading = usePortfolioStore((s) => s.loading);
  const portfolioError = usePortfolioStore((s) => s.error);
  const loadPortfolio = usePortfolioStore((s) => s.loadPortfolio);
  useEffect(() => {
    if (!portfolioFetchedAt && !portfolioLoading && !portfolioError) void loadPortfolio();
    // One read when the pane mounts; PORT and order fills refresh the store after that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const lastResult = useTradingStore((s) => s.lastResult);
  useEffect(() => {
    if (lastResult?.ok && lastResult.kind === "submit") void loadPortfolio();
  }, [lastResult, loadPortfolio]);
  const markPrice = liveTickPrice ?? liveQuote.snapshot?.price ?? null;
  const positionLines = useMemo(
    () => (effectiveSymbol ? buildPositionLines(effectiveSymbol, portfolioGroups, markPrice) : []),
    [effectiveSymbol, portfolioGroups, markPrice],
  );
  const [chartTrade, setChartTrade] = useState<{ side: "buy" | "sell"; price: number } | null>(null);

  const chartFrame = (
    <ResizableChartFrame
      storageId={`${code.toUpperCase()}.price`}
      /* The frame holds the toolbar and the indicator tabs as well as the
         canvas, so half the window is what leaves a real chart — a third
         of the window left a strip once the canvas was sized to its true
         box. A size the user dragged still wins. */
      defaultHeight={{ vh: 0.5, max: 1000, min: 360 }}
      minWidth={420}
      minHeight={320}
      maxHeight={1200}
      style={chartSurfaceStyle}
      ariaLabel="Resize chart"
    >
      <Chart
        symbol={effectiveSymbol}
        fill
        layoutScope={code.toUpperCase()}
        initialInterval={mapInterval(persistedInterval)}
        onIntervalChange={setChartInterval}
        initialType={mapStyle(GP_CHART_STYLE)}
        positionLines={positionLines}
        onTradeAtPrice={(side, price) => setChartTrade({ side, price })}
      />
      {chartTrade && effectiveSymbol && (
        <ChartTradeTicket
          key={`${chartTrade.side}-${chartTrade.price}`}
          symbol={effectiveSymbol}
          side={chartTrade.side}
          price={chartTrade.price}
          lastPrice={markPrice}
          onClose={() => setChartTrade(null)}
        />
      )}
    </ResizableChartFrame>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Price${effectiveSymbol ? ` — ${effectiveSymbol}` : ""}`}
          subtitle={`${range} · ${interval} · ${
            engineUnavailable ? "rail withheld" : `${ohlc.length} candles`
          }${
            spanShort && spanDays != null
              ? ` · shows ${spanDays.toFixed(1)} days of ${range}`
              : ""
          }`}
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} />
              <button type="button" className="btn btn--ghost" onClick={refetch} disabled={state === "loading" || !effectiveSymbol} title="Run price graph">
                {state === "loading" ? "Running…" : "Run"}
              </button>
            </FunctionControlGroup>
          }
        />
        <SymbolBar code={code} symbol={effectiveSymbol} />

        {/* Symbol header strip */}
        {symbol && (
          <div style={symbolStripStyle}>
            <div
              className="u-flex u-items-center u-gap-12 u-min-w-0"
            >
              <span style={tickerStyle}>{symbol}</span>
              <Pill tone="muted" variant="soft" withDot={false}>
                {timeframeById(interval)?.label ?? interval.toUpperCase()}
              </Pill>
              {state === "ok" && transportState === "live" && (
                <span data-testid="gp-transport-pill" data-state="live">
                  <Pill tone="positive" variant="soft">RT LIVE</Pill>
                </span>
              )}
              {state === "ok" && isReconnecting && (
                <span data-testid="gp-transport-pill" data-state={transportState}>
                  <Pill tone="warn" variant="soft">
                    {transportState === "stale" ? "STALE" : "RECONNECTING"}
                  </Pill>
                </span>
              )}
              {state === "ok" && isOffline && (
                <span data-testid="gp-transport-pill" data-state="offline">
                  <Pill tone="negative" variant="soft">OFFLINE</Pill>
                </span>
              )}
              {snapshotOnly && (
                <span data-testid="gp-snapshot-only">
                  <Pill tone="warn" variant="soft">SNAPSHOT ONLY</Pill>
                </span>
              )}
              {isStale && !isOffline && (
                <span data-testid="gp-stale">
                  <Pill tone="warn" variant="soft">STALE</Pill>
                </span>
              )}
              {isRefreshing && (
                <span data-testid="gp-refreshing">
                  <Pill tone="accent" variant="soft">REFRESHING</Pill>
                </span>
              )}
            </div>
            <div className="u-flex u-items-center u-gap-14">
              {/*
               * S12 GP truth: when the live transport is actually open
               * (`transportState === "live"`) and a tick has landed,
               * show that tick — not the candle-frozen `lastClose`. The
               * engine already reflects the tick on the canvas; the header
               * must mirror it or the surface lies. We keep the
               * historical `lastClose` as a fallback so the header
               * doesn't blank between refreshes when the channel hasn't
               * delivered a first tick yet.
               */}
              {(() => {
                const displayPrice =
                  transportState === "live" && liveTickPrice != null
                    ? liveTickPrice
                    : lastClose;
                const displayChange =
                  transportState === "live" &&
                  liveTickPrice != null &&
                  prevClose != null
                    ? liveTickPrice - prevClose
                    : change;
                const displayChangePct =
                  transportState === "live" &&
                  liveTickPrice != null &&
                  prevClose
                    ? ((liveTickPrice - prevClose) / prevClose) * 100
                    : changePct;
                return (
                  <>
                    {displayPrice != null && (
                      <span
                        style={lastPriceStyle}
                        data-testid="gp-display-price"
                        data-live={transportState === "live" && liveTickPrice != null ? "1" : "0"}
                      >
                        {fmtNum(displayPrice)}
                      </span>
                    )}
                    {displayChangePct != null && (
                      <DeltaChip
                        value={displayChangePct}
                        format="percent"
                        fractionDigits={2}
                      />
                    )}
                    {displayChange != null && (
                      <span style={changeAbsStyle}>
                        {displayChange >= 0 ? "+" : ""}
                        {fmtNum(displayChange)}
                      </span>
                    )}
                  </>
                );
              })()}
              {last && (
                <div style={ohlcMiniStyle}>
                  <span>
                    <em>O</em>
                    {fmtNum(last.open)}
                  </span>
                  <span>
                    <em>H</em>
                    {fmtNum(last.high)}
                  </span>
                  <span>
                    <em>L</em>
                    {fmtNum(last.low)}
                  </span>
                  <span>
                    <em>C</em>
                    {fmtNum(last.close)}
                  </span>
                </div>
              )}
              {sparkValues.length > 1 && (
                <Sparkline
                  values={sparkValues}
                  width={88}
                  height={26}
                  tone={(changePct ?? 0) >= 0 ? "positive" : "negative"}
                />
              )}
            </div>
          </div>
        )}

        {/*
         * Toolbar — RANGE drives the function payload behind the header
         * stats and the key-level rail. Timeframe / chart type / indicators
         * are owned by the chart engine's own toolbar, so their chip rows
         * are gone.
         */}
        <div style={toolbarRowStyle}>
          <div style={toolbarSegmentStyle}>
            <span style={toolbarLabelStyle}>RANGE</span>
            <PillRow
              items={RANGES.map((r) => ({ id: r.id, label: r.label }))}
              active={range}
              onChange={(id) => setRange(id as RangeId)}
            />
          </div>
        </div>

        <PaneBody className="u-p-0 u-flex u-min-h-0">
          {!effectiveSymbol ? (
            <Empty title="Pick a symbol" body="GP needs a ticker." icon="⌖" />
          ) : engineUnavailable ? (
            <div style={chartLayoutStyle}>
              <div style={chartCanvasWrapStyle}>{chartFrame}</div>
              <Empty
                title={
                  engineMismatch
                    ? "Rail withheld"
                    : `No ${timeframeById(interval)?.label ?? interval} price history`
                }
                body={
                  engineMismatch
                    ? `GP asked the price engine for ${payloadInterval} bars and it reported ${engineMismatch}. Header statistics and indicators are withheld rather than computed from another interval.`
                    : `The price engine serves no ${timeframeById(interval)?.label ?? interval} history, so header statistics and indicators are withheld instead of computed from another interval. The chart still shows its own bars.`
                }
              />
            </div>
          ) : state === "loading" || state === "idle" ? (
            <div className="u-p-14 u-flex-1">
              <Skeleton height={400} />
            </div>
          ) : state === "error" ? (
            <Empty
              title="Function error"
              body={error?.message ?? "—"}
              icon="!"
              action={
                <button onClick={refetch} className="btn">
                  Retry
                </button>
              }
            />
          ) : ohlc.length === 0 ? (
            <Empty title="No price data" body="Function returned no candles." />
          ) : (
            <div style={chartLayoutStyle}>
              <div style={chartCanvasWrapStyle}>
                {chartFrame}
              </div>
              <RightRail
                stats={stats}
                week52={week52}
                computed={computed}
                news={newsItems}
                newsState={newsState}
                symbol={symbol ?? ""}
              />
            </div>
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="O" value={fmtNum(last?.open)} tone="neutral" />
          <StatusSection label="H" value={fmtNum(last?.high)} tone="positive" />
          <StatusSection label="L" value={fmtNum(last?.low)} tone="negative" />
          <StatusSection label="C" value={fmtNum(last?.close)} tone="neutral" />
          <StatusSection label="V" value={fmtVolume(last?.volume)} tone="muted" />
          <StatusDivider />
          <StatusSection label="provider" value={provider} tone="muted" />
          <StatusSection
            withDot
            tone="muted"
            label="history"
            value={deepHistory ? "deep" : "windowed"}
            title={
              deepHistory
                ? "Winner raced against every provider's deepest reach"
                : "Adapter fallback window (deep race unavailable)"
            }
          />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
            tone="muted"
          />
          {data?.warnings?.length ? (
            <StatusSection
              tone="warn"
              withDot
              label="warn"
              value={String(data.warnings.length)}
            />
          ) : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

function PillRow({
  items,
  active,
  onChange,
}: {
  items: readonly { id: string; label: string }[];
  active: string;
  onChange: (id: string) => void;
}) {
  return (
    <div style={pillRowContainerStyle}>
      {items.map((it) => {
        const isActive = it.id === active;
        return (
          <button
            key={it.id}
            type="button"
            onClick={() => onChange(it.id)}
            style={{
              ...pillButtonStyle,
              background: isActive ? "var(--accent)" : "transparent",
              color: isActive ? "var(--accent-on)" : "var(--text-secondary)",
              fontWeight: isActive ? 700 : 500,
            }}
          >
            {it.label}
          </button>
        );
      })}
    </div>
  );
}

function RightRail({
  stats,
  week52,
  computed,
  news,
  newsState,
  symbol,
}: {
  stats: { high: number; low: number; n: number } | null;
  week52: { high: number; low: number } | null;
  computed: ReturnType<typeof computeIndicators>;
  news: { headline: string; ts: string; url?: string }[];
  newsState: "empty" | "loading" | "ok";
  symbol: string;
}) {
  const support = stats ? stats.low + (stats.high - stats.low) * 0.236 : null;
  const resist = stats ? stats.low + (stats.high - stats.low) * 0.786 : null;
  // True 52-week extremes when the provider meta carried them; otherwise the
  // label is honest about being the selected range's high/low.
  const highLabel = week52 ? "52w high" : "Range high";
  const lowLabel = week52 ? "52w low" : "Range low";

  return (
    <aside style={rightRailStyle}>
      <RailSection title="Key levels">
        <RailKv
          label="Fib 23.6%"
          title="Fibonacci 23.6% retracement of the selected window's low-high range. A ratio, not a pivot or swing level."
          value={fmtNum(support)}
          tone="positive"
        />
        <RailKv
          label="Fib 78.6%"
          title="Fibonacci 78.6% retracement of the selected window's low-high range. A ratio, not a pivot or swing level."
          value={fmtNum(resist)}
          tone="negative"
        />
        <RailKv
          label={highLabel}
          value={fmtNum(week52?.high ?? stats?.high)}
          tone="positive"
        />
        <RailKv
          label={lowLabel}
          value={fmtNum(week52?.low ?? stats?.low)}
          tone="negative"
        />
      </RailSection>
      <RailSection title="Indicators">
        <IndicatorRow
          label="RSI(14)"
          value={computed.rsi != null ? computed.rsi.toFixed(1) : "—"}
          tone={
            computed.rsi == null
              ? "neutral"
              : computed.rsi > 70
                ? "negative"
                : computed.rsi < 30
                  ? "positive"
                  : "neutral"
          }
          spark={computed.rsiSpark}
        />
        <IndicatorRow
          label="MACD"
          value={computed.macd != null ? computed.macd.toFixed(3) : "—"}
          tone={
            computed.macd == null
              ? "neutral"
              : computed.macd >= 0
                ? "positive"
                : "negative"
          }
          spark={computed.macdSpark}
        />
        <IndicatorRow
          label="ATR(14)"
          value={computed.atr != null ? computed.atr.toFixed(2) : "—"}
          tone="accent"
          spark={computed.atrSpark}
        />
      </RailSection>
      <RailSection title={`News · ${symbol}`}>
        <div className="u-grid-gap-8" data-testid="gp-news">
          {newsState === "ok" && news.length > 0 ? (
            news.map((item, idx) => (
              <div key={idx} style={newsItemStyle}>
                {safeHref(item.url) ? (
                  <a
                    href={safeHref(item.url)}
                    target="_blank"
                    rel="noreferrer"
                    style={newsHeadlineStyle}
                  >
                    {item.headline}
                  </a>
                ) : (
                  <span style={newsHeadlineStyle}>{item.headline}</span>
                )}
                <span style={newsTimestampStyle}>{item.ts}</span>
              </div>
            ))
          ) : (
            <div data-testid="gp-news-empty" style={newsEmptyStyle}>
              <div style={newsEmptyTitleStyle}>News not wired</div>
              <div style={newsEmptyBodyStyle}>
                Per-symbol GP headlines aren't connected to a live source yet.
                Use NEWS or TOP for verified headlines.
              </div>
            </div>
          )}
        </div>
      </RailSection>
    </aside>
  );
}

function RailSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section style={railSectionStyle}>
      <div style={railSectionTitleStyle}>{title}</div>
      <div className="u-grid-gap-6">{children}</div>
    </section>
  );
}

function RailKv({
  label,
  value,
  tone = "neutral",
  title,
}: {
  label: string;
  value: string;
  tone?: "positive" | "negative" | "neutral" | "accent";
  title?: string;
}) {
  const color =
    tone === "positive"
      ? "var(--positive)"
      : tone === "negative"
        ? "var(--negative)"
        : tone === "accent"
          ? "var(--accent)"
          : "var(--text-primary)";
  return (
    <div style={railKvRowStyle} title={title}>
      <span style={railKvLabelStyle}>{label}</span>
      <span style={{ ...railKvValueStyle, color }}>{value}</span>
    </div>
  );
}

function IndicatorRow({
  label,
  value,
  tone,
  spark,
}: {
  label: string;
  value: string;
  tone: "positive" | "negative" | "neutral" | "accent";
  spark: number[];
}) {
  const color =
    tone === "positive"
      ? "var(--positive)"
      : tone === "negative"
        ? "var(--negative)"
        : tone === "accent"
          ? "var(--accent)"
          : "var(--text-primary)";
  return (
    <div style={indicatorRowStyle}>
      <span style={railKvLabelStyle}>{label}</span>
      {spark.length > 1 ? (
        <Sparkline
          values={spark}
          width={56}
          height={18}
          tone={tone === "neutral" ? "neutral" : tone}
        />
      ) : (
        <span aria-hidden className="u-w-56" />
      )}
      <span style={{ ...railKvValueStyle, color }}>{value}</span>
    </div>
  );
}

// ----- helpers -----

function normalizeOHLC(input: GPData["ohlcv"]): OHLCRow[] {
  if (!input) return [];
  if (Array.isArray(input)) return input as OHLCRow[];
  if (typeof input === "object") {
    return Object.entries(input as Record<string, unknown>)
      .map(([ts, row]) => ({
        ts,
        ...(row as Omit<OHLCRow, "ts">),
      }))
      .filter((r) => Number.isFinite(r.open));
  }
  return [];
}

function fmtNum(v: number | undefined | null): string {
  // Adaptive precision — sub-cent assets (PENGU $0.000620) keep digits
  // instead of collapsing to "0.0006" with maxFractionDigits:4.
  return formatPrice(v);
}

function fmtVolume(v: number | undefined | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (Math.abs(v) >= 1e3) return `${(v / 1e3).toFixed(2)}K`;
  return v.toFixed(0);
}

/**
 * EMA with alpha = 2/(period+1), seeded on the first observation (pandas
 * ewm(span, adjust=False)). This is the convention of the backend TECH
 * function, so the same window gives the same MACD in both places.
 */
export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  if (period <= 0) return values.map(() => null);
  const k = 2 / (period + 1);
  let prev: number | null = null;
  for (const value of values) {
    prev = prev == null ? value : value * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function lastDefined(values: (number | null)[]): number | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const value = values[i];
    if (value != null && Number.isFinite(value)) return value;
  }
  return null;
}

/** Wilder RSI, aligned to the close series (null before the first value). */
export function rsiSeries(closes: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (i <= period) {
      if (diff >= 0) gains += diff;
      else losses -= diff;
      if (i === period) {
        const rs = losses === 0 ? 100 : gains / losses;
        out[i] = 100 - 100 / (1 + rs);
        // Wilder seed is the simple AVERAGE of the first `period` gains and
        // losses. Carrying the sum made the recurrence 14x too large.
        gains /= period;
        losses /= period;
      }
    } else {
      const gain = diff >= 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      gains = (gains * (period - 1) + gain) / period;
      losses = (losses * (period - 1) + loss) / period;
      const rs = losses === 0 ? 100 : gains / losses;
      out[i] = 100 - 100 / (1 + rs);
    }
  }
  return out;
}

/**
 * True ATR — Wilder-smoothed average of the true range:
 *   TR = max(H−L, |H−prevC|, |L−prevC|)
 * Shared definition with HP and with the backend TECH function (ewm
 * alpha = 1/period, seeded on the first TR). The pre-fix GP "ATR" was the
 * mean absolute close change — no high/low, no gaps.
 */
function trueAtrSeries(
  rows: Array<{ high?: number; low?: number; close?: number }>,
  period = 14,
): (number | null)[] {
  const out: (number | null)[] = new Array(rows.length).fill(null);
  if (rows.length === 0) return out;
  let previousClose: number | null = null;
  let atr: number | null = null;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const high = row.high;
    const low = row.low;
    const close = row.close;
    if (
      high == null ||
      low == null ||
      !Number.isFinite(high) ||
      !Number.isFinite(low)
    ) {
      if (close != null && Number.isFinite(close)) previousClose = close;
      continue;
    }
    const trueRange =
      previousClose == null
        ? high - low
        : Math.max(
            high - low,
            Math.abs(high - previousClose),
            Math.abs(low - previousClose),
          );
    atr = atr == null ? trueRange : ((period - 1) * atr + trueRange) / period;
    out[i] = atr;
    if (close != null && Number.isFinite(close)) previousClose = close;
  }
  return out;
}

function computeIndicators(rows: OHLCRow[]) {
  const closes = rows
    .map((c) => Number(c.close))
    .filter((v) => Number.isFinite(v));
  if (closes.length < 15) {
    return {
      rsi: null as number | null,
      macd: null as number | null,
      atr: null as number | null,
      rsiSpark: [] as number[],
      macdSpark: [] as number[],
      atrSpark: [] as number[],
    };
  }
  const rsiAll = rsiSeries(closes, 14);
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const macdSeries = closes.map((_, i) =>
    ema12[i] != null && ema26[i] != null
      ? (ema12[i] as number) - (ema26[i] as number)
      : null,
  );
  const atrAll = trueAtrSeries(rows, 14);

  return {
    rsi: lastDefined(rsiAll),
    macd: lastDefined(macdSeries),
    atr: lastDefined(atrAll),
    rsiSpark: rsiAll.filter((v): v is number => v != null).slice(-24),
    macdSpark: macdSeries
      .filter((v): v is number => typeof v === "number")
      .slice(-24),
    atrSpark: atrAll.filter((v): v is number => v != null).slice(-24),
  };
}

// S03-R: `buildMockNews` was removed. GP must never fabricate per-symbol
// headlines; show an honest "not wired" empty state instead until a real
// news source is plugged in. See RightRail (`newsState === 'empty'`).

// ----- styles -----

const symbolStripStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 14,
  padding: "10px 14px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
  flexWrap: "wrap",
};

const tickerStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xl)",
  fontWeight: 700,
  letterSpacing: "0.04em",
  color: "var(--text-display)",
};

const lastPriceStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-3xl)",
  fontWeight: 600,
  color: "var(--text-display)",
  fontVariantNumeric: "tabular-nums",
};

const changeAbsStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-md)",
  color: "var(--text-secondary)",
  fontVariantNumeric: "tabular-nums",
};

const ohlcMiniStyle: CSSProperties = {
  display: "inline-flex",
  gap: 10,
  padding: "4px 8px",
  background: "var(--surface-1)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-secondary)",
  fontVariantNumeric: "tabular-nums",
};

const toolbarRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 12,
  padding: "8px 14px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-1)",
  flexWrap: "wrap",
};

const toolbarSegmentStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
};

const toolbarLabelStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.08em",
  textTransform: "uppercase",
};

const pillRowContainerStyle: CSSProperties = {
  display: "inline-flex",
  gap: 2,
  padding: 2,
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
};

const pillButtonStyle: CSSProperties = {
  border: "none",
  padding: "3px 8px",
  borderRadius: "var(--radius-sm)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  cursor: "default",
  transition: "background var(--motion-fast), color var(--motion-fast)",
  letterSpacing: "0.04em",
};

const newsEmptyStyle: CSSProperties = {
  padding: "8px 0 2px",
  display: "grid",
  gap: 4,
};

const newsEmptyTitleStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-secondary)",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
};

const newsEmptyBodyStyle: CSSProperties = {
  fontSize: "var(--font-size-sm)",
  color: "var(--text-mute)",
  lineHeight: 1.4,
};

const chartLayoutStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) 240px",
  gap: 12,
  padding: 12,
  flex: 1,
  minHeight: 0,
  width: "100%",
};

const chartCanvasWrapStyle: CSSProperties = {
  position: "relative",
  minWidth: 0,
};

// Pure resize chrome for ResizableChartFrame — the chart engine paints its
// own border/background/radius, so a second frame border would double up.
const chartSurfaceStyle: CSSProperties = {
  position: "relative",
  boxSizing: "border-box",
  overflow: "hidden",
};

const rightRailStyle: CSSProperties = {
  display: "grid",
  alignContent: "start",
  gap: 10,
  width: 240,
  minWidth: 0,
};

const railSectionStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  background: "var(--surface-1)",
  borderRadius: "var(--radius-md)",
  padding: "10px 12px",
};

const railSectionTitleStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.1em",
  textTransform: "uppercase",
  marginBottom: 8,
};

const railKvRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
};

const railKvLabelStyle: CSSProperties = {
  fontSize: "var(--font-size-sm)",
  color: "var(--text-secondary)",
};

const railKvValueStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-sm)",
  fontWeight: 600,
  fontVariantNumeric: "tabular-nums",
};

const indicatorRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) auto auto",
  alignItems: "center",
  gap: 8,
};

const newsItemStyle: CSSProperties = {
  display: "grid",
  gap: 2,
  padding: "6px 0",
  borderBottom: "1px solid var(--border-row)",
};

const newsHeadlineStyle: CSSProperties = {
  fontSize: "var(--font-size-sm)",
  color: "var(--text-primary)",
  lineHeight: 1.35,
};

const newsTimestampStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
};
