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
import { useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Skeleton,
  StatCard,
  Tabs,
} from "@/design-system";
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
  };
  outcomes?: string[];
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
  { id: "trades", label: "Trades" },
  { id: "holders", label: "Holders" },
  { id: "related", label: "Related" },
  { id: "comments", label: "Comments" },
] as const;
type TabId = (typeof TABS)[number]["id"];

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

export interface POLYMarketDetailProps {
  slug: string;
  question?: string;
  onClose?: () => void;
  /** Receives a price picked from the order-book ladder (for the trade ticket). */
  onPickPrice?: (price: number, side: "bid" | "ask") => void;
}

export function POLYMarketDetail({ slug, question, onClose, onPickPrice }: POLYMarketDetailProps) {
  const [tab, setTab] = useState<TabId>("overview");
  const [interval, setInterval] = usePersistentOption<IntervalId>(
    "showme.poly-detail-interval",
    INTERVAL_IDS,
    "1w",
  );
  const [outcome, setOutcome] = useState(0);

  const overview = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "overview" },
    enabled: Boolean(slug),
  });
  const book = useFunction<PolydPayload>({
    code: CODE,
    params: { slug, section: "book", outcome_index: outcome },
    enabled: Boolean(slug) && tab === "book",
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
            onPickPrice={onPickPrice}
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

function SourceLine({ asOf, note }: { asOf?: string | null; note?: string }) {
  const time = fmtAsOf(asOf ?? null);
  return (
    <div style={sourceStyle}>
      Source: Polymarket{time ? ` · as of ${time}` : ""}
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
      <SourceLine asOf={payload.as_of} note="Gamma market metadata" />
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
          source="Polymarket CLOB"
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
        source="Polymarket CLOB prices-history"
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
      <SourceLine asOf={payload?.as_of} note="Gamma comments, plain text" />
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
  ];
  const rows = holders.map((h) => ({ ...h, share: total > 0 ? h.amount / total : 0 }));
  return (
    <div>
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
          value={conc?.hhi == null ? "—" : formatCompact(conc.hhi, 0)}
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
      <SourceLine asOf={payload.as_of} note="Data API holders" />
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
const descStyle: CSSProperties = {
  color: "var(--text-secondary)",
  fontSize: "var(--font-size-xs)",
  whiteSpace: "pre-wrap",
};
