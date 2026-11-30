/**
 * POLYD — Polymarket market detail and trader leaderboard.
 *
 * `POLYMarketDetail` is opened from the POLY browser for one market. Tabs
 * load one backend section at a time (overview, book, history, trades,
 * holders) through the keyless POLYD function. Every chart uses the showMe
 * viz kit: TimeSeriesChart for outcome price history, DepthChart for the
 * order book, TradeTape for prints. Missing provider values render as "—";
 * nothing is zero-filled and nothing is synthesised.
 *
 * `POLYLeaderboardPane` is the POLYD pane itself (section=leaderboard).
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Skeleton,
  StatCard,
  Tabs,
} from "@/design-system";
import {
  buildTicketPayload,
  expectedValue,
  immediatePrice,
  maxGain,
  maxLoss,
  orderNotional,
  parseTicketNumber,
  snapToTick,
  validatePrice,
  validateSize,
  type TicketOrderType,
  type TicketSide,
} from "./POLY-ticket";
import { openFunctionTarget } from "@/lib/palette-actions";
import {
  DepthChart,
  formatCompact,
  Segmented,
  TimeSeriesChart,
  TradeTape,
  VizEmpty,
  downloadCsv,
  type TsPoint,
} from "@/viz";
import { DepthLadder } from "@/design-system/DepthLadder";
import "./poly-detail.css";

/** Row type the TradeTape component accepts (kept in sync by inference). */
type TapeTrade = Parameters<typeof TradeTape>[0]["trades"][number];
import { useFunction, type UseFunctionResult } from "@/lib/useFunction";
import { usePersistentOption } from "./function-control-state";
import { mirrorUrlParams, readUrlParam } from "@/lib/url-state";

const CODE = "POLYD";
const SOURCE = "Polymarket";

// ── Payload shapes (engine/functions/misc/poly_detail.py) ───────────────
export interface PolydLevel {
  price: number;
  size: number;
}

export interface PolydBook {
  bids: PolydLevel[];
  asks: PolydLevel[];
  best_bid: number | null;
  best_ask: number | null;
  mid: number | null;
  spread: number | null;
  microprice: number | null;
  imbalance_top10: number | null;
  tick_size: number | null;
  last_trade_price: number | null;
  as_of: string | null;
}

export interface PolydHistoryPoint {
  t: number;
  v: number | null;
}

export interface PolydTrade {
  t: number | null;
  price: number;
  size: number;
  side: "buy" | "sell" | null;
  outcome?: string | null;
  trader?: string | null;
  id?: string | null;
  /** Provenance of the print: "Data API" (REST) or "CLOB WS" (live socket). */
  source?: string | null;
}

export interface PolydHolder {
  trader: string;
  amount: number;
  avg_price: number | null;
  /** Total PnL (realized plus unrealized) from include_pnl=true; null when the provider omits it. */
  pnl?: number | null;
  realized_pnl?: number | null;
  unrealized_pnl?: number | null;
  outcome_index: number;
}

export interface PolydLeader {
  rank: number;
  trader: string;
  wallet?: string | null;
  pnl: number | null;
  volume: number | null;
  trades: number | null;
}

interface PolydCard {
  key: string;
  label: string;
  value: number | string | null;
  unit?: string;
}

export interface PolydPayload {
  status?: string;
  data_mode?: string;
  reason?: string | null;
  as_of?: string;
  source?: string;
  market?: {
    question?: string | null;
    slug?: string | null;
    condition_id?: string | null;
    end_date?: string | null;
    /** Gamma order rules: minimum size in shares and price tick. Null when the market omits them. */
    order_min_size?: number | null;
    order_tick_size?: number | null;
  };
  outcomes?: string[];
  /** CLOB token id per outcome, same order as outcomes. */
  token_ids?: string[];
  outcome_index?: number;
  rows?: { outcome: string; price: number | null; implied_prob: number | null }[];
  cards?: PolydCard[];
  description?: string | null;
  book?: PolydBook;
  /** How the book was read: "ws" (live market channel) or "rest" (CLOB /book poll). */
  transport?: "ws" | "rest";
  throttle_ms?: number;
  /** Live prints merged into the trades list. */
  live_count?: number;
  interval?: string;
  history?: PolydHistoryPoint[];
  trades?: PolydTrade[];
  holders?: Record<string, PolydHolder[]>;
  concentration?: Record<string, { top10_share_pct: number | null; hhi: number | null }>;
  leaderboard?: PolydLeader[];
  period?: string;
  order?: string;
  event?: { id?: string | null; title?: string | null };
  related?: PolydRelated[];
  comments?: PolydComment[];
}

/** A sibling market under the same event (section=related). */
export interface PolydRelated {
  slug: string;
  question?: string | null;
  yes_price?: number | null;
  implied_prob?: number | null;
  volume?: number | null;
  liquidity?: number | null;
  end_date?: string | null;
  closed?: boolean | null;
}

/** One event comment (section=comments). Body is plain text from the backend. */
export interface PolydComment {
  id?: string | null;
  body: string;
  author?: string | null;
  created_at?: string | null;
  likes?: number | null;
}

/**
 * NI takes a topic preset, not free text. These keyword rules pick the closest
 * preset from a market question. The question text itself is never sent.
 */
export const NI_TOPIC_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["CRYPTO", /\b(bitcoin|btc|ethereum|eth|solana|crypto|stablecoin|defi|token)\b/],
  ["WAR", /\b(war|ceasefire|invasion|missile|ukraine|russia|gaza|israel|iran|taiwan|conflict|nato)\b/],
  ["FED", /\b(fed|fomc|rates?|cuts?|hikes?|inflation|cpi|recession|powell)\b/],
  ["OIL", /\b(oil|opec|crude|brent|wti)\b/],
  ["CHIPS", /\b(chips?|nvidia|semiconductors?|tsmc)\b/],
  ["TECH", /\b(tech|apple|google|microsoft|openai|meta|tesla)\b/],
  ["EARN", /\b(earnings|revenue|eps)\b/],
  ["IPO", /\b(ipo|listing)\b/],
  ["M&A", /\b(merger|acquisition|acquire|buyout|takeover)\b/],
  ["BANKS", /\b(banks?|banking)\b/],
];

/** Closest NI preset for a market question; MACRO when no keyword matches. */
export function newsTopicForMarket(question: string | null | undefined): { topic: string; matched: boolean } {
  const text = String(question ?? "").toLowerCase();
  for (const [topic, re] of NI_TOPIC_RULES) {
    if (re.test(text)) return { topic, matched: true };
  }
  return { topic: "MACRO", matched: false };
}

/** Stores the NI topic the News Index reads on mount (same key as its control). */
export function rememberNewsTopic(topic: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem("aw.ni.topic", topic);
  } catch {
    // Private window or blocked storage: NI opens on its own default preset.
  }
}

/**
 * Subject terms for a news search, from a market question. Stop words, numbers
 * and punctuation are dropped; the first three content words are kept as a
 * lowercase, hyphen-joined token so it is safe in a route segment.
 */
export function newsSubject(question: string | null | undefined): string {
  const stop = new Set([
    "will", "the", "be", "by", "in", "on", "of", "a", "an", "to", "at", "for", "and", "or",
    "is", "are", "does", "do", "before", "after", "than", "above", "below", "who", "what",
    "when", "which", "this", "that", "with", "from", "win",
  ]);
  const words = String(question ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stop.has(w) && !/^\d+$/.test(w));
  return words.slice(0, 3).join("-");
}

// ── Pure helpers (unit-tested) ──────────────────────────────────────────

/** Outcome price history as a percent series; gaps stay null. */
export function historyToPoints(points: readonly PolydHistoryPoint[]): TsPoint[] {
  return points
    .filter((p) => Number.isFinite(p.t))
    .map((p) => ({ t: p.t, v: p.v == null || !Number.isFinite(p.v) ? null : p.v * 100 }));
}

/** Size-weighted buy/sell pressure in [-1, 1]; null when there is no volume. */
export function tradePressure(trades: readonly PolydTrade[]): {
  buySize: number;
  sellSize: number;
  pressure: number | null;
} {
  let buySize = 0;
  let sellSize = 0;
  for (const t of trades) {
    if (!Number.isFinite(t.size) || t.size <= 0) continue;
    if (t.side === "buy") buySize += t.size;
    else if (t.side === "sell") sellSize += t.size;
  }
  const total = buySize + sellSize;
  return { buySize, sellSize, pressure: total > 0 ? (buySize - sellSize) / total : null };
}

/** Trades in the shape TradeTape expects; rows without a timestamp are dropped. */
export function toTapeTrades(trades: readonly PolydTrade[]): TapeTrade[] {
  const out: TapeTrade[] = [];
  for (const t of trades) {
    if (
      t.t == null ||
      !Number.isFinite(t.t) ||
      !Number.isFinite(t.price) ||
      !Number.isFinite(t.size)
    )
      continue;
    out.push({
      t: t.t,
      price: t.price,
      size: t.size,
      side: t.side,
      id: t.id ?? undefined,
      source: t.source ?? undefined,
    });
  }
  return out;
}

/** Price in cents with one decimal, e.g. 0.625 -> "62.5¢". Null -> "—". */
export function fmtCents(price: number | null | undefined): string {
  if (price == null || !Number.isFinite(price)) return "—";
  return `${(price * 100).toFixed(1)}¢`;
}

/** Signed USD with compact units, e.g. +1.2K. Null -> "—". */
export function fmtSignedUsd(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const body = formatCompact(Math.abs(v), 2);
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}$${body}`;
}

function fmtUsd(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `$${formatCompact(v, 2)}`;
}

function fmtNum(v: number | null | undefined, digits = 4): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toFixed(digits);
}

/** Decimal places implied by a tick size, e.g. 0.01 -> 2, 0.001 -> 3. Null -> undefined. */
export function tickDecimals(tick: number | null | undefined): number | undefined {
  if (tick == null || !Number.isFinite(tick) || tick <= 0 || tick > 1) return undefined;
  return Math.min(6, Math.max(0, Math.round(-Math.log10(tick))));
}

/** A Gamma market slug (lowercase letters, digits, hyphen, underscore). */
export function isMarketSlug(id: string | null | undefined): boolean {
  return typeof id === "string" && /^[a-z0-9_-]+$/.test(id);
}

function fmtAsOf(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString();
}

// ── Market detail ───────────────────────────────────────────────────────

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "book", label: "Order book" },
  { id: "history", label: "Chart" },
  { id: "trade", label: "Trade" },
  { id: "trades", label: "Trades" },
  { id: "holders", label: "Holders" },
  { id: "related", label: "Related" },
  { id: "comments", label: "Comments" },
] as const;
type TabId = (typeof TABS)[number]["id"];
const TAB_IDS: readonly TabId[] = TABS.map((t) => t.id);

/** Query parameter that holds the active detail tab, so a shared link restores the view. */
export const POLY_TAB_PARAM = "poly_tab";

/** Tab named by the page URL, or overview when absent or unknown. Never throws. */
export function readTabFromUrl(search: string = typeof window !== "undefined" ? window.location.search : ""): TabId {
  const value = readUrlParam(POLY_TAB_PARAM, search);
  return TAB_IDS.find((id) => id === value) ?? "overview";
}

/**
 * Mirror the tab into the page URL with replaceState (no history entries, no storage).
 * The overview tab is the default, so it removes the parameter instead of writing it.
 */
export function writeTabToUrl(tab: TabId): void {
  mirrorUrlParams({ [POLY_TAB_PARAM]: tab === "overview" ? null : tab });
}

/** Human label for a backend data_mode value. Unknown or missing values are not labelled. */
export function dataModeLabel(mode: string | null | undefined): string | null {
  if (mode === "delayed_reference") return "reference data, delayed";
  if (mode === "not_configured") return "not configured";
  return null;
}

const INTERVALS = [
  { id: "1h", label: "1H" },
  { id: "6h", label: "6H" },
  { id: "1d", label: "1D" },
  { id: "1w", label: "1W" },
  { id: "1m", label: "1M" },
  { id: "max", label: "ALL" },
] as const;
type IntervalId = (typeof INTERVALS)[number]["id"];
const INTERVAL_IDS = INTERVALS.map((i) => i.id);

/** A picked book level; `seq` changes on every pick so repeated picks of one price still apply. */
export interface BookPick {
  price: number;
  side: "bid" | "ask";
  seq: number;
}

export interface POLYMarketDetailProps {
  slug: string;
  question?: string;
  onClose?: () => void;
  /** Receives a price picked from the order-book ladder (for the trade ticket). */
  onPickPrice?: (price: number, side: "bid" | "ask") => void;
}

export function POLYMarketDetail({ slug, question, onClose, onPickPrice }: POLYMarketDetailProps) {
  const [tab, setTabState] = useState<TabId>(() => readTabFromUrl());
  const setTab = (id: TabId) => {
    setTabState(id);
    writeTabToUrl(id);
  };
  const [interval, setInterval] = usePersistentOption<IntervalId>(
    "showme.poly-detail-interval",
    INTERVAL_IDS,
    "1w",
  );
  const [outcome, setOutcome] = useState(0);
  // A price level clicked on the Book tab: loaded into the trade ticket, which is then shown.
  const [picked, setPicked] = useState<BookPick | null>(null);
  const pickFromBook = (price: number, side: "bid" | "ask") => {
    setPicked((prev) => ({ price, side, seq: (prev?.seq ?? 0) + 1 }));
    setTab("trade");
    onPickPrice?.(price, side);
  };

  const overview = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "overview" },
    enabled: Boolean(slug),
  });
  // The Trade tab reads the same book request as the Order book tab (shared cache).
  const book = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "book", outcome_index: outcome },
    enabled: Boolean(slug) && (tab === "book" || tab === "trade"),
  });
  const history = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "history", interval, outcome_index: outcome },
    enabled: Boolean(slug) && tab === "history",
  });
  const trades = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "trades" },
    enabled: Boolean(slug) && tab === "trades",
  });
  const holders = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "holders" },
    enabled: Boolean(slug) && tab === "holders",
  });
  const related = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "related" },
    enabled: Boolean(slug) && tab === "related",
  });
  const comments = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "comments" },
    enabled: Boolean(slug) && tab === "comments",
  });

  const head = overview.data?.data;
  const outcomes = head?.outcomes ?? [];
  const title = question ?? head?.market?.question ?? slug;
  const news = newsTopicForMarket(title);

  return (
    <section
      aria-label={`Market detail: ${title}`}
      style={panelStyle}
      data-testid="poly-detail"
    >
      <header style={headerStyle}>
        <div style={{ minWidth: 0 }}>
          <div style={eyebrowStyle}>Market detail · {SOURCE}</div>
          <h3 style={titleStyle}>{title}</h3>
        </div>
        <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            onClick={() => {
              rememberNewsTopic(news.topic);
              openFunctionTarget("NI");
            }}
            disabled={!title}
            style={closeStyle}
            aria-label="Open the News Index"
            title={
              news.matched
                ? `Open the News Index at the ${news.topic} preset, matched from this question (the question text is not sent)`
                : "Open the News Index at the MACRO preset (no keyword match; the question text is not sent)"
            }
          >
            News
          </button>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              style={closeStyle}
              aria-label="Close market detail"
            >
              Close
            </button>
          ) : null}
        </div>
      </header>

      <Tabs
        variant="segmented"
        ariaLabel="Market detail sections"
        items={TABS.map((t) => ({ id: t.id, label: t.label }))}
        active={tab}
        onChange={(id) => setTab(id as TabId)}
      />

      <div role="tabpanel" style={{ marginTop: 12 }}>
        {tab === "overview" ? <OverviewBody state={overview} /> : null}
        {tab === "book" ? (
          <BookBody
            state={book}
            slug={slug}
            outcomes={outcomes}
            outcome={outcome}
            onOutcome={setOutcome}
            onPickPrice={pickFromBook}
          />
        ) : null}
        {tab === "history" ? (
          <HistoryBody
            state={history}
            slug={slug}
            outcomes={outcomes}
            outcome={outcome}
            onOutcome={setOutcome}
            interval={interval}
            onInterval={(v) => setInterval(v)}
          />
        ) : null}
        {tab === "trade" ? (
          <TradeBody
            state={book}
            slug={slug}
            head={head}
            outcomes={outcomes}
            outcome={outcome}
            onOutcome={setOutcome}
            pick={picked}
          />
        ) : null}
        {tab === "trades" ? <TradesBody state={trades} slug={slug} /> : null}
        {tab === "holders" ? (
          <HoldersBody state={holders} slug={slug} outcomes={outcomes} />
        ) : null}
        {tab === "related" ? <RelatedBody state={related} /> : null}
        {tab === "comments" ? <CommentsBody state={comments} /> : null}
      </div>
    </section>
  );
}

type SectionState = UseFunctionResult<PolydPayload>;

function sectionPayload(state: SectionState): PolydPayload | undefined {
  return state.data?.data as PolydPayload | undefined;
}

const NOT_SERVED = new Set([
  "provider_unavailable",
  "invalid_input",
  "not_found",
  "unavailable",
]);

/** True when the section cannot show data yet, or the backend declined it. */
function isGated(state: SectionState, payload: PolydPayload | undefined): boolean {
  if (state.state === "loading" || state.state === "idle" || state.state === "error")
    return true;
  return !payload || NOT_SERVED.has(payload.status ?? "");
}

function SectionStatus({ state, emptyHint }: { state: SectionState; emptyHint: string }) {
  if (state.state === "loading" || state.state === "idle") {
    return <Skeleton height={180} />;
  }
  if (state.state === "error") {
    return (
      <Empty
        title="Polymarket feed unavailable"
        body={state.error?.message ?? "The request failed. Try again in a moment."}
      />
    );
  }
  const payload = sectionPayload(state);
  if (payload && NOT_SERVED.has(payload.status ?? "")) {
    return <Empty title="Not available" body={payload.reason ?? emptyHint} />;
  }
  return null;
}

/** Source text for a chart kit `source` prop, with the backend data mode appended when known. */
export function sourceWithMode(source: string, mode: string | null | undefined): string {
  const label = dataModeLabel(mode ?? null);
  return label ? `${source} · ${label}` : source;
}

function SourceLine({
  asOf,
  note,
  mode,
}: {
  asOf?: string | null;
  note?: string;
  mode?: string | null;
}) {
  const time = fmtAsOf(asOf ?? null);
  const label = dataModeLabel(mode ?? null);
  return (
    <div style={sourceStyle}>
      Source: Polymarket{time ? ` · as of ${time}` : ""}
      {label ? ` · ${label}` : ""}
      {note ? ` · ${note}` : ""}
    </div>
  );
}

function OverviewBody({ state }: { state: SectionState }) {
  const payload = sectionPayload(state);
  if (!payload || isGated(state, payload)) {
    return <SectionStatus state={state} emptyHint="Market details are not available." />;
  }

  const card = (key: string) => payload.cards?.find((c) => c.key === key);
  const numberOf = (key: string): number | null => {
    const v = card(key)?.value;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const endDate = card("end_date")?.value;
  const change = numberOf("change_24h");

  return (
    <div>
      <div style={statGridStyle} className="poly-detail-stats">
        <StatCard label="Volume" value={fmtUsd(numberOf("volume"))} />
        <StatCard label="Liquidity" value={fmtUsd(numberOf("liquidity"))} />
        <StatCard label="Open interest" value={fmtUsd(numberOf("open_interest"))} />
        <StatCard label="Last trade" value={fmtCents(numberOf("last_trade"))} />
        <StatCard label="Best bid" value={fmtCents(numberOf("best_bid"))} />
        <StatCard label="Best ask" value={fmtCents(numberOf("best_ask"))} />
        <StatCard
          label="Spread"
          value={fmtCents(numberOf("spread"))}
          caption="Gamma"
        />
        <StatCard
          label="24h change"
          value={
            change == null ? "—" : `${change > 0 ? "+" : ""}${(change * 100).toFixed(2)}%`
          }
          tone={change == null ? "neutral" : change >= 0 ? "positive" : "negative"}
        />
        <StatCard
          label="Ends"
          value={
            typeof endDate === "string" && !Number.isNaN(Date.parse(endDate))
              ? new Date(endDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
              : "—"
          }
        />
      </div>
      {payload.rows && payload.rows.length ? (
        <DataGrid
          ariaLabel="Outcome prices"
          density="compact"
          rows={payload.rows}
          rowKey={(r) => r.outcome}
          columns={[
            { key: "outcome", header: "Outcome" },
            {
              key: "price",
              header: "Price",
              align: "right",
              numeric: true,
              render: (r) => fmtCents(r.price),
            },
            {
              key: "implied_prob",
              header: "Implied",
              align: "right",
              numeric: true,
              render: (r) =>
                r.implied_prob == null ? "—" : `${r.implied_prob.toFixed(1)}%`,
            },
          ]}
        />
      ) : null}
      {payload.description ? <p style={descStyle}>{payload.description}</p> : null}
      <SourceLine asOf={payload.as_of} mode={payload.data_mode} note="Gamma market metadata" />
    </div>
  );
}

type BookView = "ladder" | "depth";
const BOOK_VIEWS: { id: BookView; label: string }[] = [
  { id: "ladder", label: "Ladder" },
  { id: "depth", label: "Depth chart" },
];

function BookBody({
  state,
  slug,
  outcomes,
  outcome,
  onOutcome,
  onPickPrice,
}: {
  state: SectionState;
  slug: string;
  outcomes: string[];
  outcome: number;
  onOutcome: (n: number) => void;
  onPickPrice?: (price: number, side: "bid" | "ask") => void;
}) {
  const payload = sectionPayload(state);
  const [view, setView] = useState<BookView>("ladder");
  const picker =
    outcomes.length > 1 ? (
      <Segmented
        ariaLabel="Outcome"
        options={outcomes.map((label, idx) => ({ id: String(idx), label }))}
        value={String(outcome)}
        onChange={(v) => onOutcome(Number(v))}
      />
    ) : null;

  const gate = <SectionStatus state={state} emptyHint="The order book is not available." />;
  if (state.state === "loading" || state.state === "idle" || state.state === "error") {
    return (
      <>
        {picker}
        {gate}
      </>
    );
  }
  if (
    !payload?.book ||
    payload.status === "provider_unavailable" ||
    payload.status === "not_found"
  ) {
    return (
      <>
        {picker}
        {gate}
      </>
    );
  }
  const book = payload.book;
  const fmtDerived = (v: number | null) => fmtCents(v);
  return (
    <div>
      {picker}
      <div style={statGridStyle}>
        <StatCard label="Mid (derived)" value={fmtDerived(book.mid)} />
        <StatCard
          label="Spread (derived)"
          value={book.spread == null ? "—" : `${(book.spread * 100).toFixed(1)}¢`}
        />
        <StatCard
          label="Microprice"
          value={fmtDerived(book.microprice)}
          caption="size-weighted"
        />
        <StatCard
          label="Imbalance top 10"
          value={
            book.imbalance_top10 == null
              ? "—"
              : `${book.imbalance_top10 > 0 ? "+" : ""}${(book.imbalance_top10 * 100).toFixed(1)}%`
          }
          caption="bid vs ask depth"
        />
        <StatCard
          label="Tick"
          value={book.tick_size == null ? "—" : fmtNum(book.tick_size, 4)}
        />
      </div>
      <div style={controlsStyle}>
        <Segmented
          ariaLabel="Book view"
          options={BOOK_VIEWS.map((v) => ({ id: v.id, label: v.label }))}
          value={view}
          onChange={(v) => setView(v === "depth" ? "depth" : "ladder")}
        />
      </div>
      {view === "ladder" ? (
        <DepthLadder
          bids={book.bids}
          asks={book.asks}
          tickSize={book.tick_size}
          mid={book.mid}
          spread={book.spread}
          source={
            payload?.transport === "ws"
              ? "Polymarket CLOB market channel, live"
              : "Polymarket CLOB book snapshot"
          }
          asOf={book.as_of}
          onPickPrice={onPickPrice}
          ariaLabel={`Order-book ladder, ${outcomes[outcome] ?? "outcome"}`}
          emptyText="The order book is empty for this outcome. No levels are shown."
          testId="poly-ladder"
        />
      ) : book.bids.length || book.asks.length ? (
        <DepthChart
          bids={book.bids.map((l) => [l.price, l.size] as const)}
          asks={book.asks.map((l) => [l.price, l.size] as const)}
          title={`Order book depth${book.tick_size ? ` · tick ${book.tick_size}` : ""}`}
          priceDecimals={tickDecimals(book.tick_size)}
          source={sourceWithMode("Polymarket CLOB", payload.data_mode)}
          asOf={book.as_of}
          exportName={`poly-${slug}-book-${outcome}`}
          emptyText="The order book is empty for this outcome."
          testId="poly-depth"
        />
      ) : (
        <VizEmpty>The order book is empty for this outcome. No levels are shown.</VizEmpty>
      )}
    </div>
  );
}

function HistoryBody({
  state,
  slug,
  outcomes,
  outcome,
  onOutcome,
  interval,
  onInterval,
}: {
  state: SectionState;
  slug: string;
  outcomes: string[];
  outcome: number;
  onOutcome: (n: number) => void;
  interval: IntervalId;
  onInterval: (v: IntervalId) => void;
}) {
  const payload = sectionPayload(state);
  const label = outcomes[outcome] ?? "Outcome";
  const points = useMemo(() => historyToPoints(payload?.history ?? []), [payload?.history]);
  const last = [...points].reverse().find((p) => p.v != null);
  const controls = (
    <div style={controlsStyle}>
      <Segmented
        ariaLabel="History window"
        options={INTERVALS.map((i) => ({ id: i.id, label: i.label }))}
        value={interval}
        onChange={onInterval}
      />
      {outcomes.length > 1 ? (
        <Segmented
          ariaLabel="Outcome"
          options={outcomes.map((o, idx) => ({ id: String(idx), label: o }))}
          value={String(outcome)}
          onChange={(v) => onOutcome(Number(v))}
        />
      ) : null}
    </div>
  );

  if (state.state === "loading" || state.state === "idle" || state.state === "error") {
    return (
      <>
        {controls}
        <SectionStatus state={state} emptyHint="Price history is not available." />
      </>
    );
  }
  if (
    payload?.status === "provider_unavailable" ||
    payload?.status === "not_found" ||
    payload?.status === "unavailable"
  ) {
    return (
      <>
        {controls}
        <SectionStatus
          state={state}
          emptyHint={payload?.reason ?? "Price history is not available."}
        />
      </>
    );
  }
  return (
    <div>
      {controls}
      <div style={readoutStyle} aria-live="polite">
        <span>{label}</span>
        <strong style={{ fontVariantNumeric: "tabular-nums" }}>
          {last?.v == null ? "—" : `${last.v.toFixed(1)}%`}
        </strong>
        <span style={mutedStyle}>{points.length} points</span>
      </div>
      <TimeSeriesChart
          hidePresets
          hideValueModes
        series={[{ id: "outcome", label, points, kind: "line" }]}
        valueFormat={{ suffix: "%", decimals: 1 }}
        normalize="none"
        source={sourceWithMode("Polymarket CLOB prices-history", payload?.data_mode)}
        asOf={payload?.as_of ?? null}
        exportName={`poly-${slug}-${interval}-${outcome}`}
        emptyText={payload?.reason ?? "No price history is published for this window."}
        testId="poly-history"
        height={260}
      />
    </div>
  );
}

function TradesBody({ state, slug }: { state: SectionState; slug: string }) {
  const [minSize, setMinSize] = useState(0);
  const payload = sectionPayload(state);
  if (state.state === "loading" || state.state === "idle" || state.state === "error") {
    return <SectionStatus state={state} emptyHint="Recent trades are not available." />;
  }
  if (
    !payload ||
    payload.status === "provider_unavailable" ||
    payload.status === "not_found" ||
    payload.status === "unavailable"
  ) {
    return <SectionStatus state={state} emptyHint="Recent trades are not available." />;
  }
  const trades = payload.trades ?? [];
  // The pressure readout uses the same minimum-size filter the tape shows, so
  // the numbers and the rows always describe the same prints.
  const shown = minSize > 0 ? trades.filter((t) => Number.isFinite(t.size) && t.size >= minSize) : trades;
  const { buySize, sellSize, pressure } = tradePressure(shown);
  const liveCount = payload.live_count ?? 0;
  return (
    <div>
      <div style={statGridStyle}>
        <StatCard
          label="Buy size"
          value={formatCompact(buySize, 2)}
          caption={`shares, ${shown.length} prints shown`}
        />
        <StatCard
          label="Sell size"
          value={formatCompact(sellSize, 2)}
          caption={minSize > 0 ? `shares, min ${formatCompact(minSize, 2)}` : "shares, all prints"}
        />
        <StatCard
          label="Pressure (derived)"
          value={
            pressure == null
              ? "—"
              : `${pressure > 0 ? "+" : ""}${(pressure * 100).toFixed(0)}%`
          }
          tone={pressure == null ? "neutral" : pressure >= 0 ? "positive" : "negative"}
          caption="size-weighted buy minus sell"
        />
      </div>
      <TradeTape
        trades={toTapeTrades(trades)}
        minSize={minSize}
        onMinSizeChange={setMinSize}
        showMinSizeControl
        title="Recent trades"
        subtitle={slug}
        emptyText="No recent trades were returned for this market."
        testId="poly-tape"
      />
      <SourceLine
        asOf={payload.as_of}
        mode={payload.data_mode}
        note={
          liveCount > 0
            ? `Data API trades plus ${liveCount} live CLOB prints`
            : "Data API trades"
        }
      />
    </div>
  );
}

function RelatedBody({ state }: { state: SectionState }) {
  const payload = sectionPayload(state);
  if (isGated(state, payload)) {
    return <SectionStatus state={state} emptyHint="Related markets are not available." />;
  }
  const rows = payload?.related ?? [];
  if (rows.length === 0) {
    return (
      <Empty
        title="No related markets"
        body={payload?.reason ?? "No sibling markets are listed under this event."}
      />
    );
  }
  const cols: DataGridColumn<PolydRelated>[] = [
    {
      key: "question",
      header: "Market",
      render: (r) => r.question ?? r.slug,
    },
    {
      key: "yes",
      header: "YES",
      numeric: true,
      width: 90,
      render: (r) => (r.implied_prob == null ? "—" : `${r.implied_prob.toFixed(1)}%`),
    },
    {
      key: "liquidity",
      header: "Liquidity",
      numeric: true,
      width: 110,
      render: (r) => fmtUsd(r.liquidity),
    },
    {
      key: "closes",
      header: "Closes",
      width: 110,
      render: (r) => (r.end_date ? r.end_date.slice(0, 10) : "—"),
    },
  ];
  return (
    <div>
      <DataGrid columns={cols} rows={rows} rowKey={(r) => r.slug} density="compact" />
      <SourceLine
        asOf={payload?.as_of}
        mode={payload?.data_mode}
        note={payload?.event?.title ? `event: ${payload.event.title}` : "Gamma event"}
      />
    </div>
  );
}

function CommentsBody({ state }: { state: SectionState }) {
  const payload = sectionPayload(state);
  if (isGated(state, payload)) {
    return <SectionStatus state={state} emptyHint="Comments are not available." />;
  }
  const comments = payload?.comments ?? [];
  if (comments.length === 0) {
    return (
      <Empty
        title="No comments"
        body={payload?.reason ?? "No comments were posted on this event."}
      />
    );
  }
  return (
    <div>
      <ul
        aria-label="Event comments"
        style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 10 }}
      >
        {comments.map((c, i) => (
          <li
            key={c.id ?? `${i}-${c.created_at ?? ""}`}
            style={{
              borderTop: "1px solid var(--border-subtle)",
              paddingTop: 8,
              fontSize: "var(--font-size-sm)",
            }}
          >
            <div style={{ ...mutedStyle, fontVariantNumeric: "tabular-nums" }}>
              {c.author ?? "anonymous"}
              {c.created_at ? ` · ${fmtAsOf(c.created_at) ?? c.created_at}` : ""}
              {c.likes != null ? ` · ${c.likes} likes` : ""}
            </div>
            {/* Plain text: React escapes the body, so no markup from the author is rendered. */}
            <p style={{ margin: "4px 0 0", whiteSpace: "pre-wrap", color: "var(--text-primary)" }}>
              {c.body}
            </p>
          </li>
        ))}
      </ul>
      <SourceLine asOf={payload?.as_of} mode={payload?.data_mode} note="Gamma comments, plain text" />
    </div>
  );
}

function HoldersBody({
  state,
  slug,
  outcomes,
}: {
  state: SectionState;
  slug: string;
  outcomes: string[];
}) {
  const payload = sectionPayload(state);
  const [outcome, setOutcome] = useState("0");
  if (state.state === "loading" || state.state === "idle" || state.state === "error") {
    return <SectionStatus state={state} emptyHint="Holder positions are not available." />;
  }
  if (
    !payload ||
    payload.status === "provider_unavailable" ||
    payload.status === "not_found" ||
    payload.status === "unavailable"
  ) {
    return <SectionStatus state={state} emptyHint="Holder positions are not available." />;
  }
  const holders = payload.holders?.[outcome] ?? [];
  const total = holders.reduce((acc, h) => acc + h.amount, 0);
  const conc = payload.concentration?.[outcome];
  const columns: DataGridColumn<PolydHolder & { share: number }>[] = [
    { key: "rank", header: "#", numeric: true, render: (_r, i) => i + 1, sortable: false },
    { key: "trader", header: "Trader" },
    {
      key: "amount",
      header: "Size",
      align: "right",
      numeric: true,
      render: (r) => formatCompact(r.amount, 2),
    },
    {
      key: "share",
      header: "Share of listed",
      align: "right",
      numeric: true,
      render: (r) => `${(r.share * 100).toFixed(1)}%`,
    },
    {
      key: "avg_price",
      header: "Avg price",
      align: "right",
      numeric: true,
      render: (r) => fmtCents(r.avg_price),
    },
    {
      key: "pnl",
      header: "PnL",
      align: "right",
      numeric: true,
      render: (r) => (r.pnl == null ? "—" : fmtSignedUsd(r.pnl)),
    },
  ];
  const rows = holders.map((h) => ({ ...h, share: total > 0 ? h.amount / total : 0 }));
  // Both sides at once: each outcome's listed size and its share of the listed total.
  const sides = outcomes.map((label, idx) => {
    const sideRows = payload.holders?.[String(idx)] ?? [];
    return {
      key: String(idx),
      label,
      size: sideRows.reduce((acc, h) => acc + h.amount, 0),
      listed: sideRows.length,
    };
  });
  const sidesTotal = sides.reduce((acc, s) => acc + s.size, 0);
  return (
    <div>
      {sides.length > 1 ? (
        <div style={statGridStyle} data-testid="holders-side-split">
          {sides.map((s) => (
            <StatCard
              key={s.key}
              label={`${s.label} size`}
              value={formatCompact(s.size, 2)}
              caption={
                sidesTotal > 0
                  ? `${((s.size / sidesTotal) * 100).toFixed(1)}% of listed size · ${s.listed} holders`
                  : "no listed size"
              }
            />
          ))}
        </div>
      ) : null}
      {outcomes.length > 1 ? (
        <Segmented
          ariaLabel="Holder outcome"
          options={outcomes.map((o, idx) => ({ id: String(idx), label: o }))}
          value={outcome}
          onChange={setOutcome}
        />
      ) : null}
      <div style={statGridStyle}>
        <StatCard
          label="Top 10 share"
          value={
            conc?.top10_share_pct == null ? "—" : `${conc.top10_share_pct.toFixed(1)}%`
          }
          caption={`of ${holders.length} listed holders (derived)`}
        />
        <StatCard
          label="HHI"
          value={conc?.hhi == null ? "—" : Math.round(conc.hhi).toLocaleString("en-US")}
          caption="0 to 10,000, listed holders only"
        />
        <StatCard label="Holders listed" value={holders.length} caption="largest first" />
      </div>
      {rows.length ? (
        <DataGrid
          ariaLabel="Top holders"
          density="compact"
          rows={rows}
          rowKey={(r) => `${r.trader}-${r.amount}`}
          columns={columns}
        />
      ) : (
        <Empty
          title="No holder positions"
          body="The holders feed returned no positions for this outcome."
        />
      )}
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
        <button
          type="button"
          style={closeStyle}
          disabled={!rows.length}
          onClick={() =>
            downloadCsv(
              `poly-${slug}-holders-${outcome}`,
              ["trader", "size", "share", "avg_price"],
              rows.map((r) => [r.trader, r.amount, r.share, r.avg_price]),
              { source: "Polymarket Data API", asOf: payload.as_of ?? null },
            )
          }
        >
          Export CSV
        </button>
      </div>
      <SourceLine asOf={payload.as_of} mode={payload.data_mode} note="Data API holders" />
    </div>
  );
}

// ── Trade tab: prediction-market order ticket (preview only) ─────────────

const SIDE_OPTIONS = [
  { id: "BUY", label: "Buy" },
  { id: "SELL", label: "Sell" },
] as const;
const ORDER_TYPE_OPTIONS = [
  { id: "GTC", label: "GTC" },
  { id: "FOK", label: "FOK" },
  { id: "FAK", label: "FAK" },
] as const;
const ORDER_TYPE_HINT: Record<TicketOrderType, string> = {
  GTC: "Good till cancelled: rests on the book until it fills or you cancel.",
  FOK: "Fill or kill: fills completely at once, or not at all.",
  FAK: "Fill and kill: fills what it can at once and cancels the rest.",
};
/** Shown whenever an order could be placed. Preview only: no backend write endpoint exists. */
export const TICKET_NOT_CONNECTED =
  "Not connected: order placement needs a signed Polymarket account.";

function TradeBody({
  state,
  slug,
  head,
  outcomes,
  outcome,
  onOutcome,
  pick,
}: {
  state: SectionState;
  slug: string;
  head: PolydPayload | undefined;
  outcomes: string[];
  outcome: number;
  onOutcome: (n: number) => void;
  pick?: BookPick | null;
}) {
  const payload = sectionPayload(state);
  const book = payload?.book;
  const market = head?.market;
  const [side, setSide] = useState<TicketSide>("BUY");
  const [orderType, setOrderType] = useState<TicketOrderType>("GTC");
  // null means "not edited yet": the price then follows the book (best ask for BUY, best bid for SELL).
  const [priceEdit, setPriceEdit] = useState<string | null>(null);
  const [sizeText, setSizeText] = useState("");
  const [reviewOpen, setReviewOpen] = useState(false);
  const pickTick = book?.tick_size ?? market?.order_tick_size ?? null;

  // A level picked on the Book tab loads its price (snapped to the tick grid) into the ticket.
  // Keyed on `seq`, so the same level picked twice still reloads the ticket.
  useEffect(() => {
    if (!pick) return;
    setPriceEdit(String(pickTick ? snapToTick(pick.price, pickTick) : pick.price));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new pick reloads the ticket
  }, [pick?.seq]);

  const picker =
    outcomes.length > 1 ? (
      <Segmented
        ariaLabel="Outcome to trade"
        options={outcomes.map((label, idx) => ({ id: String(idx), label }))}
        value={String(outcome)}
        onChange={(v) => {
          setPriceEdit(null);
          onOutcome(Number(v));
        }}
      />
    ) : null;

  if (!book) {
    return (
      <div>
        {picker}
        <SectionStatus
          state={state}
          emptyHint="The order book is not available for this outcome, so no order can be priced."
        />
      </div>
    );
  }

  // Tick: the book's tick first, then the market's order rules. Minimum: Gamma's orderMinSize.
  const tick = book.tick_size ?? market?.order_tick_size ?? null;
  const minSize = market?.order_min_size ?? null;
  const fill = immediatePrice(side, book);
  const priceText = priceEdit ?? (fill != null ? String(fill) : "");
  const price = parseTicketNumber(priceText);
  const size = parseTicketNumber(sizeText);
  const priceCheck = validatePrice(price, tick);
  const sizeCheck = validateSize(size, minSize);
  const valid = priceCheck.ok && sizeCheck.ok && price != null && size != null;
  const notional = orderNotional(price, size);
  const loss = maxLoss(side, price, size);
  const gain = maxGain(side, price, size);
  const ev = expectedValue(side, price, size, book.mid);
  const outcomeLabel = outcomes[outcome] ?? `Outcome ${outcome}`;

  /** Price picked from the book (quick pick or level). Snapped to the tick grid when the tick is known. */
  const pickPrice = (value: number) => {
    setPriceEdit(String(tick ? snapToTick(value, tick) : value));
  };

  const payloadObject =
    valid && price != null && size != null
      ? buildTicketPayload({
          slug,
          conditionId: market?.condition_id ?? null,
          outcome: outcomeLabel,
          tokenId: head?.token_ids?.[outcome] ?? null,
          side,
          price,
          size,
          orderType,
          tick,
        })
      : null;

  const quickPicks: { label: string; value: number | null }[] = [
    { label: "Best bid", value: book.best_bid },
    { label: "Mid", value: book.mid },
    { label: "Best ask", value: book.best_ask },
  ];

  return (
    <div>
      {picker}
      <div style={ticketRowStyle}>
        <Segmented
          ariaLabel="Side"
          options={SIDE_OPTIONS.map((o) => ({ id: o.id, label: o.label }))}
          value={side}
          onChange={(v) => {
            setSide(v as TicketSide);
            setPriceEdit(null);
          }}
        />
        <Segmented
          ariaLabel="Order type"
          options={ORDER_TYPE_OPTIONS.map((o) => ({ id: o.id, label: o.label }))}
          value={orderType}
          onChange={(v) => setOrderType(v as TicketOrderType)}
        />
      </div>
      <p style={mutedStyle}>{ORDER_TYPE_HINT[orderType]}</p>

      <div style={ticketFieldsStyle}>
        <label style={fieldStyle}>
          <span style={fieldLabelStyle}>Price (0 to 1)</span>
          <input
            inputMode="decimal"
            value={priceText}
            onChange={(e) => setPriceEdit(e.target.value)}
            aria-invalid={priceText !== "" && !priceCheck.ok}
            aria-describedby="poly-ticket-price-hint"
            style={inputStyle}
          />
          <span id="poly-ticket-price-hint" style={hintStyle}>
            {tick != null
              ? `Tick ${tick}. Price is a probability: 62¢ is 0.62.`
              : "Tick size not published: the price cannot be validated."}
          </span>
        </label>
        <label style={fieldStyle}>
          <span style={fieldLabelStyle}>Size (shares)</span>
          <input
            inputMode="decimal"
            value={sizeText}
            onChange={(e) => setSizeText(e.target.value)}
            aria-invalid={sizeText !== "" && !sizeCheck.ok}
            aria-describedby="poly-ticket-size-hint"
            style={inputStyle}
          />
          <span id="poly-ticket-size-hint" style={hintStyle}>
            {minSize != null ? `Minimum ${minSize} shares` : "Minimum size not published for this market"}
          </span>
        </label>
      </div>

      <div style={quickRowStyle} role="group" aria-label="Pick price from the book">
        {quickPicks.map((q) => (
          <button
            key={q.label}
            type="button"
            style={closeStyle}
            disabled={q.value == null}
            onClick={() => q.value != null && pickPrice(q.value)}
          >
            {q.label} {q.value == null ? "—" : fmtCents(q.value)}
          </button>
        ))}
      </div>

      {priceText !== "" && !priceCheck.ok ? (
        <p role="alert" style={warnStyle}>
          {priceCheck.message}
        </p>
      ) : null}
      {sizeText !== "" && !sizeCheck.ok ? (
        <p role="alert" style={warnStyle}>
          {sizeCheck.message}
        </p>
      ) : null}

      <div style={statGridStyle}>
        <StatCard
          label={side === "BUY" ? "Cost" : "Proceeds"}
          value={fmtUsd(notional)}
          caption="price times size"
        />
        <StatCard
          label="Max loss"
          value={fmtUsd(loss)}
          caption={side === "BUY" ? "if the outcome fails" : "if the outcome resolves"}
        />
        <StatCard label="Max gain" value={fmtUsd(gain)} caption={side === "BUY" ? "if the outcome resolves" : "if the outcome fails"} />
        <StatCard
          label="Expected value"
          value={ev == null ? "—" : fmtSignedUsd(ev)}
          caption="at the displayed mid (derived)"
        />
      </div>

      <div style={levelsStyle}>
        <LevelList title="Asks (buy at)" levels={book.asks.slice(0, 5)} onPick={pickPrice} />
        <LevelList title="Bids (sell at)" levels={book.bids.slice(0, 5)} onPick={pickPrice} />
      </div>

      <div style={submitRowStyle}>
        <button
          type="button"
          style={closeStyle}
          disabled={!valid}
          onClick={() => setReviewOpen(true)}
        >
          Review order
        </button>
        <button
          type="button"
          style={closeStyle}
          disabled
          aria-disabled="true"
          title={TICKET_NOT_CONNECTED}
        >
          Place order
        </button>
      </div>
      <p role="status" style={mutedStyle}>
        {TICKET_NOT_CONNECTED}
      </p>

      {reviewOpen && payloadObject ? (
        <section
          role="dialog"
          aria-label="Review order"
          style={reviewStyle}
          onKeyDown={(e) => {
            if (e.key === "Escape") setReviewOpen(false);
          }}
        >
          <div style={eyebrowStyle}>Review · nothing is sent</div>
          <p style={descStyle}>
            {side === "BUY" ? "Buy" : "Sell"} {size} shares of &ldquo;{outcomeLabel}&rdquo; at{" "}
            {fmtCents(price)} ({orderType}).{" "}
            {side === "BUY" ? "Cost" : "Proceeds"} {fmtUsd(notional)}.
          </p>
          <pre style={payloadStyle} aria-label="Exact order payload">
            {JSON.stringify(payloadObject, null, 2)}
          </pre>
          <div style={submitRowStyle}>
            <button type="button" style={closeStyle} autoFocus onClick={() => setReviewOpen(false)}>
              Back to ticket
            </button>
            <button type="button" style={closeStyle} disabled aria-disabled="true">
              Submit order
            </button>
          </div>
          <p style={mutedStyle}>Submission stays off until a signed account is connected.</p>
        </section>
      ) : null}

      <SourceLine
        asOf={book.as_of}
        mode={payload?.data_mode}
        note="CLOB book · preview only, nothing is sent"
      />
    </div>
  );
}

function LevelList({
  title,
  levels,
  onPick,
}: {
  title: string;
  levels: PolydLevel[];
  onPick: (price: number) => void;
}) {
  return (
    <div>
      <div style={fieldLabelStyle}>{title}</div>
      {levels.length === 0 ? (
        <div style={mutedStyle}>No levels</div>
      ) : (
        <ul style={levelListStyle}>
          {levels.map((l, i) => (
            <li key={`${l.price}-${i}`}>
              <button type="button" style={levelBtnStyle} onClick={() => onPick(l.price)}>
                <span>{fmtCents(l.price)}</span>
                <span style={mutedStyle}>{formatCompact(l.size, 2)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Leaderboard pane (POLYD) ────────────────────────────────────────────

const PERIODS = [
  { id: "day", label: "Day" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "all", label: "All" },
] as const;
const ORDERS = [
  { id: "pnl", label: "PnL" },
  { id: "vol", label: "Volume" },
] as const;

export function POLYLeaderboardPane() {
  const [period, setPeriod] = usePersistentOption<"day" | "week" | "month" | "all">(
    "showme.poly-lb-period",
    ["day", "week", "month", "all"],
    "week",
  );
  const [order, setOrder] = usePersistentOption<"pnl" | "vol">(
    "showme.poly-lb-order",
    ["pnl", "vol"],
    "pnl",
  );
  const { state, data, error } = useFunction<PolydPayload>({
    code: CODE,
    params: { section: "leaderboard", period, order },
  });
  const payload = data?.data as PolydPayload | undefined;
  const rows = useMemo(() => payload?.leaderboard ?? [], [payload]);
  const settled = state !== "loading" && state !== "idle" && state !== "error";
  const showGrid = settled && payload?.status !== "provider_unavailable";

  const columns: DataGridColumn<PolydLeader>[] = [
    { key: "rank", header: "#", numeric: true, align: "right" },
    { key: "trader", header: "Trader" },
    {
      key: "pnl",
      header: "PnL",
      align: "right",
      numeric: true,
      render: (r) => fmtSignedUsd(r.pnl),
      sortValue: (r) => r.pnl ?? Number.NEGATIVE_INFINITY,
    },
    {
      key: "volume",
      header: "Volume",
      align: "right",
      numeric: true,
      render: (r) => fmtUsd(r.volume),
    },
    {
      key: "trades",
      header: "Trades",
      align: "right",
      numeric: true,
      render: (r) => (r.trades == null ? "—" : formatCompact(r.trades, 0)),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: 12 }}>
      <div style={controlsStyle}>
        <Segmented
          ariaLabel="Leaderboard period"
          options={PERIODS.map((p) => ({ id: p.id, label: p.label }))}
          value={period}
          onChange={setPeriod}
        />
        <Segmented
          ariaLabel="Leaderboard sort"
          options={ORDERS.map((o) => ({ id: o.id, label: o.label }))}
          value={order}
          onChange={setOrder}
        />
        <button
          type="button"
          style={closeStyle}
          disabled={!rows.length}
          onClick={() =>
            downloadCsv(
              `poly-leaderboard-${period}-${order}`,
              ["rank", "trader", "wallet", "pnl", "volume", "trades"],
              rows.map((r) => [
                r.rank,
                r.trader,
                r.wallet ?? "",
                r.pnl,
                r.volume,
                r.trades,
              ]),
              { source: "Polymarket Data API", asOf: payload?.as_of ?? null },
            )
          }
        >
          Export CSV
        </button>
      </div>
      {state === "loading" || state === "idle" ? <Skeleton height={220} /> : null}
      {state === "error" ? (
        <Empty
          title="Leaderboard unavailable"
          body={error?.message ?? "The Polymarket leaderboard could not be reached."}
        />
      ) : null}
      {state !== "loading" &&
      state !== "idle" &&
      state !== "error" &&
      payload?.status === "provider_unavailable" ? (
        <Empty
          title="Leaderboard unavailable"
          body={payload.reason ?? "The Polymarket leaderboard could not be reached."}
        />
      ) : null}
      {showGrid ? (
        rows.length ? (
          <DataGrid
            ariaLabel="Prediction-market leaderboard"
            density="compact"
            rows={rows}
            rowKey={(r) => `${r.rank}-${r.wallet ?? r.trader}`}
            columns={columns}
          />
        ) : (
          <Empty
            title="No traders"
            body={payload?.reason ?? "The leaderboard returned no traders for this window."}
          />
        )
      ) : null}
      <div style={sourceStyle}>
        Source: Polymarket Data API leaderboard
        {payload?.as_of ? ` · as of ${fmtAsOf(payload.as_of)}` : ""}
      </div>
    </div>
  );
}

// ── Styles (theme tokens only) ──────────────────────────────────────────

const panelStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  padding: 14,
  border: "1px solid var(--border-card)",
  borderRadius: "var(--radius-md)",
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  minWidth: 0,
};
const headerStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: 12,
};
const eyebrowStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  textTransform: "uppercase",
  letterSpacing: "0.08em",
};
const titleStyle: CSSProperties = {
  margin: "4px 0 0",
  fontSize: "var(--font-size-md)",
  fontWeight: 600,
};
const closeStyle: CSSProperties = {
  padding: "4px 10px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  background: "var(--surface-3)",
  color: "var(--text-secondary)",
  cursor: "pointer",
  fontSize: "var(--font-size-xs)",
};
const statGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(132px, 1fr))",
  gap: 8,
  margin: "10px 0",
};
const controlsStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
  alignItems: "center",
  margin: "8px 0",
};
const readoutStyle: CSSProperties = {
  display: "flex",
  gap: 10,
  alignItems: "baseline",
  margin: "6px 0",
  color: "var(--text-secondary)",
};
const sourceStyle: CSSProperties = {
  marginTop: 8,
  color: "var(--text-mute)",
  fontSize: "var(--font-size-2xs)",
  fontFamily: "JetBrains Mono, monospace",
};
const mutedStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: "var(--font-size-xs)",
};
const fieldStyle: CSSProperties = { display: "grid", gap: 4, minWidth: 0 };
const fieldLabelStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: "var(--font-size-2xs)",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
};
const hintStyle: CSSProperties = { color: "var(--text-mute)", fontSize: "var(--font-size-2xs)" };
const inputStyle: CSSProperties = {
  padding: "6px 8px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-sm)",
  minWidth: 0,
};
const ticketRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 10,
  alignItems: "center",
  margin: "6px 0",
};
const ticketFieldsStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
  gap: 10,
  margin: "8px 0",
};
const quickRowStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 6, margin: "4px 0" };
const warnStyle: CSSProperties = {
  margin: "4px 0",
  color: "var(--warn)",
  fontSize: "var(--font-size-xs)",
};
const levelsStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
  gap: 12,
  margin: "8px 0",
};
const levelListStyle: CSSProperties = { listStyle: "none", margin: "4px 0 0", padding: 0, display: "grid", gap: 2 };
const levelBtnStyle: CSSProperties = {
  width: "100%",
  display: "flex",
  justifyContent: "space-between",
  gap: 8,
  padding: "3px 6px",
  border: "none",
  background: "transparent",
  color: "var(--text-primary)",
  cursor: "pointer",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-xs)",
};
const submitRowStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, margin: "10px 0 4px" };
const reviewStyle: CSSProperties = {
  marginTop: 10,
  padding: 12,
  border: "1px solid var(--border-strong)",
  borderRadius: "var(--radius-md)",
  background: "var(--surface-1)",
  display: "grid",
  gap: 8,
};
const payloadStyle: CSSProperties = {
  margin: 0,
  padding: 8,
  overflowX: "auto",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  color: "var(--text-secondary)",
  fontSize: "var(--font-size-2xs)",
  fontFamily: "JetBrains Mono, monospace",
};
const descStyle: CSSProperties = {
  color: "var(--text-secondary)",
  fontSize: "var(--font-size-xs)",
  whiteSpace: "pre-wrap",
};
