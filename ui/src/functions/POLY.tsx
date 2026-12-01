/**
 * POLY — Prediction-market browser (Polymarket and Kalshi).
 *
 * Browse prediction markets with paging (20 per page, visible total), a sort
 * (volume, liquidity, closes, date, top odds), a Gamma tag chip row, an
 * events-or-markets mode, an end-date window and a minimum-liquidity slider.
 * Search runs as you type (debounced) and on submit.
 *
 * The backend (engine/functions/misc/poly.py) applies every filter, the sort
 * and the page over a full-universe snapshot of the feed (refreshed in the
 * background every 15 minutes, never per poll). Until the first pass completes,
 * or on a topic search and events mode, the total is the size of the scan window
 * (a lower bound when the scan cap is reached) and the notice says so. Rows that the liquidity
 * floor or end-date window hid are disclosed, never silently dropped. A market
 * with no published liquidity shows a dash, not zero.
 *
 * Live rows carry `data_mode='delayed_reference'`; an empty success is
 * `cached_snapshot`; a network outage is `status='provider_unavailable'` with
 * empty rows. No odds are ever fabricated.
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { useUtcStamp } from "@/lib/useUtcStamp";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import { isMarketSlug, POLY_TAB_PARAM, POLYMarketDetail } from "./POLY-detail";
import { mirrorUrlParams, readUrlParam } from "@/lib/url-state";
import { POLYBlotter, type PolyAccountState } from "./POLY-blotter";
import { isKalshiTicker, KalshiMarketDetail } from "./POLY-kalshi-detail";
import type { FunctionPaneProps } from "./registry-types";

// ── Real backend payload shape (engine/functions/misc/poly.py + seed) ────
// One row per market outcome (events: one row per sub-market outcome).
interface PolyRow {
  market_id?: string | number;
  question?: string;
  outcome?: string;
  price?: number; // on-chain mid in [0, 1]
  implied_prob?: number; // price * 100
  liquidity_usd?: number | null;
  volume_usd?: number | null;
  end_date?: string | null;
  url?: string | null;
  category?: string | null;
  /** polymarket_gamma | kalshi_trade_api. */
  source?: string | null;
  /** mid | last_trade | derived_from_yes (Kalshi); absent on Polymarket. */
  price_basis?: string | null;
  /** market | event. */
  kind?: string | null;
}

/** One market or event as the backend shaped it (the page's `markets` list). */
interface PolyApiMarket {
  slug?: string | null;
  question?: string | null;
  kind?: string | null;
  url?: string | null;
  liquidity?: number | null;
  end_date?: string | null;
  sub_market_count?: number | null;
  best_outcome?: string | null;
  best_price?: number | null;
}

/** Full-universe snapshot state (backend `universe`); null for topic, events and Kalshi. */
interface PolyUniverse {
  state?: "scanning" | "refreshing" | "ready" | "stale" | "failed";
  as_of?: string | null;
  complete?: boolean;
  pages?: number;
  rows?: number;
  error?: string | null;
  ttl_s?: number;
  max_pages?: number;
  page_size?: number;
}

interface PolyCard {
  key?: string;
  label?: string;
  value?: number | string | null;
  unit?: string;
}

interface PolyTag {
  id: number | string;
  label: string;
  slug?: string | null;
}

interface PolyPayload {
  status?: string;
  reason?: string;
  data_mode?: string;
  /** Venue that produced the rows (backend `exchange`). */
  exchange?: string;
  /** Markets hidden by the liquidity floor, so a filtered list never looks complete. */
  liquidity_floor_removed?: number;
  /** Markets kept by the floor because they publish no liquidity figure. */
  liquidity_unknown?: number;
  /** Markets hidden by the end-date window (or with no end date). */
  end_window_removed?: number;
  end_before?: string | null;
  min_liquidity_usd?: number;
  total?: number;
  total_is_lower_bound?: boolean;
  universe?: PolyUniverse | null;
  has_more?: boolean;
  offset?: number;
  limit?: number;
  tags?: PolyTag[];
  rows?: PolyRow[];
  markets?: PolyApiMarket[];
  cards?: PolyCard[];
  market_count?: number;
  total_liquidity_usd?: number;
  top_market?: string;
  as_of?: string;
  methodology?: string;
  warnings?: string[];
  /** Signed-account state for the open-orders blotter (credential presence only). */
  account?: PolyAccountState;
}

// A market groups its outcome rows (YES / NO / candidates) under one question.
interface PolyMarket {
  id: string;
  question: string;
  kind: "market" | "event";
  category?: string | null;
  url?: string | null;
  endDate?: string | null;
  /** Null when the venue publishes no liquidity figure: shown as a dash, never zero. */
  liquidity: number | null;
  outcomes: { label: string; prob: number }[];
  source?: string | null;
  subMarketCount?: number | null;
}

// Venue switch (manifest `exchange`). Kalshi rows carry dollar quotes that the
// backend normalises to 0-1; the label per row says which venue priced them.
const EXCHANGES = [
  { id: "polymarket", label: "Polymarket" },
  { id: "kalshi", label: "Kalshi" },
] as const;
type ExchangeId = (typeof EXCHANGES)[number]["id"];
const EXCHANGE_IDS = EXCHANGES.map((e) => e.id);

function asOfLabel(iso: string | null | undefined): string {
  if (!iso) return "not yet";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The honest one-line state of the full-universe pass; null when no pass applies. */
function universeNotice(u: PolyUniverse | null | undefined): string | null {
  if (!u || !u.state) return null;
  const asOf = asOfLabel(u.as_of);
  const rows = typeof u.rows === "number" ? u.rows.toLocaleString("en-US") : "—";
  const minutes = typeof u.ttl_s === "number" ? Math.round(u.ttl_s / 60) : 15;
  switch (u.state) {
    case "scanning":
      return "Full-universe scan in progress. Totals and sorts read the scan window until the first full pass completes; Gamma publishes no market count.";
    case "failed":
      return `Full-universe scan failed (${u.error ?? "unknown error"}). Totals and sorts read the scan window, so the total is a lower bound.`;
    case "stale":
      return `Refresh failed (${u.error ?? "unknown error"}). Showing the full universe as of ${asOf}.`;
    case "refreshing":
      return `Full universe as of ${asOf}; a background refresh is running.`;
    case "ready":
      return u.complete
        ? `Full universe: ${rows} markets as of ${asOf}. Totals and sorts cover every listed market; refreshed every ${minutes} minutes.`
        : `Full universe capped at ${rows} markets (as of ${asOf}). The total is a lower bound and markets beyond the cap are not listed.`;
    default:
      return null;
  }
}

function sourceLabel(source: string | null | undefined): string {
  if (source === "kalshi_trade_api") return "Kalshi";
  if (source === "polymarket_gamma") return "Polymarket";
  return source ?? "—";
}

const SORTS = [
  { id: "volume", label: "Volume" },
  { id: "liquidity", label: "Liquidity" },
  { id: "closes", label: "Closes" },
  { id: "date", label: "Date" },
  { id: "prob", label: "Top odds" },
] as const;
type SortId = (typeof SORTS)[number]["id"];
const SORT_IDS = SORTS.map((s) => s.id);

const VIEWS = [
  { id: "cards", label: "Cards" },
  { id: "table", label: "Table" },
] as const;
type ViewId = (typeof VIEWS)[number]["id"];
const VIEW_IDS = VIEWS.map((v) => v.id);

// Manifest `status` select (poly_seed.py): the backend maps each to Gamma flags.
const STATUSES = [
  { id: "open", label: "Open" },
  { id: "closed", label: "Closed" },
  { id: "resolved", label: "Resolved" },
  { id: "all", label: "All" },
] as const;
type StatusId = (typeof STATUSES)[number]["id"];
const STATUS_IDS = STATUSES.map((s) => s.id);

const MODES = [
  { id: "markets", label: "Markets" },
  { id: "events", label: "Events" },
] as const;
type ModeId = (typeof MODES)[number]["id"];
const MODE_IDS = MODES.map((m) => m.id);

const END_WINDOWS = [
  { id: "any", label: "Any end date", days: null },
  { id: "7d", label: "Ends within 7 days", days: 7 },
  { id: "30d", label: "Ends within 30 days", days: 30 },
  { id: "90d", label: "Ends within 90 days", days: 90 },
  { id: "365d", label: "Ends within 1 year", days: 365 },
] as const;
type EndWindowId = (typeof END_WINDOWS)[number]["id"];

const PAGE_SIZE = 20;

/** Query parameter that holds the open Polymarket market slug, so a shared link restores the detail. */
export const POLY_MARKET_PARAM = "poly_market";

/** Market slug named by the page URL; null unless it is a valid Gamma slug (Kalshi tickers are not). */
export function marketFromUrl(search?: string): string | null {
  const value = readUrlParam(POLY_MARKET_PARAM, search);
  return isMarketSlug(value) ? value : null;
}
const TAG_CHIPS = 12;
/**
 * Accent for the active venue. Polymarket keeps the theme accent; Kalshi uses the
 * theme's second accent when it defines one, so the venue is visible at a glance.
 */
function venueAccent(exchange: string): string {
  return exchange === "kalshi" ? "var(--accent-2, var(--accent))" : "var(--accent)";
}

const LIQ_DEFAULT = 10_000;
const LIQ_MAX = 100_000;
const LIQ_STEP = 1_000;
const TOPIC_DEBOUNCE_MS = 350;
const SLIDER_DEBOUNCE_MS = 300;
const REFRESH_MS = 60_000;

export function POLYPane({ code }: FunctionPaneProps) {
  const [sort, setSort] = usePersistentOption<SortId>("showme.poly-sort", SORT_IDS, "volume");
  const [view, setView] = usePersistentOption<ViewId>("showme.poly-view", VIEW_IDS, "cards");
  const [status, setStatus] = usePersistentOption<StatusId>("showme.poly-status", STATUS_IDS, "open");
  const [exchange, setExchange] = usePersistentOption<ExchangeId>(
    "showme.poly-exchange",
    EXCHANGE_IDS,
    "polymarket",
  );
  const [mode, setMode] = usePersistentOption<ModeId>("showme.poly-mode", MODE_IDS, "markets");
  const [endWindow, setEndWindow] = useState<EndWindowId>("any");
  const [tagId, setTagId] = useState<number | null>(null);
  const [offset, setOffset] = useState(0);
  // The slider drags freely; the request commits after the pointer settles.
  const [minLiq, setMinLiq] = useState(LIQ_DEFAULT);
  const [minLiqDraft, setMinLiqDraft] = useState(LIQ_DEFAULT);
  // The topic is debounced as you type; Search applies it at once.
  const [topicDraft, setTopicDraft] = useState("");
  const [topic, setTopic] = useState("");
  // Market (slug) whose detail panel is open below the list; null = closed.
  // A shared link restores the open Polymarket detail; Kalshi never reads the slug.
  const [detailId, setDetailId] = useState<string | null>(() =>
    exchange === "polymarket" ? marketFromUrl() : null,
  );
  // Bundle D / PERF-04. Visibility-aware poll.
  const tick = useVisibilityTick(REFRESH_MS);

  useEffect(() => {
    const next = topicDraft.trim();
    if (next === topic) return;
    const handle = window.setTimeout(() => {
      setTopic(next);
      setOffset(0);
    }, TOPIC_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [topicDraft, topic]);

  useEffect(() => {
    if (minLiqDraft === minLiq) return;
    const handle = window.setTimeout(() => {
      setMinLiq(minLiqDraft);
      setOffset(0);
    }, SLIDER_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [minLiqDraft, minLiq]);

  // The end-date window is anchored when it is chosen, so polls keep one bound.
  const endBefore = useMemo<string | undefined>(() => {
    const days = END_WINDOWS.find((w) => w.id === endWindow)?.days ?? null;
    if (days == null) return undefined;
    return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  }, [endWindow]);

  const isPolymarket = exchange === "polymarket";
  // Mirror the open market into the page URL (replaceState); closing it also drops the detail tab.
  useEffect(() => {
    const open = isPolymarket && detailId != null && isMarketSlug(detailId);
    mirrorUrlParams({
      [POLY_MARKET_PARAM]: open ? detailId : null,
      ...(open ? {} : { [POLY_TAB_PARAM]: null }),
    });
  }, [detailId, isPolymarket]);
  const { state, data, error, refetch } = useFunction<unknown>({
    code,
    params: {
      status,
      limit: PAGE_SIZE,
      offset,
      sort,
      min_liquidity_usd: minLiq,
      // Polymarket is the backend default, so the default request stays small.
      ...(isPolymarket
        ? {
            mode,
            include_tags: true,
            ...(tagId != null ? { tag_id: tagId } : {}),
          }
        : { exchange }),
      ...(endBefore ? { end_before: endBefore } : {}),
      ...(topic ? { query: topic } : {}),
    },
  });
  // Poll on the visibility tick WITHOUT putting `tick` in params: a changing
  // param key makes useFunction treat every poll as a fresh load (skeleton
  // flash + cleared data). Canonical GLCO/WHAL pattern.
  useEffect(() => {
    if (tick === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tick is the trigger
  }, [tick]);

  const payload = useMemo<PolyPayload>(
    () =>
      data?.data && typeof data.data === "object" && !Array.isArray(data.data)
        ? (data.data as PolyPayload)
        : {},
    [data?.data],
  );

  const dataMode = payload.data_mode ?? "not_configured";
  // The keyless Gamma path labels real live rows "delayed_reference" — the
  // backend never emits "live". "cached_snapshot" is an empty success state;
  // "not_configured" + status provider_unavailable is a real network outage.
  const isDelayedLive = dataMode === "delayed_reference";
  const isOutage = payload.status === "provider_unavailable";
  const warningsList = useMemo(() => {
    const fromPayload = Array.isArray(payload.warnings) ? payload.warnings : [];
    const fromEnvelope = Array.isArray(data?.warnings) ? data?.warnings : [];
    return [...fromPayload, ...fromEnvelope].map((w) => String(w));
  }, [payload.warnings, data?.warnings]);

  const rawRows = useMemo<PolyRow[]>(
    () => (Array.isArray(payload.rows) ? payload.rows : []),
    [payload.rows],
  );

  const apiMarketBySlug = useMemo(() => {
    const map = new Map<string, PolyApiMarket>();
    for (const m of Array.isArray(payload.markets) ? payload.markets : []) {
      if (m.slug) map.set(String(m.slug), m);
    }
    return map;
  }, [payload.markets]);

  // Group outcome rows into one market per question. The backend already sorted
  // and paged the list, so the order here is the order it sent.
  const markets = useMemo<PolyMarket[]>(() => {
    const byQuestion = new Map<string, PolyMarket>();
    for (const r of rawRows) {
      const question = r.question ?? "Untitled market";
      const id = String(r.market_id ?? question);
      const key = `${id}::${question}`;
      const kind: "market" | "event" = r.kind === "event" ? "event" : "market";
      let m = byQuestion.get(key);
      if (!m) {
        const api = apiMarketBySlug.get(id);
        m = {
          id,
          question,
          kind,
          category: r.category,
          url: r.url ?? api?.url ?? null,
          endDate: r.end_date,
          liquidity: null,
          outcomes: [],
          source: r.source ?? null,
          subMarketCount: api?.sub_market_count ?? null,
        };
        byQuestion.set(key, m);
      }
      // A row with no price is a gap: it is not listed as 0%.
      const prob = rowProb(r);
      if (prob != null) m.outcomes.push({ label: r.outcome ?? "YES", prob });
      // Liquidity is a market-level figure repeated on every outcome row:
      // assign it (idempotent), never accumulate it, or binary markets double.
      const liq = numeric(r.liquidity_usd ?? r.volume_usd);
      if (liq != null) m.liquidity = liq;
      if (!m.url && r.url) m.url = r.url;
      if (!m.category && r.category) m.category = r.category;
      if (!m.endDate && r.end_date) m.endDate = r.end_date;
    }
    // A page market with no priced outcome still gets a card (its prices show as
    // a dash), so the page range and the list never disagree.
    const present = new Set(Array.from(byQuestion.values()).map((m) => m.id));
    for (const [id, api] of apiMarketBySlug) {
      if (present.has(id)) continue;
      byQuestion.set(`${id}::${api.question ?? id}`, {
        id,
        question: api.question ?? id,
        kind: api.kind === "event" ? "event" : "market",
        category: null,
        url: api.url ?? null,
        endDate: api.end_date ?? null,
        liquidity: numeric(api.liquidity),
        outcomes: [],
        source: null,
        subMarketCount: api.sub_market_count ?? null,
      });
    }
    // Ensure each binary market shows a YES + NO pair (synthesize NO from YES
    // only when the feed gave a single binary outcome — never fabricate a third).
    return Array.from(byQuestion.values()).map((m) => {
      if (m.kind === "market" && m.outcomes.length === 1) {
        const yes = m.outcomes[0];
        const noLabel = /no/i.test(yes.label) ? "YES" : "NO";
        return {
          ...m,
          outcomes: [yes, { label: noLabel, prob: Math.max(0, 100 - yes.prob) }],
        };
      }
      return m;
    });
  }, [rawRows, apiMarketBySlug]);

  const total = typeof payload.total === "number" ? payload.total : markets.length;
  const lowerBound = payload.total_is_lower_bound === true;
  const hasMore = payload.has_more === true;
  const pageFrom = markets.length ? offset + 1 : 0;
  const pageTo = offset + markets.length;

  const totalLiquidity =
    typeof payload.total_liquidity_usd === "number"
      ? payload.total_liquidity_usd
      : markets.reduce((acc, m) => acc + (m.liquidity ?? 0), 0);

  const utcStamp = useUtcStamp(tick);

  const cols = useMemo<DataGridColumn<PolyMarket>[]>(
    () => [
      {
        key: "question",
        header: "Market",
        render: (m) => (
          <button
            type="button"
            onClick={() => openMarket(m.url)}
            disabled={!m.url}
            style={{ ...questionLinkStyle, cursor: m.url ? "pointer" : "default" }}
            title={m.url ? "Open market" : undefined}
          >
            {m.question}
          </button>
        ),
      },
      {
        key: "yes",
        header: "YES",
        numeric: true,
        width: 90,
        render: (m) =>
          m.kind === "event" ? (
            <span style={mutedNumStyle}>{m.subMarketCount ?? "—"} sub</span>
          ) : (
            <ProbCell value={outcomeProb(m, "yes")} tone="var(--positive)" />
          ),
      },
      {
        key: "no",
        header: "NO",
        numeric: true,
        width: 90,
        render: (m) =>
          m.kind === "event" ? (
            <span style={mutedNumStyle} title="An event has no single NO price">
              —
            </span>
          ) : (
            <ProbCell value={outcomeProb(m, "no")} tone="var(--negative)" />
          ),
      },
      {
        key: "liquidity",
        header: "Liquidity",
        numeric: true,
        width: 104,
        render: (m) => <span style={mutedNumStyle}>{fmtUsd(m.liquidity)}</span>,
      },
      {
        key: "endDate",
        header: "Closes",
        width: 132,
        render: (m) => (
          <span style={mutedNumStyle}>
            {fmtDate(m.endDate)}
            {daysLeft(m.endDate) != null ? (
              <span style={daysTagStyle}>{daysLeft(m.endDate)}d</span>
            ) : null}
          </span>
        ),
      },
      {
        key: "category",
        header: "Topic",
        width: 110,
        render: (m) =>
          m.category ? (
            <Pill tone="muted" variant="soft" withDot={false}>
              {m.category}
            </Pill>
          ) : (
            "—"
          ),
      },
      {
        key: "source",
        header: "Source",
        width: 104,
        render: (m) => <span style={mutedNumStyle}>{sourceLabel(m.source)}</span>,
      },
    ],
    [],
  );

  // Every filter change returns to the first page, so a page never shows a
  // stale offset under new filters.
  const pickStatus = (next: StatusId) => {
    setStatus(next);
    setOffset(0);
  };
  const pickSort = (next: SortId) => {
    setSort(next);
    setOffset(0);
  };
  const pickMode = (next: ModeId) => {
    setMode(next);
    setOffset(0);
    setDetailId(null);
  };
  const pickExchange = (next: ExchangeId) => {
    setExchange(next);
    setOffset(0);
    setTagId(null);
    setDetailId(null);
  };
  const pickEndWindow = (next: EndWindowId) => {
    setEndWindow(next);
    setOffset(0);
  };
  const pickTag = (next: number | null) => {
    setTagId(next);
    setOffset(0);
  };

  const tags = isPolymarket && Array.isArray(payload.tags) ? payload.tags.slice(0, TAG_CHIPS) : [];
  // Polymarket rows open the Gamma/CLOB drawer; Kalshi rows open the Kalshi book and prints.
  const detailEnabled = (m: PolyMarket) =>
    m.kind === "market" && (isPolymarket ? isMarketSlug(m.id) : isKalshiTicker(m.id));

  // The venue accent follows the active exchange; the theme accent stays the default.
  const venueStyle = { "--venue-accent": venueAccent(exchange) } as CSSProperties;

  return (
    <div className="u-pane-host" style={venueStyle} data-venue={exchange}>
      <Pane>
        <PaneHeader
          code={code}
          title="Prediction markets"
          subtitle={`${total}${lowerBound ? "+" : ""} ${mode === "events" && isPolymarket ? "events" : "markets"} · ${EXCHANGES.find((e) => e.id === exchange)?.label ?? exchange} · ${status} · sort ${sort} · poll ${REFRESH_MS / 1000}s · ${dataMode}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {markets.length} shown
              </Pill>
              <Pill tone="accent" variant="soft" withDot={false}>
                {utcStamp} UTC
              </Pill>
              <Pill tone={isDelayedLive ? "accent" : "warn"} variant="soft">
                {dataMode.replace(/_/g, " ")}
              </Pill>
              <LoadStatePill state={state} />
            </FunctionControlGroup>
          }
        />
        <div style={filterBarStyle}>
          <label style={filterFieldStyle}>
            <span style={sortLabelStyle}>Status</span>
            <select value={status} onChange={(e) => pickStatus(e.target.value as StatusId)}>
              {STATUSES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <form
            style={filterFieldStyle}
            onSubmit={(e) => {
              e.preventDefault();
              setTopic(topicDraft.trim());
              setOffset(0);
            }}
          >
            <label style={filterFieldStyle}>
              <span style={sortLabelStyle}>Topic</span>
              <input
                value={topicDraft}
                onChange={(e) => setTopicDraft(e.target.value)}
                placeholder="e.g. fed cuts"
                spellCheck={false}
              />
            </label>
            <button type="submit" className="btn">
              Search
            </button>
          </form>
          <label style={filterFieldStyle}>
            <span style={sortLabelStyle}>Ends</span>
            <select value={endWindow} onChange={(e) => pickEndWindow(e.target.value as EndWindowId)}>
              {END_WINDOWS.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.label}
                </option>
              ))}
            </select>
          </label>
          <label style={filterFieldStyle}>
            <span style={sortLabelStyle}>Min liquidity</span>
            <input
              type="range"
              aria-label="Minimum liquidity"
              min={0}
              max={LIQ_MAX}
              step={LIQ_STEP}
              value={minLiqDraft}
              onChange={(e) => setMinLiqDraft(Number(e.target.value))}
            />
            <span style={mutedNumStyle} data-testid="poly-min-liquidity">
              {fmtUsd(minLiqDraft)}
            </span>
          </label>
        </div>
        <div style={tabBarStyle}>
          <Tabs
            variant="segmented"
            ariaLabel="Prediction-market exchange"
            items={EXCHANGES.map((e) => ({ id: e.id, label: e.label }))}
            active={exchange}
            onChange={(id) => pickExchange(id as ExchangeId)}
          />
          {isPolymarket ? (
            <Tabs
              variant="segmented"
              ariaLabel="Browse markets or events"
              items={MODES.map((m) => ({ id: m.id, label: m.label }))}
              active={mode}
              onChange={(id) => pickMode(id as ModeId)}
            />
          ) : null}
          <Tabs
            variant="segmented"
            ariaLabel="Result layout"
            items={VIEWS.map((v) => ({ id: v.id, label: v.label }))}
            active={view}
            onChange={(id) => setView(id as ViewId)}
          />
        </div>
        <PaneBody>
          {state === "loading" || state === "idle" ? (
            <Skeleton height={320} />
          ) : state === "error" ? (
            <Empty title="Function error" body={error?.message ?? "—"} icon="!" />
          ) : (
            <div className="u-grid-gap-14">
              {!isDelayedLive && markets.length > 0 ? (
                <section style={noticeStyle}>
                  <strong className="u-text-warn">
                    {isOutage ? "feed unavailable" : dataMode.replace(/_/g, " ")}
                  </strong>
                  <span className="u-text-secondary">
                    {isOutage
                      ? payload.reason ??
                        "Polymarket Gamma feed unreachable — values below are a labelled snapshot, not live odds."
                      : "Provider returned a labelled snapshot mode. Treat odds as delayed reference, not live tape."}
                  </span>
                </section>
              ) : null}

              {warningsList.length ? (
                <section style={warningBox}>
                  <strong className="u-text-warn">Provider warnings</strong>
                  <ul style={warningList}>
                    {warningsList.slice(0, 3).map((w, i) => (
                      <li key={i} className="u-text-secondary">
                        {w}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {universeNotice(payload.universe) ? (
                <section style={noticeStyle} data-testid="poly-universe">
                  <span className="u-text-secondary">{universeNotice(payload.universe)}</span>
                </section>
              ) : null}

              {typeof payload.liquidity_floor_removed === "number" &&
              payload.liquidity_floor_removed > 0 ? (
                <section style={noticeStyle} data-testid="poly-floor-removed">
                  <span className="u-text-secondary">
                    {payload.liquidity_floor_removed} markets below the{" "}
                    {fmtUsd(payload.min_liquidity_usd ?? minLiq)} liquidity floor are hidden, so this
                    list is not the full set.
                  </span>
                </section>
              ) : null}

              {typeof payload.end_window_removed === "number" && payload.end_window_removed > 0 ? (
                <section style={noticeStyle} data-testid="poly-end-removed">
                  <span className="u-text-secondary">
                    {payload.end_window_removed} markets are hidden by the end-date window
                    {payload.end_before ? ` (ends after ${payload.end_before}, or no end date)` : ""}.
                  </span>
                </section>
              ) : null}

              {markets.length === 0 ? (
                <Empty
                  title={
                    isOutage
                      ? "Prediction market feed unavailable"
                      : status === "all"
                        ? "No markets"
                        : `No ${status} markets`
                  }
                  body={
                    isOutage
                      ? payload.reason ??
                        warningsList[0] ??
                        "The keyless Polymarket Gamma feed is unreachable — no odds are fabricated."
                      : warningsList[0] ??
                        "No prediction markets matched this status, topic and filters."
                  }
                  icon="◇"
                />
              ) : (
                <>
                  <section style={kpiGrid} aria-label="POLY KPI ribbon">
                    <StatCard
                      label="Markets"
                      value={`${total}${lowerBound ? "+" : ""}`}
                      caption={`AS OF ${payload.as_of ?? `${utcStamp} UTC`}`}
                      tone="neutral"
                    />
                    <StatCard
                      label="Total liquidity"
                      value={fmtUsd(totalLiquidity)}
                      caption={`${markets.length} on this page`}
                      tone="neutral"
                    />
                    <StatCard
                      label="Top market"
                      value={payload.top_market ?? truncate(markets[0]?.question ?? "—", 22)}
                      caption={
                        markets[0] && markets[0].kind === "market"
                          ? `${topYes(markets[0])} YES · ${fmtUsd(markets[0].liquidity)}`
                          : markets[0]
                            ? `${markets[0].subMarketCount ?? 0} sub-markets`
                            : "—"
                      }
                      tone="positive"
                    />
                  </section>

                  {tags.length ? (
                    <div style={chipRowStyle} role="group" aria-label="Tags">
                      <span style={sortLabelStyle}>Tags</span>
                      <button
                        type="button"
                        onClick={() => pickTag(null)}
                        aria-pressed={tagId == null}
                        style={cardActionStyle(tagId == null)}
                      >
                        All
                      </button>
                      {tags.map((t) => {
                        const id = Number(t.id);
                        const active = tagId === id;
                        return (
                          <button
                            key={String(t.id)}
                            type="button"
                            onClick={() => pickTag(active ? null : id)}
                            aria-pressed={active}
                            style={cardActionStyle(active)}
                          >
                            {t.label}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  <div style={pagerBarStyle}>
                    <div style={sortBarStyle}>
                      <span style={sortLabelStyle}>Sort</span>
                      <Tabs
                        variant="segmented"
                        items={SORTS.map((s) => ({ id: s.id, label: s.label }))}
                        active={sort}
                        onChange={(id) => pickSort(id as SortId)}
                      />
                    </div>
                    <div style={pagerControlsStyle}>
                      <span style={mutedNumStyle} data-testid="poly-page-range">
                        {pageFrom}–{pageTo} of {total}
                        {lowerBound ? "+" : ""}
                      </span>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                        disabled={offset === 0}
                        aria-label="Previous page"
                      >
                        Prev
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setOffset(offset + PAGE_SIZE)}
                        disabled={!hasMore}
                        aria-label="Next page"
                      >
                        Next
                      </button>
                    </div>
                  </div>

                  <div style={detailId ? splitStyle : undefined}>
                    <div style={{ minWidth: 0 }}>
                      {view === "cards" ? (
                        <div style={cardGridStyle}>
                          {markets.map((m) => (
                            <MarketCard
                              key={`${m.id}-${m.question}`}
                              market={m}
                              onDetails={detailEnabled(m) ? setDetailId : undefined}
                              selected={m.id === detailId}
                            />
                          ))}
                        </div>
                      ) : (
                        <DataGrid
                          columns={cols}
                          rows={markets}
                          rowKey={(m) => `${m.id}-${m.question}`}
                          density="compact"
                          onRowClick={(m) => {
                            if (detailEnabled(m)) setDetailId(m.id);
                          }}
                          onRowDoubleClick={(m) => openMarket(m.url)}
                        />
                      )}
                    </div>
                    {detailId ? (
                      <div style={detailColumnStyle}>
                        {isPolymarket ? (
                          <POLYMarketDetail
                            key={detailId}
                            slug={detailId}
                            question={markets.find((m) => m.id === detailId)?.question}
                            onClose={() => setDetailId(null)}
                          />
                        ) : (
                          <KalshiMarketDetail
                            key={detailId}
                            ticker={detailId}
                            question={markets.find((m) => m.id === detailId)?.question}
                            onClose={() => setDetailId(null)}
                          />
                        )}
                      </div>
                    ) : null}
                  </div>
                </>
              )}

              {payload.methodology ? (
                <section style={methodPanel}>
                  <div style={metaLabel}>Methodology</div>
                  <p style={methodText}>{payload.methodology}</p>
                </section>
              ) : null}
            </div>
          )}
          {/* Open orders are Polymarket CLOB account state; Kalshi has no signed account here. */}
          {isPolymarket ? (
            <div style={{ marginTop: 12 }}>
              <POLYBlotter account={payload.account ?? null} loading={state === "loading"} />
            </div>
          ) : null}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="provider" value={data?.sources?.join(", ") || "polymarket"} />
          <StatusDivider />
          <StatusSection label="mode" value={dataMode} tone={isDelayedLive ? "accent" : "warn"} />
          <StatusDivider />
          <StatusSection label="poll" value={`${REFRESH_MS / 1000}s`} />
          <StatusDivider />
          <StatusSection label="markets" value={`${total}${lowerBound ? "+" : ""}`} />
          <StatusDivider />
          <StatusSection label="elapsed" value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`} />
        </PaneFooter>
      </Pane>
    </div>
  );
}

// ── card ──────────────────────────────────────────────────────────────
function MarketCard({
  market,
  onDetails,
  selected = false,
}: {
  market: PolyMarket;
  onDetails?: (slug: string) => void;
  selected?: boolean;
}) {
  const days = daysLeft(market.endDate);
  const isEvent = market.kind === "event";
  // An event lists its leading outcomes, never a fabricated YES/NO pair.
  const eventOutcomes = isEvent
    ? [...market.outcomes].sort((a, b) => b.prob - a.prob).slice(0, 3)
    : [];
  const yes = isEvent ? null : outcomeProb(market, "yes");
  const no = isEvent ? null : outcomeProb(market, "no");
  /* The card opens the in-app detail; the external market page is a
     separate, explicit action inside the card. */
  const primary = onDetails ? () => onDetails(market.id) : market.url ? () => openMarket(market.url) : undefined;
  return (
    <article
      style={{
        ...cardStyle,
        cursor: primary ? "pointer" : "default",
        borderColor: selected ? "var(--venue-accent)" : undefined,
      }}
      aria-current={selected ? "true" : undefined}
    >
      <div
        role={primary ? "button" : undefined}
        tabIndex={primary ? 0 : undefined}
        onClick={primary}
        onKeyDown={(e) => {
          if (primary && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            primary();
          }
        }}
        title={onDetails ? "Show market detail" : market.url ? "Open market" : undefined}
        style={{ display: "flex", flexDirection: "column", gap: 8, outline: "none" }}
      >
        <div style={cardTopStyle}>
          <span style={questionStyle}>{market.question}</span>
          <span style={{ display: "inline-flex", gap: 4 }}>
            {market.source ? (
              <Pill tone="muted" variant="soft" withDot={false}>
                {sourceLabel(market.source)}
              </Pill>
            ) : null}
            {isEvent ? (
              <Pill tone="accent" variant="soft" withDot={false}>
                {market.subMarketCount ?? market.outcomes.length} sub-markets
              </Pill>
            ) : null}
            {market.category ? (
              <Pill tone="accent" variant="soft" withDot={false}>
                {market.category}
              </Pill>
            ) : null}
          </span>
        </div>

        {isEvent ? (
          eventOutcomes.map((o) => (
            <OddsBar key={o.label} label={truncate(o.label, 28)} value={o.prob} tone="var(--venue-accent)" />
          ))
        ) : (
          <>
            <OddsBar label="YES" value={yes} tone="var(--positive)" />
            <OddsBar label="NO" value={no} tone="var(--negative)" />
          </>
        )}
      </div>

      <div style={metaRowStyle}>
        <span>Liq {fmtUsd(market.liquidity)}</span>
        <span>
          {fmtDate(market.endDate)}
          {days != null && days >= 0 ? ` · ${days}d` : ""}
        </span>
      </div>
      <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
        {onDetails ? (
          <button
            type="button"
            onClick={() => onDetails(market.id)}
            aria-pressed={selected}
            style={cardActionStyle(selected)}
          >
            {selected ? "Showing detail" : "Detail"}
          </button>
        ) : null}
        {market.url ? (
          <button type="button" onClick={() => openMarket(market.url)} style={cardActionStyle(false)} title="Open on Polymarket">
            {sourceLabel(market.source) === "Kalshi" ? "Kalshi ↗" : "Polymarket ↗"}
          </button>
        ) : null}
      </div>
    </article>
  );
}

function cardActionStyle(active: boolean): CSSProperties {
  return {
    padding: "2px 8px",
    border: "1px solid var(--border-subtle)",
    borderRadius: "var(--radius-sm)",
    background: active ? "var(--surface-2)" : "transparent",
    color: active ? "var(--text-primary)" : "var(--text-mute)",
    cursor: "pointer",
    fontSize: "var(--font-size-2xs)",
  };
}

function OddsBar({
  label,
  value,
  tone,
}: {
  label: string;
  value: number | null;
  tone: string;
}) {
  if (value == null) {
    return (
      <div style={oddsRowStyle}>
        <div style={{ ...oddsLabelStyle, color: tone }}>
          <span>{label}</span>
          <span>—</span>
        </div>
      </div>
    );
  }
  const pct = Math.max(0, Math.min(100, value));
  const intensity = 0.3 + Math.min(value / 100, 1) * 0.55;
  return (
    <div style={oddsRowStyle}>
      <div style={{ ...oddsLabelStyle, color: tone }}>
        <span>{label}</span>
        <span>{pct.toFixed(1)}%</span>
      </div>
      <div style={barTrackStyle} aria-hidden>
        <div
          style={{
            ...barFillStyle,
            width: `${pct}%`,
            background: `color-mix(in srgb, ${tone} ${(intensity * 100).toFixed(0)}%, transparent)`,
          }}
        />
      </div>
    </div>
  );
}

function ProbCell({ value, tone }: { value: number | null; tone: string }) {
  if (value == null) return <span style={mutedNumStyle}>—</span>;
  const pct = Math.max(0, Math.min(100, value));
  return (
    <span style={probCellWrap}>
      <span style={probCellTrack} aria-hidden>
        <span
          style={{
            ...barFillStyle,
            width: `${pct}%`,
            background: `color-mix(in srgb, ${tone} 55%, transparent)`,
          }}
        />
      </span>
      <span style={{ ...probCellLabel, color: tone }}>{pct.toFixed(0)}%</span>
    </span>
  );
}

// ── helpers ─────────────────────────────────────────────────────────────
/** Implied percent for one backend row, or null when the row carries no price. */
function rowProb(r: PolyRow): number | null {
  if (typeof r.implied_prob === "number" && Number.isFinite(r.implied_prob)) return r.implied_prob;
  if (typeof r.price === "number" && Number.isFinite(r.price)) return r.price * 100;
  return null;
}

function topYes(m: PolyMarket): string {
  const yes = outcomeProb(m, "yes");
  return yes == null ? "—" : `${yes.toFixed(0)}%`;
}

/** YES or NO percent of a market, or null when no price is known (shown as a dash). */
function outcomeProb(m: PolyMarket, side: "yes" | "no"): number | null {
  const wantYes = side === "yes";
  const match = m.outcomes.find((o) =>
    wantYes ? /^y(es)?$/i.test(o.label) : /^n(o)?$/i.test(o.label),
  );
  if (match) return match.prob;
  // Binary fallback: first outcome = YES, complement = NO.
  const first = m.outcomes[0]?.prob;
  if (first == null) return null;
  return wantYes ? first : Math.max(0, 100 - first);
}

function openMarket(url?: string | null): void {
  if (!url) return;
  window.open(url, "_blank", "noopener,noreferrer");
}

function numeric(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function fmtUsd(v: number | undefined | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

function fmtDate(d: string | undefined | null): string {
  if (!d) return "—";
  const parsed = new Date(d);
  if (Number.isNaN(parsed.getTime())) return String(d).slice(0, 10);
  return parsed.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "2-digit",
  });
}

function daysLeft(d: string | undefined | null): number | null {
  if (!d) return null;
  const parsed = new Date(d);
  if (Number.isNaN(parsed.getTime())) return null;
  return Math.round((parsed.getTime() - Date.now()) / 86_400_000);
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// ── styles ──────────────────────────────────────────────────────────────
const filterBarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 12,
  padding: "8px 14px",
  borderBottom: "1px solid var(--border-subtle)",
};

const filterFieldStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
};

const tabBarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 10,
  padding: "8px 14px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
};

const kpiGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const chipRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
};

const pagerBarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 10,
};

const pagerControlsStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
};

const sortBarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 10,
};

const sortLabelStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  textTransform: "uppercase",
  letterSpacing: "0.08em",
};

/* With a market open, the list and the detail sit side by side; the detail
   stays in view (sticky) while the list scrolls. */
const splitStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) minmax(420px, 46%)",
  gap: 12,
  alignItems: "start",
};

const detailColumnStyle: CSSProperties = {
  position: "sticky",
  top: 0,
  maxHeight: "calc(100vh - 160px)",
  overflowY: "auto",
  minWidth: 0,
};

const cardGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
  gap: 10,
};

const cardStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 9,
  padding: "11px 13px",
  border: "1px solid var(--border-card)",
  borderRadius: "var(--radius-md)",
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  textAlign: "left",
  width: "100%",
  font: "inherit",
  transition: "border-color var(--motion-base), transform var(--motion-base)",
};

const cardTopStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "space-between",
  gap: 8,
};

const questionStyle: CSSProperties = {
  fontSize: 12.5,
  fontWeight: 600,
  lineHeight: 1.32,
  color: "var(--text-display)",
};

const oddsRowStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 5,
};

const oddsLabelStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  width: "100%",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.06em",
  fontVariantNumeric: "tabular-nums",
};

const barTrackStyle: CSSProperties = {
  position: "relative",
  height: 7,
  borderRadius: 999,
  background: "var(--surface-3)",
  overflow: "hidden",
};

const barFillStyle: CSSProperties = {
  position: "absolute",
  top: 0,
  left: 0,
  height: "100%",
  borderRadius: 999,
  transition: "width var(--motion-base)",
};

const metaRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.02em",
};

const questionLinkStyle: CSSProperties = {
  background: "transparent",
  border: "none",
  color: "var(--text-secondary)",
  font: "inherit",
  fontWeight: 600,
  padding: 0,
  textAlign: "left",
};

const probCellWrap: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  width: "100%",
};

const probCellTrack: CSSProperties = {
  position: "relative",
  flex: "1 1 auto",
  height: 7,
  background: "var(--surface-3)",
  borderRadius: 999,
  overflow: "hidden",
};

const probCellLabel: CSSProperties = {
  flex: "0 0 auto",
  width: 36,
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-xs)",
  fontWeight: 600,
  textAlign: "right",
};

const mutedNumStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
  display: "inline-flex",
  alignItems: "baseline",
  gap: 5,
};

const daysTagStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.04em",
};

const noticeStyle: CSSProperties = {
  border: "1px solid color-mix(in srgb, var(--warn) 40%, transparent)",
  background: "var(--warn-soft)",
  borderRadius: "var(--radius-sm)",
  padding: "9px 10px",
  display: "grid",
  gap: 4,
  fontSize: "var(--font-size-md)",
};

const warningBox: CSSProperties = {
  border: "1px solid color-mix(in srgb, var(--warn) 30%, transparent)",
  background: "var(--surface-2)",
  borderRadius: "var(--radius-sm)",
  padding: "8px 10px",
  display: "grid",
  gap: 4,
};

const warningList: CSSProperties = {
  margin: 0,
  paddingLeft: 18,
  fontSize: "var(--font-size-xs)",
};

const methodPanel: CSSProperties = {
  border: "1px solid var(--border-card)",
  borderRadius: "var(--radius-md)",
  padding: 12,
  background: "var(--surface-2)",
};

const metaLabel: CSSProperties = {
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  marginBottom: 6,
};

const methodText: CSSProperties = {
  margin: 0,
  color: "var(--text-secondary)",
  lineHeight: 1.5,
  fontSize: "var(--font-size-md)",
};
