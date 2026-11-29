/**
 * Quote-driven home tiles: ticker strip, movers, market pulse and basket
 * performance. Every number comes from live quotes or daily bars; a symbol
 * without a value is shown as a gap and is never ranked or averaged as zero.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ChangeText, Empty, Tabs } from "@/design-system";
import { useChartSeries, useLiveQuotes, type QuoteView } from "@/lib/market-data";
import { useFunction } from "@/lib/useFunction";
import { formatPrice } from "@/lib/format";
import { useReducedMotion } from "@/lib/a11y";
import { openFunctionTarget } from "@/lib/palette-actions";
import { formatTime } from "@/lib/timezone";
import { describeNyseMarketState, getNyseMarketState } from "@/lib/market-state";
import {
  TICKER_EDITOR_FOCUS_EVENT,
  consumeTickerEditorFocusRequest,
  focusTickerEditorInput,
} from "@/lib/ticker-focus";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { useHomeRefreshEpoch } from "../home-refresh";
import { ShareBar, StatCell, SymbolEditor, TileFooter, asOfLabel } from "./TileParts";
import { LeadersPanel } from "./PulseLeaders";
import { useSymbolList } from "./widget-storage";
import {
  BREADTH_STRONG_MOVE_PCT,
  MAX_BREADTH_SYMBOLS,
  breadth,
  equalWeightMean,
  formatChangePct,
  isPlaceholderQuoteSource,
  rankMovers,
  sessionRows,
  ytdReturnPct,
  type SessionRow,
  type SessionState,
} from "./widget-math";

export const DEFAULT_TICKERS = ["SPY", "QQQ", "BTC-USD", "ETH-USD"] as const;
export const DEFAULT_BASKET = ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL"] as const;
/**
 * Fixed 50-name large-cap breadth universe (US listings). Coverage is shown as
 * "n of 50 quoted"; a name without a live quote is a gap, never a zero.
 */
export const PULSE_BREADTH_BASKET = [
  "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "AVGO", "TSLA", "BRK-B", "JPM",
  "LLY", "V", "UNH", "XOM", "MA", "JNJ", "PG", "HD", "COST", "MRK",
  "ABBV", "CVX", "KO", "PEP", "ADBE", "WMT", "BAC", "CRM", "MCD", "ACN",
  "CSCO", "TMO", "ABT", "LIN", "DHR", "NFLX", "AMD", "ORCL", "WFC", "DIS",
  "TXN", "PM", "INTU", "VZ", "CMCSA", "QCOM", "IBM", "GE", "CAT", "AMGN",
] as const;
/** Breadth is a slow aggregate: one snapshot per minute keeps the 50 requests modest. */
const BREADTH_POLL_MS = 60_000;
/** Exchanges shown on the Hours board beside the NYSE line (MIC codes read by TRDH). */
const SESSION_EXCHANGES = [
  { mic: "XLON", label: "LSE" },
  { mic: "XTKS", label: "TSE" },
  { mic: "XSHG", label: "SSE" },
  { mic: "XNSE", label: "NSE" },
] as const;
/** Index proxies (ETFs), labelled as proxies wherever they are shown. */
export const INDEX_PROXIES = [
  { symbol: "SPY", label: "S&P 500 (SPY)" },
  { symbol: "QQQ", label: "Nasdaq-100 (QQQ)" },
  { symbol: "DIA", label: "Dow 30 (DIA)" },
  { symbol: "IWM", label: "Russell 2000 (IWM)" },
] as const;

const QUOTE_SOURCE = "live quotes";

function useQuotesFor(
  symbols: readonly string[],
  pollMs?: number,
): Record<string, QuoteView> {
  const quotes = useLiveQuotes([...symbols], pollMs == null ? {} : { pollMs });
  // Live quotes stream over the socket; a global refresh also forces a snapshot re-fetch per symbol.
  const epoch = useHomeRefreshEpoch();
  const latest = useRef(quotes);
  latest.current = quotes;
  const seen = useRef(epoch);
  useEffect(() => {
    if (seen.current === epoch) return;
    seen.current = epoch;
    for (const view of Object.values(latest.current)) view.refetch();
  }, [epoch]);
  return quotes;
}

function latestAsOf(quotes: readonly QuoteView[]): string {
  let latest: number | null = null;
  for (const q of quotes) {
    if (q.fetchedAt != null && (latest == null || q.fetchedAt > latest))
      latest = q.fetchedAt;
  }
  return asOfLabel(latest);
}

function sourcesOf(quotes: readonly QuoteView[]): string {
  const names = new Set<string>();
  for (const q of quotes) if (q.source) names.add(q.source);
  return names.size > 0 ? [...names].join(", ") : QUOTE_SOURCE;
}

function QuoteState({ view }: { view: QuoteView | undefined }) {
  if (!view) return <span className="wgt__muted">—</span>;
  if (view.price == null && view.loading)
    return <span className="wgt__muted">loading</span>;
  if (view.price == null) {
    return (
      <span className="wgt__muted" title={view.error ?? "No quote yet"}>
        unavailable
      </span>
    );
  }
  return null;
}

/* ---------- ticker strip ---------- */

/**
 * Scrolling price strip. The run is rendered twice so the -50% loop is seamless;
 * the copy is aria-hidden and not focusable. Hover or keyboard focus pauses the
 * scroll. Under reduced motion there is no animation and no copy: a static list.
 * Double-click (or Enter on a focused item) opens the symbol in DES.
 */
export function TickerStripTile() {
  const [symbols, setSymbols] = useSymbolList("ticker-symbols", DEFAULT_TICKERS);
  const quotes = useQuotesFor(symbols);
  const views = symbols.map((s) => quotes[s]).filter((v): v is QuoteView => v != null);
  const reducedMotion = useReducedMotion();
  const motion = reducedMotion ? "static" : "marquee";

  useEffect(() => {
    // A palette request may arrive before or after this strip mounts.
    if (consumeTickerEditorFocusRequest()) focusTickerEditorInput();
    const onRequest = () => {
      consumeTickerEditorFocusRequest();
      focusTickerEditorInput();
    };
    window.addEventListener(TICKER_EDITOR_FOCUS_EVENT, onRequest);
    return () => window.removeEventListener(TICKER_EDITOR_FOCUS_EVENT, onRequest);
  }, []);

  const renderItems = (primary: boolean) =>
    symbols.map((s) => {
      const v = quotes[s];
      const open = () => openFunctionTarget("DES", s);
      return (
        <li
          key={s}
          className="wgt__ticker-item"
          data-testid={primary ? `ticker-${s}` : undefined}
          tabIndex={primary ? 0 : -1}
          title={`Double-click to open ${s} in DES`}
          onDoubleClick={open}
          onKeyDown={
            primary
              ? (event) => {
                  if (event.key === "Enter") open();
                }
              : undefined
          }
        >
          <span className="wgt__sym">{s}</span>
          {v?.price != null ? (
            <span className="wgt__num">{formatPrice(v.price)}</span>
          ) : (
            <QuoteState view={v} />
          )}
          <span className="wgt__num">
            <ChangeText value={v?.changePct ?? null} suffix="%" />
          </span>
          {v?.stale && v.price != null ? <span className="wgt__pill">stale</span> : null}
        </li>
      );
    });

  return (
    <div className="wgt" data-testid="widget-ticker-strip">
      <SymbolEditor
        label="Ticker symbols"
        symbols={symbols}
        onChange={setSymbols}
        testId="ticker-editor"
      />
      {symbols.length === 0 ? (
        <Empty title="No symbols" body="Add a ticker above to start the strip." />
      ) : (
        <div
          className="wgt__ticker-viewport"
          data-motion={motion}
          data-testid="ticker-viewport"
        >
          <div className="wgt__ticker-run">
            <ul className="wgt__ticker" aria-label="Live quotes">
              {renderItems(true)}
            </ul>
            {reducedMotion ? null : (
              <ul className="wgt__ticker" aria-hidden="true">
                {renderItems(false)}
              </ul>
            )}
          </div>
        </div>
      )}
      <TileFooter source={sourcesOf(views)} asOf={latestAsOf(views)} />
    </div>
  );
}

/* ---------- movers ---------- */

export function MoversTile() {
  const [universe, setUniverse] = useSymbolList("movers-universe", DEFAULT_BASKET);
  const quotes = useQuotesFor(universe);
  const members = universe.map((s) => ({
    symbol: s,
    changePct: quotes[s]?.changePct ?? null,
  }));
  const result = rankMovers(members, 5);
  const views = universe.map((s) => quotes[s]).filter((v): v is QuoteView => v != null);

  return (
    <div className="wgt" data-testid="widget-movers">
      <p className="wgt__caption">
        Universe: your list, {result.universe} symbols, {result.priced} priced
      </p>
      <SymbolEditor
        label="Movers universe"
        symbols={universe}
        onChange={setUniverse}
        testId="movers-editor"
      />
      {result.priced === 0 ? (
        <Empty
          title={universe.length === 0 ? "Empty universe" : "No priced symbols yet"}
          body="Movers rank only symbols with a live change."
        />
      ) : (
        <div className="wgt__two-col">
          <MoverList title="Gainers" rows={result.gainers} testId="movers-gainers" />
          <MoverList title="Losers" rows={result.losers} testId="movers-losers" />
        </div>
      )}
      {result.unpriced.length > 0 ? (
        <p className="wgt__muted" data-testid="movers-unpriced">
          Not ranked (no live change): {result.unpriced.join(", ")}
        </p>
      ) : null}
      <TileFooter source={sourcesOf(views)} asOf={latestAsOf(views)} />
    </div>
  );
}

function MoverList({
  title,
  rows,
  testId,
}: {
  title: string;
  rows: readonly { symbol: string; changePct: number }[];
  testId: string;
}) {
  return (
    <section className="wgt__list" data-testid={testId} aria-label={title}>
      <h4 className="wgt__list-title">{title}</h4>
      {rows.length === 0 ? (
        <p className="wgt__muted">None in this universe.</p>
      ) : (
        <ol>
          {rows.map((r) => (
            <li key={r.symbol} className="wgt__row">
              <span className="wgt__sym">{r.symbol}</span>
              <span className="wgt__num">{formatChangePct(r.changePct)}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/* ---------- market pulse ---------- */

type PulseTab = "breadth" | "leaders" | "indices" | "hours";
const PULSE_TABS = [
  { id: "breadth", label: "Breadth" },
  { id: "leaders", label: "Leaders" },
  { id: "indices", label: "Indices" },
  { id: "hours", label: "Hours" },
] as const;

export function MarketPulseTile() {
  const [tab, setTab] = useState<PulseTab>("breadth");
  return (
    <div className="wgt" data-testid="widget-market-pulse">
      <Tabs
        items={PULSE_TABS.map((t) => ({ id: t.id, label: t.label }))}
        active={tab}
        onChange={(id) => setTab(id as PulseTab)}
        variant="segmented"
        ariaLabel="Market pulse view"
      />
      {tab === "breadth" ? <BreadthPanel /> : null}
      {tab === "leaders" ? <LeadersPanel /> : null}
      {tab === "indices" ? <IndexPanel /> : null}
      {tab === "hours" ? <HoursPanel /> : null}
    </div>
  );
}

function BreadthPanel() {
  const [basket, setBasket] = useSymbolList(
    "pulse-basket",
    PULSE_BREADTH_BASKET,
    MAX_BREADTH_SYMBOLS,
  );
  const quotes = useQuotesFor(basket, BREADTH_POLL_MS);
  // Offline placeholder quotes are never breadth: they are dropped, not counted as zero.
  const live = basket
    .map((s) => quotes[s])
    .filter((v): v is QuoteView => v != null && !isPlaceholderQuoteSource(v.source));
  const liveSymbols = new Set(live.map((v) => v.symbol));
  const b = breadth(
    basket.map((s) => ({
      symbol: s,
      changePct: liveSymbols.has(s) ? (quotes[s]?.changePct ?? null) : null,
    })),
  );
  const views = live;
  const share = b.advanceShare;
  return (
    <div className="wgt__stack">
      <p className="wgt__caption" data-testid="pulse-coverage">
        {b.priced} of {b.basket} quoted
      </p>
      <details className="wgt__details">
        <summary>Edit basket ({b.basket} symbols)</summary>
        <SymbolEditor
          label="Breadth basket"
          symbols={basket}
          onChange={setBasket}
          testId="pulse-editor"
          maxSymbols={MAX_BREADTH_SYMBOLS}
        />
        <button
          type="button"
          className="wgt__btn"
          onClick={() => setBasket([...PULSE_BREADTH_BASKET])}
        >
          Reset to the {PULSE_BREADTH_BASKET.length} large caps
        </button>
      </details>
      {b.priced === 0 ? (
        <Empty title="No breadth yet" body="Breadth needs at least one priced symbol." />
      ) : (
        <>
          <ShareBar
            value={share}
            label={`Advancers ${b.advancers} of ${b.priced} priced`}
            testId="pulse-share"
          />
          <div className="wgt__stats">
            <StatCell label="Advancers" value={b.advancers} testId="pulse-advancers" />
            <StatCell label="Decliners" value={b.decliners} testId="pulse-decliners" />
            <StatCell label="Unchanged" value={b.unchanged} />
            <StatCell
              label="Mean day"
              value={formatChangePct(b.meanChangePct)}
              testId="pulse-mean"
            />
          </div>
          <p className="wgt__muted" data-testid="pulse-strong">
            Beyond ±{BREADTH_STRONG_MOVE_PCT}%: {b.strongAdvancers} up, {b.strongDecliners} down
          </p>
        </>
      )}
      <TileFooter source={sourcesOf(views)} asOf={latestAsOf(views)} />
    </div>
  );
}

function IndexPanel() {
  const symbols = INDEX_PROXIES.map((p) => p.symbol);
  const quotes = useQuotesFor(symbols);
  const views = symbols.map((s) => quotes[s]).filter((v): v is QuoteView => v != null);
  return (
    <div className="wgt__stack">
      <table className="wgt__table" data-testid="pulse-indices">
        <caption className="wgt__sr">Index proxies</caption>
        <thead>
          <tr>
            <th scope="col">Proxy</th>
            <th scope="col" className="wgt__num">
              Price
            </th>
            <th scope="col" className="wgt__num">
              Day
            </th>
          </tr>
        </thead>
        <tbody>
          {INDEX_PROXIES.map((p) => {
            const v = quotes[p.symbol];
            return (
              <tr key={p.symbol}>
                <td>{p.label}</td>
                <td className="wgt__num">
                  {v?.price != null ? formatPrice(v.price) : <QuoteState view={v} />}
                </td>
                <td className="wgt__num">
                  <ChangeText value={v?.changePct ?? null} suffix="%" />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="wgt__muted">Labelled ETF proxies, not index levels.</p>
      <TileFooter source={sourcesOf(views)} asOf={latestAsOf(views)} />
    </div>
  );
}

interface PulseCalendarPayload {
  status?: string;
  exchanges?: {
    mic: string;
    is_open_now?: boolean;
    next_open_utc?: string | null;
    next_close_utc?: string | null;
  }[];
}

const SESSION_LABEL: Record<SessionState, string> = {
  open: "Open",
  closed: "Closed",
  "not-calendared": "Not in exchange calendar",
  loading: "Loading",
  unavailable: "Calendar unavailable",
};

function HoursPanel() {
  const tick = useVisibilityTick(30_000);
  const now = new Date();
  const state = getNyseMarketState(now);
  const display = describeNyseMarketState(state);
  // Awareness-backed TRDH supplies the other venues. Its own cadence keeps
  // the countdown honest; the NYSE line above is computed locally.
  const calendar = useFunction<PulseCalendarPayload>({
    code: "TRDH",
    params: { exchanges: SESSION_EXCHANGES.map((e) => e.mic).join(",") },
    autoRefreshMs: 60_000,
  });
  const payload = calendar.data?.data;
  const answered = calendar.state === "ok" || calendar.state === "refreshing";
  let status: "loading" | "ok" | "unavailable" = "loading";
  if (calendar.state === "error" || payload?.status === "provider_unavailable") {
    status = "unavailable";
  } else if (answered) {
    status = payload?.exchanges ? "ok" : "unavailable";
  }
  const rows = sessionRows(
    SESSION_EXCHANGES,
    status === "ok" ? (payload?.exchanges ?? null) : null,
    status,
  );
  return (
    <div className="wgt__stack" data-testid="pulse-hours" data-refresh={tick}>
      <StatCell
        label="NYSE / Nasdaq regular session"
        value={display.label}
        testId="pulse-hours-state"
      />
      <table className="wgt__table" data-testid="pulse-sessions">
        <caption className="wgt__sr">Other exchange sessions</caption>
        <thead>
          <tr>
            <th scope="col">Exchange</th>
            <th scope="col">State</th>
            <th scope="col" className="wgt__num">
              Next change
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <SessionTableRow key={r.mic} row={r} />
          ))}
        </tbody>
      </table>
      <p className="wgt__muted">Crypto trades 24/7 and is not gated by these hours.</p>
      <TileFooter
        source="NYSE: local clock and exchange calendar; other exchanges: Awareness exchange calendar (TRDH)"
        asOf={asOfLabel(now.getTime())}
      />
    </div>
  );
}

function SessionTableRow({ row }: { row: SessionRow }) {
  const next =
    row.nextChangeUtc && row.nextChangeKind
      ? `${row.nextChangeKind} ${formatTime(row.nextChangeUtc)}`
      : "—";
  return (
    <tr data-testid={`pulse-session-${row.mic}`} data-state={row.state}>
      <td>{row.label}</td>
      <td>
        <span className={`wgt__state wgt__state--${row.state}`}>
          {SESSION_LABEL[row.state]}
        </span>
      </td>
      <td className="wgt__num">{next}</td>
    </tr>
  );
}

/* ---------- basket performance ---------- */

export function BasketTile() {
  const [basket, setBasket] = useSymbolList("basket-symbols", DEFAULT_BASKET);
  const quotes = useQuotesFor(basket);
  const [ytd, setYtd] = useState<Record<string, number | null>>({});
  const year = new Date().getUTCFullYear();

  const reportYtd = (symbol: string, value: number | null): void => {
    setYtd((prev) => (prev[symbol] === value ? prev : { ...prev, [symbol]: value }));
  };

  const day = equalWeightMean(basket.map((s) => quotes[s]?.changePct ?? null));
  const ytdMean = equalWeightMean(basket.map((s) => ytd[s] ?? null));
  const views = basket.map((s) => quotes[s]).filter((v): v is QuoteView => v != null);

  return (
    <div className="wgt" data-testid="widget-basket-performance">
      <p className="wgt__caption">
        Labelled basket: your list, equal weight ({basket.length} symbols)
      </p>
      <SymbolEditor
        label="Basket symbols"
        symbols={basket}
        onChange={setBasket}
        testId="basket-editor"
      />
      {basket.length === 0 ? (
        <Empty title="Empty basket" body="Add symbols to measure equal-weight returns." />
      ) : (
        <>
          <div className="wgt__stats">
            <StatCell
              label="Day (equal weight)"
              value={formatChangePct(day.mean)}
              testId="basket-day"
            />
            <StatCell
              label={`YTD ${year} (equal weight)`}
              value={formatChangePct(ytdMean.mean)}
              testId="basket-ytd"
            />
          </div>
          <table className="wgt__table" data-testid="basket-rows">
            <caption className="wgt__sr">Basket members</caption>
            <thead>
              <tr>
                <th scope="col">Symbol</th>
                <th scope="col" className="wgt__num">
                  Day
                </th>
                <th scope="col" className="wgt__num">
                  YTD
                </th>
              </tr>
            </thead>
            <tbody>
              {basket.map((s) => (
                <BasketRow
                  key={s}
                  symbol={s}
                  changePct={quotes[s]?.changePct ?? null}
                  year={year}
                  onYtd={reportYtd}
                />
              ))}
            </tbody>
          </table>
          <p className="wgt__muted">
            YTD reported for {ytdMean.reported} of {ytdMean.total}; a gap means the daily
            history has no bar from the previous year.
          </p>
        </>
      )}
      <TileFooter source="live quotes (day); daily bars (YTD)" asOf={latestAsOf(views)} />
    </div>
  );
}

function BasketRow({
  symbol,
  changePct,
  year,
  onYtd,
}: {
  symbol: string;
  changePct: number | null;
  year: number;
  onYtd: (symbol: string, value: number | null) => void;
}) {
  const bars = useChartSeries(symbol, {
    interval: "1d",
    range: "1Y",
    autoSubscribe: false,
  });
  // A global refresh re-fetches the YTD bars for this row too.
  const epoch = useHomeRefreshEpoch();
  const refetchBars = useRef(bars.refetch);
  refetchBars.current = bars.refetch;
  const seenEpoch = useRef(epoch);
  useEffect(() => {
    if (seenEpoch.current === epoch) return;
    seenEpoch.current = epoch;
    refetchBars.current();
  }, [epoch]);
  const value = useMemo(
    () =>
      bars.state === "ready" || bars.state === "refreshing"
        ? ytdReturnPct(bars.bars, year)
        : null,
    [bars.state, bars.bars, year],
  );
  useEffect(() => {
    onYtd(symbol, value);
  }, [symbol, value, onYtd]);
  return (
    <tr data-testid={`basket-row-${symbol}`}>
      <td>{symbol}</td>
      <td className="wgt__num">
        <ChangeText value={changePct} suffix="%" />
      </td>
      <td className="wgt__num">{formatChangePct(value)}</td>
    </tr>
  );
}
