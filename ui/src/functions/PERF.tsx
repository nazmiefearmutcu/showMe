/**
 * PERF — Cumulative performance pane. Sub-system I.
 *
 * Top: 4-pill KPI strip — Leader / Top gainer / Laggard / Top loser — each
 * tracks its own semantic so the user can read "top by PnL ranking" vs
 * "worst loser" without one masking the other (H-SUP-1 fix).
 *
 * Middle: sortable leaderboard DataGrid (sort/clipboard/CSV).
 * Right (when bot selected): equity curve <svg> (no external chart lib).
 *
 * Polling is driven by `useBotEcosystemPolling` so this pane and BOTS stay
 * frame-aligned (BUG #10 fix).  The legacy 15s setInterval was removed.
 *
 * Terminal-grade pass (honesty, data sufficiency, a11y, display, states):
 *   F1 — equity curve disclosed as a SIMULATED relative curve seeded at the
 *        returned starting_equity ($10k); a warn marker shows when the live
 *        bot was sized on the fallback equity (equity_source === fallback_10k).
 *   F2 — surfaced risk metrics (sharpe/sortino/profit_factor/expectancy/max
 *        consec losses) with the sample size N, de-emphasised + caveated when
 *        N is small (ratios from few trades are unreliable). "inf" → "∞".
 *   F3 — display correctness: drawdown reads as a negative LOSS (red); all
 *        toFixed replaced with format.ts helpers; P&L sign-coloured.
 *   F4 — full a11y: grid aria-labels + scope headers; SVG role=img +
 *        aria-label + sr-only summary; refresh aria-busy/disabled; KPI pills
 *        named; keyboard-operable rows; single pane-level sr-only role=status
 *        summary gated by a ref.
 *   F5 — Skeleton on first load, design-system Empty states, last-updated
 *        freshness indicator from generated_at; honest "—" when absent.
 *
 * F10 (fix lane, audit A1): leaderboard + trades migrated to the DataGrid kit
 * (sort/clipboard/CSV); Turkish comments and legacy Turkish test-ids renamed.
 */
import { useCallback, useMemo, useState } from "react";
import {
  usePerformanceStore,
  type LeaderboardEntry,
  type PerformanceMetrics,
  type TradeRow,
} from "@/lib/performance-store";
import { useBotEcosystemPolling } from "@/lib/useBotEcosystemPolling";
import {
  formatDeclaredAmount,
  formatNumber,
  formatPercent,
  formatPrice,
  formatMissing,
  quoteCurrencyOf,
} from "@/lib/format";
import { formatTime } from "@/lib/timezone";
import { isKaosRecord } from "@/lib/kaos-venues";
import { KaosEngineBadge } from "@/functions/KaosBadges";
import {
  buildGridCsv,
  DataGrid,
  downloadGridCsv,
  Empty,
  gridCsvFilename,
  Pill,
  SkeletonRow,
  Tabs,
  type DataGridColumn,
  type GridCsvColumn,
} from "@/design-system";
import { BotCompareChart, BotEquityChart, useBotDetails } from "./PERF-equity";
import { botModeLabel } from "./perf-equity-math";
import { PerfFeesPanel } from "./PERF-fees";

/** Most bots the compare view overlays at once (keeps the legend readable). */
const MAX_COMPARE = 8;

// Sentinel the backend stamps onto a SignalEntry whose live order was sized on
// the fallback equity ($10k) rather than real broker equity. Mirrors BOT/BOTS.
const FALLBACK_EQUITY_SOURCE = "fallback_10k";

// F2 — ratios (sharpe/sortino/profit_factor) computed from fewer than this
// many round-trips are statistically unreliable; we de-emphasise + caveat them
// rather than presenting them as confident figures.
const MIN_RELIABLE_N = 20;

function _pnlClass(n: number): string | undefined {
  if (n > 0) return "u-text-positive";
  if (n < 0) return "u-text-negative";
  return undefined;
}

// F10 — the trades view window; the CSV export always covers every trade.
const TRADES_WINDOW = 50;

// F10 (audit A1) — leaderboard CSV columns. Raw numbers (not formatted
// strings) so spreadsheets receive values.
const LEADERBOARD_CSV_COLUMNS: GridCsvColumn<LeaderboardEntry>[] = [
  { key: "symbol", header: "Symbol", value: (e) => e.symbol },
  { key: "bot_id", header: "Bot ID", value: (e) => e.bot_id },
  { key: "mode", header: "Mode", value: (e) => e.mode },
  { key: "enabled", header: "Enabled", value: (e) => e.enabled },
  { key: "trade_count", header: "Trades", value: (e) => e.trade_count },
  { key: "win_rate", header: "Win rate", value: (e) => e.win_rate },
  { key: "total_pnl", header: "Total PnL", value: (e) => e.total_pnl },
  { key: "max_drawdown", header: "Max drawdown", value: (e) => e.max_drawdown },
  { key: "t_stat_per_trade", header: "t-stat / trade", value: (e) => e.t_stat_per_trade ?? "" },
  { key: "sortino_t_stat_per_trade", header: "Sortino t-stat", value: (e) => e.sortino_t_stat_per_trade ?? "" },
  { key: "profit_factor", header: "Profit factor", value: (e) => e.profit_factor ?? "" },
];

const TRADE_CSV_COLUMNS: GridCsvColumn<TradeRow>[] = [
  { key: "entry_time", header: "Entry time", value: (t) => t.entry_time },
  { key: "entry_price", header: "Entry price", value: (t) => t.entry_price },
  { key: "exit_time", header: "Exit time", value: (t) => t.exit_time },
  { key: "exit_price", header: "Exit price", value: (t) => t.exit_price },
  { key: "qty", header: "Qty", value: (t) => t.qty },
  { key: "pnl", header: "PnL", value: (t) => t.pnl },
  { key: "pnl_pct", header: "PnL %", value: (t) => t.pnl_pct },
];

/**
 * Trade columns for one bot. A trade's PnL is in the bot's quote currency (the "/QUOTE" of its
 * symbol), so the column is built per quote; a bot with no quote shows an unlabelled number.
 */
function buildTradeColumns(quote: string | null): DataGridColumn<TradeRow>[] {
  return [
  {
    key: "entry_time",
    header: "Entry",
    width: 140,
    sortable: true,
    sortValue: (t) => t.entry_time,
    render: (t) => t.entry_time.slice(0, 16),
  },
  {
    key: "entry_price",
    header: "@",
    width: 100,
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (t) => t.entry_price,
    render: (t) => formatPrice(t.entry_price),
  },
  {
    key: "exit_time",
    header: "Exit",
    width: 140,
    sortable: true,
    sortValue: (t) => t.exit_time,
    render: (t) => t.exit_time.slice(0, 16),
  },
  {
    key: "exit_price",
    header: "@",
    width: 100,
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (t) => t.exit_price,
    render: (t) => formatPrice(t.exit_price),
  },
  {
    key: "pnl",
    header: "PnL",
    width: 100,
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (t) => t.pnl,
    render: (t) => (
      <span className={_pnlClass(t.pnl)}>
        {formatDeclaredAmount(t.pnl, quote, { signed: true })}
      </span>
    ),
  },
  {
    key: "pnl_pct",
    header: "%",
    width: 80,
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (t) => t.pnl_pct,
    render: (t) => (
      <span className={_pnlClass(t.pnl_pct)}>{formatPercent(t.pnl_pct, { signed: true })}</span>
    ),
  },
  ];
}

const tradeColumnSets = new Map<string, DataGridColumn<TradeRow>[]>();

/** Stable column identity per quote, so the grid keeps its sort across renders. */
function tradeColumnsFor(quote: string | null): DataGridColumn<TradeRow>[] {
  const key = quote ?? "";
  let cols = tradeColumnSets.get(key);
  if (!cols) {
    cols = buildTradeColumns(quote);
    tradeColumnSets.set(key, cols);
  }
  return cols;
}

/** The one quote currency every bot shares, or null when the bots mix quotes or have none. */
function sharedQuoteOf(symbols: string[]): string | null {
  const quotes = new Set(symbols.map((s) => quoteCurrencyOf(s) ?? ""));
  if (quotes.size !== 1) return null;
  const only = [...quotes][0];
  return only === "" ? null : only;
}

/**
 * F2 — render a metric that may arrive as the string "inf"/"-inf" (the backend
 * _safe_float guard emits these when there are no losses). "∞" reads honestly;
 * a non-finite numeric falls back to the em-dash sentinel.
 */
function formatRatio(value: number | string | undefined, digits = 2): string {
  if (value === "inf") return "∞";
  if (value === "-inf") return "-∞";
  if (typeof value !== "number" || !Number.isFinite(value)) return formatMissing;
  // Fixed decimals so ratios read consistently ("2.10", not "2.1"). Uses the
  // shared format.ts helper instead of a raw .toFixed() (page-spec).
  return formatNumber(value, digits, { minimumFractionDigits: digits });
}

function KPI({ label, value, fmt }: {
  label: string; value: number; fmt: (v: number) => string;
}) {
  return (
    <div>
      <div style={{ fontSize: "var(--font-size-2xs)" }} className="u-text-secondary">{label}</div>
      <div style={{ fontSize: 20, fontWeight: 600 }} className={_pnlClass(value)}>
        {fmt(value)}
      </div>
    </div>
  );
}

function BotPill({
  label,
  entry,
  tone,
  signPrefix,
  testId,
}: {
  label: string;
  entry: LeaderboardEntry | undefined;
  tone: "ok" | "err" | "mute";
  signPrefix?: "+" | "";
  testId: string;
}) {
  if (!entry) return null;
  const cls =
    tone === "ok" ? "u-text-positive"
    : tone === "err" ? "u-text-negative"
    : "u-text-secondary";
  // F3 — the explicit-sign currency helper handles the "+" prefix + sentinel.
  // When signPrefix is forced "+" we still want the helper's sign for negatives.
  const valueText = formatDeclaredAmount(entry.total_pnl, quoteCurrencyOf(entry.symbol), {
    signed: signPrefix === "+",
  });
  // F4 — accessible name so each KPI pill reads as "label: symbol value".
  const accessibleName = `${label}: ${entry.symbol} ${valueText}`;
  return (
    <div data-testid={testId} aria-label={accessibleName}>
      <div style={{ fontSize: "var(--font-size-2xs)" }} className="u-text-secondary">{label}</div>
      <div className={cls}>
        {entry.symbol}: {valueText}
      </div>
    </div>
  );
}

/**
 * F4 — the SINGLE pane-level live region. Announces the at-a-glance leaderboard
 * summary. React's vDOM diffing already leaves an unchanged text node untouched
 * across the 10s poll re-render, so an identical summary is not re-announced —
 * no manual suppression is needed. Visually hidden.
 */
function PerfSummaryLive({ summary }: { summary: string }) {
  return (
    <span className="u-sr-only" role="status" data-testid="perf-summary">
      {summary}
    </span>
  );
}

/**
 * F2 — per-bot risk-metrics table. Surfaces the computed-but-previously-hidden
 * sharpe/sortino/profit_factor/expectancy/max-consec-losses with the sample
 * size N shown prominently. When N is small the ratios are de-emphasised and a
 * caveat title spells out that few-trade ratios are unreliable.
 */
function RiskMetrics({
  metrics,
  quote,
}: {
  metrics: PerformanceMetrics;
  /** Quote currency of the bot's PnL (null when its symbol names none). */
  quote: string | null;
}) {
  const n = metrics.trade_count;
  const lowN = n < MIN_RELIABLE_N;
  const caveat = lowN
    ? `Small sample (N=${n}); these ratios are statistically unreliable.`
    : undefined;
  const ratioCls = lowN ? "u-text-secondary" : undefined;
  return (
    <div data-testid="perf-risk-metrics" style={{ margin: "8px 0" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <h4 style={{ margin: "8px 0 4px" }}>Risk metrics</h4>
        {/* F2 — N shown prominently next to the ratios; warn-toned when low. */}
        <span data-testid="perf-sample-size">
          <Pill tone={lowN ? "warn" : "muted"} variant="soft" withDot={false}>
            N={formatNumber(n)}
          </Pill>
        </span>
      </div>
      {lowN && (
        <div
          data-testid="perf-low-sample-warning"
          className="u-text-warn"
          style={{ fontSize: "var(--font-size-sm)", marginBottom: 4 }}
        >
          ⚠ {caveat}
        </div>
      )}
      <table
        className="terminal-grid-numeric"
        aria-label="Bot risk metrics"
        style={{ width: "100%", fontSize: "var(--font-size-sm)" }}
      >
        <caption className="u-sr-only">
          Computed risk ratios — per-trade t-stats, profit factor, expectancy
          and consecutive losses; sample size N={n}.
        </caption>
        <thead>
          <tr className="u-text-secondary">
            <th scope="col" align="left" title="Mean / std of trade pnl times sqrt(trades). Not an annualized Sharpe.">t-stat / trade</th>
            <th scope="col" align="left" title="Same statistic using downside deviation. Not an annualized Sortino.">Sortino t-stat</th>
            <th scope="col" align="left">Profit factor</th>
            <th scope="col" align="left">Expectancy</th>
            <th scope="col" align="left">Max consecutive losses</th>
          </tr>
        </thead>
        <tbody>
          <tr title={caveat}>
            <td className={ratioCls} data-testid="perf-t-stat">{formatRatio(metrics.t_stat_per_trade)}</td>
            <td className={ratioCls} data-testid="perf-sortino-t-stat">{formatRatio(metrics.sortino_t_stat_per_trade)}</td>
            <td className={ratioCls} data-testid="perf-profit-factor">
              {formatRatio(metrics.profit_factor)}
            </td>
            <td data-testid="perf-expectancy">
              {metrics.expectancy != null
                ? formatDeclaredAmount(metrics.expectancy, quote, { signed: true })
                : formatMissing}
            </td>
            <td data-testid="perf-max-consec-losses">
              {metrics.max_consecutive_losses != null
                ? formatNumber(metrics.max_consecutive_losses)
                : formatMissing}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/**
 * PERF pane: a Bots / Gross vs net tab switch. The bots view is the existing
 * leaderboard (it owns the ecosystem polling); the fee view is user-driven.
 */
export function PERFPane() {
  const [view, setView] = useState<PerfView>("bots");
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div style={{ padding: "6px 16px", borderBottom: "1px solid var(--border-card)" }}>
        <Tabs
          variant="segmented"
          ariaLabel="Performance view"
          items={[
            { id: "bots", label: "Bots" },
            { id: "fees", label: "Gross vs net of fees" },
          ]}
          active={view}
          onChange={(id) => setView(id === "fees" ? "fees" : "bots")}
        />
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
        {view === "fees" ? <PerfFeesPanel /> : <PERFBotsView />}
      </div>
    </div>
  );
}

type PerfView = "bots" | "fees";

function PERFBotsView() {
  const leaderboard = usePerformanceStore((s) => s.leaderboard);
  const selected = usePerformanceStore((s) => s.selected);
  const loading = usePerformanceStore((s) => s.loading);
  const generatedAt = usePerformanceStore((s) => s.generatedAt);
  const loadBot = usePerformanceStore((s) => s.loadBot);
  const clearSelected = usePerformanceStore((s) => s.clearSelected);
  const error = usePerformanceStore((s) => s.error);

  // BUG #10 — single-source polling across BOTS+PERF.  Replaces the legacy
  // 15s setInterval that desync'd with BOTS' 10s polling.
  useBotEcosystemPolling();

  // Compare selection (ordered, capped). Kept per pane session; the compare
  // view is the right column's second tab next to the selected bot's detail.
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [rightView, setRightView] = useState<"detail" | "compare">("detail");
  const showCompare = compareIds.length >= 2;
  const clearCompare = useCallback(() => {
    setCompareIds([]);
    setRightView("detail");
  }, []);
  const toggleCompare = useCallback((botId: string) => {
    setCompareIds((prev) => {
      if (prev.includes(botId)) return prev.filter((id) => id !== botId);
      if (prev.length >= MAX_COMPARE) return prev;
      return [...prev, botId];
    });
    setRightView("compare");
  }, []);
  const compareLoads = useBotDetails(showCompare ? compareIds : [], generatedAt);
  const compareBots = useMemo(
    () =>
      compareIds.flatMap((id) => {
        const entry = leaderboard.find((e) => e.bot_id === id);
        if (!entry) return [];
        return [{ bot_id: id, symbol: entry.symbol, mode: botModeLabel(entry.mode) }];
      }),
    [compareIds, leaderboard],
  );

  const totalPnL = leaderboard.reduce((acc, e) => acc + e.total_pnl, 0);
  // The fleet total adds PnL across bots, so it is labelled only when every bot shares one quote.
  const boardQuote = sharedQuoteOf(leaderboard.map((e) => e.symbol));

  // H-SUP-1 — four distinct semantics so an all-positive portfolio still
  // shows "Laggard" (the worst-ranked bot, even if positive) and an
  // all-negative portfolio still shows "Leader" (the top-ranked bot, even
  // if negative).  When mixed, all four pills appear independently.
  //
  // The leaderboard is sorted by (-total_pnl, -trade_count) so [0] is the
  // ranking leader and [length-1] is the ranking laggard regardless of sign.
  const topPerformer = leaderboard[0];                                          // always shown
  const bottomPerformer =
    leaderboard.length > 1 ? leaderboard[leaderboard.length - 1] : undefined;   // always shown (if >1 bot)
  const positiveBest = leaderboard.find((b) => b.total_pnl > 0);                // real "Top gainer" (only if exists)
  const negativeWorst =
    [...leaderboard].reverse().find((b) => b.total_pnl < 0);                    // real "Top loser" (only if exists)

  // F5 — first-load skeleton: only while loading AND we have nothing yet.
  const firstLoad = loading && leaderboard.length === 0;

  // F4 — single announced summary; gated inside PerfSummaryLive so the poll
  // doesn't re-announce.
  const summary =
    `${formatNumber(leaderboard.length)} bots, total PnL ${formatDeclaredAmount(totalPnL, boardQuote, { signed: true })}` +
    (selected ? `, selected: ${selected.symbol}` : "");

  // F1 — the simulated baseline disclosed near the curve; honest fallback to
  // the documented $10k when an older payload omits starting_equity.
  const startingEquity = selected?.starting_equity ?? 10_000;
  // The selected bot's PnL and equity are in its symbol's quote currency (null when unnamed).
  const selectedQuote = selected ? quoteCurrencyOf(selected.symbol) : null;
  const isFallbackEquity = selected?.equity_source === FALLBACK_EQUITY_SOURCE;
  const selectedMode = botModeLabel(
    leaderboard.find((e) => e.bot_id === selected?.bot_id)?.mode,
  );
  // Right column: compare once two or more bots are picked (and it was the
  // last thing the user chose, or no bot is open); otherwise the bot detail.
  const activeView: "detail" | "compare" | null =
    showCompare && (rightView === "compare" || !selected)
      ? "compare"
      : selected
        ? "detail"
        : null;

  // F10 (audit A1) — leaderboard columns for the DataGrid kit (sort,
  // clipboard, keyboard-reachable headers). Selection is signalled on the
  // symbol cell (▸ + sr-only "selected") instead of the invalid
  // aria-selected-on-role=button the hand-rolled table used.
  const leaderboardColumns = useMemo<DataGridColumn<LeaderboardEntry>[]>(() => [
    {
      key: "compare",
      header: "Cmp",
      width: 56,
      // Native checkbox: keyboard-operable with Space. Clicks and key presses
      // stop here so the row's open-detail handler does not also fire.
      render: (e) => {
        const on = compareIds.includes(e.bot_id);
        const full = !on && compareIds.length >= MAX_COMPARE;
        return (
          <input
            type="checkbox"
            data-testid={`perf-compare-toggle-${e.bot_id}`}
            checked={on}
            disabled={full}
            title={full ? `Compare holds at most ${MAX_COMPARE} bots` : "Add to compare"}
            aria-label={`Compare ${e.symbol} (${botModeLabel(e.mode)})`}
            onClick={(ev) => ev.stopPropagation()}
            onKeyDown={(ev) => ev.stopPropagation()}
            onChange={() => toggleCompare(e.bot_id)}
          />
        );
      },
    },
    {
      key: "symbol",
      header: "Symbol",
      width: 150,
      sortable: true,
      sortValue: (e) => e.symbol,
      render: (e) => {
        const isSelected = selected?.bot_id === e.bot_id;
        return (
          <span
            data-testid={`perf-row-symbol-${e.bot_id}`}
            data-selected={isSelected ? "true" : undefined}
          >
            {isSelected && <span aria-hidden="true">▸ </span>}
            {e.symbol}
            {isKaosRecord(e) && <KaosEngineBadge />}
            {isSelected && <span className="u-sr-only"> selected</span>}
          </span>
        );
      },
    },
    {
      key: "trade_count",
      header: "Trades",
      width: 80,
      numeric: true,
      align: "right",
      sortable: true,
      sortValue: (e) => e.trade_count,
      render: (e) => formatNumber(e.trade_count),
    },
    {
      key: "win_rate",
      header: "Win %",
      width: 80,
      numeric: true,
      align: "right",
      sortable: true,
      sortValue: (e) => e.win_rate,
      render: (e) => formatPercent(e.win_rate, { fromFraction: true, digits: 0 }),
    },
    {
      key: "total_pnl",
      header: "Total PnL",
      width: 110,
      numeric: true,
      align: "right",
      sortable: true,
      sortValue: (e) => e.total_pnl,
      render: (e) => (
        <span className={_pnlClass(e.total_pnl)}>
          {formatDeclaredAmount(e.total_pnl, quoteCurrencyOf(e.symbol), { signed: true })}
        </span>
      ),
    },
    {
      key: "max_drawdown",
      header: "Max DD",
      width: 100,
      numeric: true,
      align: "right",
      sortable: true,
      sortValue: (e) => e.max_drawdown,
      render: (e) => {
        // F3 — drawdown reads as a LOSS: the engine returns a positive
        // magnitude, so we negate for display and colour it red.
        const ddLoss = e.max_drawdown > 0 ? -e.max_drawdown : 0;
        return (
          <span
            data-testid={`perf-row-dd-${e.bot_id}`}
            className={ddLoss < 0 ? "u-text-negative" : undefined}
          >
            {formatDeclaredAmount(ddLoss, quoteCurrencyOf(e.symbol), { signed: true })}
          </span>
        );
      },
    },
  ], [selected?.bot_id, compareIds, toggleCompare]);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* F4 — the ONLY pane-level live region for selection/refresh summary. */}
      <PerfSummaryLive summary={summary} />
      <div style={{ display: "flex", gap: 24, alignItems: "center", padding: "8px 16px",
                    borderBottom: "1px solid var(--border-card)" }}>
        <KPI label="Total PnL" value={totalPnL} fmt={(v) => formatDeclaredAmount(v, boardQuote, { signed: true })} />
        <KPI label="Bot count" value={leaderboard.length} fmt={(v) => formatNumber(v)} />
        <BotPill
          label="Leader"
          entry={topPerformer}
          tone={topPerformer && topPerformer.total_pnl >= 0 ? "ok" : "err"}
          testId="perf-kpi-leader"
        />
        <BotPill
          label="Top gainer"
          entry={positiveBest}
          tone="ok"
          signPrefix="+"
          testId="perf-kpi-top-gainer"
        />
        <BotPill
          label="Laggard"
          entry={bottomPerformer}
          tone={bottomPerformer && bottomPerformer.total_pnl >= 0 ? "mute" : "err"}
          testId="perf-kpi-laggard"
        />
        <BotPill
          label="Top loser"
          entry={negativeWorst}
          tone="err"
          testId="perf-kpi-top-loser"
        />
        {/* F5 — last-updated freshness indicator from the leaderboard's
            generated_at. Honest "—" when the backend hasn't stamped one. */}
        <span
          data-testid="perf-last-updated"
          className="u-text-secondary"
          style={{ marginLeft: "auto", fontSize: "var(--font-size-sm)" }}
        >
          {generatedAt
            ? `Last updated: ${formatTime(generatedAt, { seconds: true })}`
            : `Last updated: ${formatMissing}`}
        </span>

      </div>

      {/* F4 — async error is an announced live region. role="status" already
          implies aria-live="polite", so no redundant aria-live. Rendered at
          the pane root so a load error with no leaderboard is still visible. */}
      {error && (
        <div
          data-testid="perf-pane-error"
          role="status"
          className="u-text-negative"
          style={{ padding: 8 }}
        >
          {error}
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: activeView ? "1fr 1fr" : "1fr",
                    flex: 1, overflow: "hidden" }}>
        <div style={{ overflowY: "auto", padding: 8 }}>
          <div style={{ display: "flex", alignItems: "center" }}>
            <h4 style={{ margin: 0 }}>Leaderboard</h4>
            <button
              data-testid="perf-export-leaderboard-csv"
              type="button"
              onClick={() =>
                downloadGridCsv(
                  gridCsvFilename("perf-leaderboard"),
                  buildGridCsv(LEADERBOARD_CSV_COLUMNS, leaderboard),
                )
              }
              disabled={leaderboard.length === 0}
              title="Download CSV"
              aria-label={`Download ${leaderboard.length} leaderboard rows as CSV`}
              style={{ marginLeft: "auto" }}
            >
              CSV
            </button>
          </div>
          {firstLoad ? (
            <div data-testid="perf-loading" aria-busy="true">
              {Array.from({ length: 5 }).map((_, i) => (
                <SkeletonRow key={i} columns={5} />
              ))}
            </div>
          ) : leaderboard.length === 0 ? (
            <div data-testid="perf-empty">
              <Empty
                title="No performance data yet"
                body="The leaderboard fills here once a bot ticks and closes a trade."
              />
            </div>
          ) : (
            <div style={{ marginTop: 8 }}>
              <DataGrid
                columns={leaderboardColumns}
                rows={leaderboard}
                rowKey={(e) => e.bot_id}
                density="compact"
                ariaLabel="Performance leaderboard"
                // Keep the backend's (-total_pnl, -trade_count) payload order
                // until the user sorts a header (asc → desc → none).
                defaultSortKey="total_pnl"
                defaultSortDir="none"
                onRowClick={(e) => {
                  // Opening a bot always shows its detail, even while compare is up.
                  setRightView("detail");
                  void loadBot(e.bot_id);
                }}
              />
            </div>
          )}
        </div>

        {activeView && (
          <div style={{ overflowY: "auto", padding: 8, borderLeft: "1px solid var(--border-card)" }}>
            {selected && showCompare && (
              <Tabs
                variant="segmented"
                ariaLabel="Right panel view"
                items={[
                  { id: "detail", label: selected.symbol },
                  { id: "compare", label: `Compare (${compareIds.length})` },
                ]}
                active={activeView}
                onChange={(id) => setRightView(id === "compare" ? "compare" : "detail")}
              />
            )}
            {activeView === "compare" && (
              <BotCompareChart
                bots={compareBots}
                loads={compareLoads}
                generatedAt={generatedAt}
                onClear={clearCompare}
              />
            )}
          {activeView === "detail" && selected && (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <h4 style={{ margin: 0 }}>{selected.symbol}</h4>
              <button
                onClick={clearSelected}
                aria-label={`${selected.symbol} close details`}
                style={{ marginLeft: "auto" }}
              >
                Close
              </button>
            </div>
            <div style={{ display: "flex", gap: 16, margin: "8px 0", flexWrap: "wrap" }}>
              <KPI label="Trades" value={selected.metrics.trade_count} fmt={(v) => formatNumber(v)} />
              <KPI label="Win %" value={selected.metrics.win_rate}
                   fmt={(v) => formatPercent(v, { fromFraction: true, digits: 0 })} />
              <KPI label="Total PnL" value={selected.metrics.total_pnl} fmt={(v) => formatDeclaredAmount(v, selectedQuote, { signed: true })} />
              <KPI label="Avg PnL" value={selected.metrics.avg_pnl} fmt={(v) => formatDeclaredAmount(v, selectedQuote, { signed: true })} />
              {/* F3 — Max DD as a negative loss, red. */}
              <KPI
                label="Max DD"
                value={selected.metrics.max_drawdown > 0 ? -selected.metrics.max_drawdown : 0}
                fmt={(v) => formatDeclaredAmount(v, selectedQuote, { signed: true })}
              />
            </div>

            {/* F2 — surfaced risk metrics with sample-size honesty. */}
            <RiskMetrics metrics={selected.metrics} quote={selectedQuote} />

            <h4 style={{ margin: "8px 0 4px" }}>Equity curve</h4>
            {/* F1 — disclose the curve is SIMULATED + RELATIVE, not a real
                balance, using the returned starting_equity. */}
            <div
              data-testid="perf-equity-disclaimer"
              className="u-text-secondary"
              style={{ fontSize: "var(--font-size-sm)", marginBottom: 4 }}
            >
              Simulated ({formatDeclaredAmount(startingEquity, selectedQuote)} start) — a relative
              curve accumulating net PnL; not the real account balance.
            </div>
            {/* F1 — fallback-equity warn marker, mirroring BOT/BOTS. */}
            {isFallbackEquity && (
              <div
                data-testid="perf-equity-fallback-warning"
                title="This live bot's orders were sized with the fallback ($10k) balance instead of the real broker balance; PnL is based on that fallback."
                style={{ marginBottom: 4, display: "inline-block" }}
              >
                <Pill tone="warn" variant="soft" withDot={false}>
                  ⚠ fallback $10k equity
                </Pill>
              </div>
            )}
            <BotEquityChart detail={selected} mode={selectedMode} startingEquity={startingEquity} />

            <div style={{ display: "flex", alignItems: "center", margin: "8px 0 4px" }}>
              <h4 style={{ margin: 0 }}>Trades ({formatNumber(selected.trades.length)})</h4>
              <button
                data-testid="perf-export-trades-csv"
                type="button"
                onClick={() =>
                  downloadGridCsv(
                    gridCsvFilename(
                      `perf-trades-${selected.symbol.replace(/[^A-Za-z0-9_-]+/g, "-")}`,
                    ),
                    buildGridCsv(TRADE_CSV_COLUMNS, [...selected.trades].reverse()),
                  )
                }
                disabled={selected.trades.length === 0}
                title="Download CSV"
                aria-label={`Download all ${selected.trades.length} trades as CSV`}
                style={{ marginLeft: "auto" }}
              >
                CSV
              </button>
            </div>
            {selected.trades.length > TRADES_WINDOW && (
              <div
                data-testid="perf-trades-window-note"
                className="u-text-secondary"
                style={{ fontSize: "var(--font-size-sm)", marginBottom: 4 }}
              >
                Showing the last {TRADES_WINDOW} trades — the CSV export covers
                all {formatNumber(selected.trades.length)}.
              </div>
            )}
            <DataGrid
              columns={tradeColumnsFor(selectedQuote)}
              rows={selected.trades.slice(-TRADES_WINDOW).reverse()}
              density="compact"
              ariaLabel="Recent trades"
              // Newest-first (see F1 caption below); headers cycle asc → desc → none.
              defaultSortKey="entry_time"
              defaultSortDir="none"
              rowKey={(t, i) => `${t.entry_time}-${t.exit_time}-${i}`}
            />
          </>
          )}
          </div>
        )}
      </div>
    </div>
  );
}

export default PERFPane;
