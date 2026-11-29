/**
 * POLY — Prediction markets (Polymarket-style).
 *
 * Surfaces prediction-market questions on real-world events (elections,
 * policy, crypto milestones) as cards with YES/NO probability-fill bars,
 * reported volume / liquidity, and a close date. Click a card to open the
 * underlying market.
 *
 * The backend (engine/functions/misc/poly.py) reads the KEYLESS public
 * Polymarket Gamma /markets endpoint. Live rows carry
 * `data_mode='delayed_reference'` (the backend never emits `live`); an
 * empty success is `cached_snapshot`, and a real network outage returns
 * `status='provider_unavailable'` with `data_mode='not_configured'` and
 * empty rows — never synthetic markets. This pane surfaces those states
 * honestly, including the backend `reason` on an outage (no keyring
 * credential is involved on the keyless path).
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
import { isMarketSlug, POLYMarketDetail } from "./POLY-detail";
import { POLYBlotter, type PolyAccountState } from "./POLY-blotter";
import type { FunctionPaneProps } from "./registry-types";

// ── Real backend payload shape (engine/functions/misc/poly.py + seed) ────
// One row per market outcome. The seed table_schema declares:
//   market_id, question, outcome, price (0-1), implied_prob (%),
//   liquidity_usd, end_date, source. card_schema: market_count,
//   total_liquidity_usd, top_market, data_mode, as_of.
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
}

interface PolyCard {
  key?: string;
  label?: string;
  value?: number | string | null;
  unit?: string;
}

interface PolyPayload {
  status?: string;
  reason?: string;
  data_mode?: string;
  /** Venue that produced the rows (backend `exchange`). */
  exchange?: string;
  /** Markets hidden by the liquidity floor, so a filtered list never looks complete. */
  liquidity_floor_removed?: number;
  min_liquidity_usd?: number;
  rows?: PolyRow[];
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

// A market groups its outcome rows (YES / NO / candidates) under one
// question so each card renders a single question with stacked odds bars.
interface PolyMarket {
  id: string;
  question: string;
  category?: string | null;
  url?: string | null;
  endDate?: string | null;
  liquidity: number;
  outcomes: { label: string; prob: number }[];
  source?: string | null;
}

// Venue switch (manifest `exchange`). Kalshi rows carry dollar quotes that the
// backend normalises to 0-1; the label per row says which venue priced them.
const EXCHANGES = [
  { id: "polymarket", label: "Polymarket" },
  { id: "kalshi", label: "Kalshi" },
] as const;
type ExchangeId = (typeof EXCHANGES)[number]["id"];
const EXCHANGE_IDS = EXCHANGES.map((e) => e.id);

function sourceLabel(source: string | null | undefined): string {
  if (source === "kalshi_trade_api") return "Kalshi";
  if (source === "polymarket_gamma") return "Polymarket";
  return source ?? "—";
}

const SORTS = [
  { id: "volume", label: "Liquidity" },
  { id: "closes", label: "Closes" },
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

const REFRESH_MS = 60_000;

export function POLYPane({ code }: FunctionPaneProps) {
  const [sort, setSort] = usePersistentOption<SortId>(
    "showme.poly-sort",
    SORT_IDS,
    "volume",
  );
  const [view, setView] = usePersistentOption<ViewId>(
    "showme.poly-view",
    VIEW_IDS,
    "cards",
  );
  const [status, setStatus] = usePersistentOption<StatusId>(
    "showme.poly-status",
    STATUS_IDS,
    "open",
  );
  const [exchange, setExchange] = usePersistentOption<ExchangeId>(
    "showme.poly-exchange",
    EXCHANGE_IDS,
    "polymarket",
  );
  // The topic is a request parameter, so it is applied on submit only, not on
  // every keystroke.
  const [topicDraft, setTopicDraft] = useState("");
  const [topic, setTopic] = useState("");
  // Market (slug) whose detail panel is open below the list; null = closed.
  const [detailId, setDetailId] = useState<string | null>(null);
  // Bundle D / PERF-04. Visibility-aware poll.
  const tick = useVisibilityTick(REFRESH_MS);

  const { state, data, error, refetch } = useFunction<unknown>({
    code,
    params: {
      status,
      // Polymarket is the backend default, so the default request stays unchanged.
      ...(exchange !== "polymarket" ? { exchange } : {}),
      min_liquidity_usd: 10_000,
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

  // Group outcome rows into one market per question, then sort.
  const markets = useMemo<PolyMarket[]>(() => {
    const byQuestion = new Map<string, PolyMarket>();
    for (const r of rawRows) {
      const question = r.question ?? "Untitled market";
      const id = String(r.market_id ?? question);
      const key = `${id}::${question}`;
      let m = byQuestion.get(key);
      if (!m) {
        m = {
          id,
          question,
          category: r.category,
          url: r.url,
          endDate: r.end_date,
          liquidity: 0,
          outcomes: [],
          source: r.source ?? null,
        };
        byQuestion.set(key, m);
      }
      const prob =
        typeof r.implied_prob === "number"
          ? r.implied_prob
          : typeof r.price === "number"
            ? r.price * 100
            : 0;
      m.outcomes.push({ label: r.outcome ?? "YES", prob });
      // Liquidity is a market-level figure repeated on every outcome row:
      // assign it (idempotent), never accumulate it, or binary markets double.
      const liq = numeric(r.liquidity_usd ?? r.volume_usd);
      if (liq != null) m.liquidity = liq;
      if (!m.url && r.url) m.url = r.url;
      if (!m.category && r.category) m.category = r.category;
      if (!m.endDate && r.end_date) m.endDate = r.end_date;
    }
    // Ensure each market shows a YES + NO pair (synthesize NO from YES only
    // when the feed gave a single binary outcome — never fabricate a third).
    const list = Array.from(byQuestion.values()).map((m) => {
      if (m.outcomes.length === 1) {
        const yes = m.outcomes[0];
        const noLabel = /no/i.test(yes.label) ? "YES" : "NO";
        return {
          ...m,
          outcomes: [yes, { label: noLabel, prob: Math.max(0, 100 - yes.prob) }],
        };
      }
      return m;
    });

    list.sort((a, b) => {
      if (sort === "closes") {
        const da = a.endDate ? Date.parse(a.endDate) : Infinity;
        const db = b.endDate ? Date.parse(b.endDate) : Infinity;
        return da - db;
      }
      if (sort === "prob") {
        return topProb(b) - topProb(a);
      }
      return b.liquidity - a.liquidity;
    });
    return list;
  }, [rawRows, sort]);

  const totalLiquidity =
    typeof payload.total_liquidity_usd === "number"
      ? payload.total_liquidity_usd
      : markets.reduce((acc, m) => acc + m.liquidity, 0);
  const marketCount =
    typeof payload.market_count === "number"
      ? payload.market_count
      : markets.length;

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
        render: (m) => (
          <ProbCell value={outcomeProb(m, "yes")} tone="var(--positive)" />
        ),
      },
      {
        key: "no",
        header: "NO",
        numeric: true,
        width: 90,
        render: (m) => (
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

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Prediction markets"
          subtitle={`${marketCount} markets · ${EXCHANGES.find((e) => e.id === exchange)?.label ?? exchange} · ${status} · sort ${sort} · poll ${REFRESH_MS / 1000}s · ${dataMode}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {markets.length} mkt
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
            <select value={status} onChange={(e) => setStatus(e.target.value as StatusId)}>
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
        </div>
        <div style={tabBarStyle}>
          <Tabs
            variant="segmented"
            ariaLabel="Prediction-market exchange"
            items={EXCHANGES.map((e) => ({ id: e.id, label: e.label }))}
            active={exchange}
            onChange={(id) => setExchange(id as ExchangeId)}
          />
          <Tabs
            variant="segmented"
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
          ) : markets.length === 0 ? (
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
                    "No prediction markets matched this status and topic."
              }
              icon="◇"
            />
          ) : (
            <div className="u-grid-gap-14">
              {!isDelayedLive ? (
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

              {typeof payload.liquidity_floor_removed === "number" &&
              payload.liquidity_floor_removed > 0 ? (
                <section style={noticeStyle} data-testid="poly-floor-removed">
                  <span className="u-text-secondary">
                    {payload.liquidity_floor_removed} markets below the{" "}
                    {fmtUsd(payload.min_liquidity_usd ?? 10_000)} liquidity floor are hidden, so this
                    list is not the full set.
                  </span>
                </section>
              ) : null}

              <section style={kpiGrid} aria-label="POLY KPI ribbon">
                <StatCard
                  label="Markets"
                  value={String(marketCount)}
                  caption={`AS OF ${payload.as_of ?? `${utcStamp} UTC`}`}
                  tone="neutral"
                />
                <StatCard
                  label="Total liquidity"
                  value={fmtUsd(totalLiquidity)}
                  caption={`${markets.length} questions`}
                  tone="neutral"
                />
                <StatCard
                  label="Top market"
                  value={
                    payload.top_market ?? truncate(markets[0]?.question ?? "—", 22)
                  }
                  caption={
                    markets[0]
                      ? `${outcomeProb(markets[0], "yes").toFixed(0)}% YES · ${fmtUsd(markets[0].liquidity)}`
                      : "—"
                  }
                  tone="positive"
                />
              </section>

              <div style={sortBarStyle}>
                <span style={sortLabelStyle}>Sort</span>
                <Tabs
                  variant="segmented"
                  items={SORTS.map((s) => ({ id: s.id, label: s.label }))}
                  active={sort}
                  onChange={(id) => setSort(id as SortId)}
                />
              </div>

              <div style={detailId ? splitStyle : undefined}>
              <div style={{ minWidth: 0 }}>
              {view === "cards" ? (
                <div style={cardGridStyle}>
                  {markets.map((m) => (
                    <MarketCard
                      key={`${m.id}-${m.question}`}
                      market={m}
                      onDetails={
                        exchange === "polymarket" && isMarketSlug(m.id) ? setDetailId : undefined
                      }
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
                    if (exchange === "polymarket" && isMarketSlug(m.id)) setDetailId(m.id);
                  }}
                  onRowDoubleClick={(m) => openMarket(m.url)}
                />
              )}

              </div>
              {detailId ? (
                <div style={detailColumnStyle}>
                  <POLYMarketDetail
                    key={detailId}
                    slug={detailId}
                    question={markets.find((m) => m.id === detailId)?.question}
                    onClose={() => setDetailId(null)}
                  />
                </div>
              ) : null}
              </div>

              {payload.methodology ? (
                <section style={methodPanel}>
                  <div style={metaLabel}>Methodology</div>
                  <p style={methodText}>{payload.methodology}</p>
                </section>
              ) : null}
            </div>
          )}
          <div style={{ marginTop: 12 }}>
            <POLYBlotter account={payload.account ?? null} loading={state === "loading"} />
          </div>
        </PaneBody>
        <PaneFooter>
          <StatusSection
            label="provider"
            value={data?.sources?.join(", ") || "polymarket"}
          />
          <StatusDivider />
          <StatusSection label="mode" value={dataMode} tone={isDelayedLive ? "accent" : "warn"} />
          <StatusDivider />
          <StatusSection label="poll" value={`${REFRESH_MS / 1000}s`} />
          <StatusDivider />
          <StatusSection label="markets" value={markets.length} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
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
  const yes = outcomeProb(market, "yes");
  const no = outcomeProb(market, "no");
  /* The card opens the in-app detail; the external market page is a
     separate, explicit action inside the card. */
  const primary = onDetails ? () => onDetails(market.id) : market.url ? () => openMarket(market.url) : undefined;
  return (
    <article
      style={{
        ...cardStyle,
        cursor: primary ? "pointer" : "default",
        borderColor: selected ? "var(--accent)" : undefined,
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
            {market.category ? (
              <Pill tone="accent" variant="soft" withDot={false}>
                {market.category}
              </Pill>
            ) : null}
          </span>
        </div>

        <OddsBar label="YES" value={yes} tone="var(--positive)" />
        <OddsBar label="NO" value={no} tone="var(--negative)" />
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
            Polymarket ↗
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
  value: number;
  tone: string;
}) {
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

function ProbCell({ value, tone }: { value: number; tone: string }) {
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
function topProb(m: PolyMarket): number {
  return m.outcomes.reduce((max, o) => Math.max(max, o.prob), 0);
}

function outcomeProb(m: PolyMarket, side: "yes" | "no"): number {
  const wantYes = side === "yes";
  const match = m.outcomes.find((o) =>
    wantYes ? /^y(es)?$/i.test(o.label) : /^n(o)?$/i.test(o.label),
  );
  if (match) return match.prob;
  // Binary fallback: first outcome = YES, complement = NO.
  const first = m.outcomes[0]?.prob ?? 0;
  return wantYes ? first : Math.max(0, 100 - first);
}

function openMarket(url?: string | null): void {
  if (!url) return;
  window.open(url, "_blank", "noopener,noreferrer");
}

function numeric(v: unknown): number | null {
  if (v == null) return null;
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
  padding: "8px 14px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
};

const kpiGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const sortBarStyle: CSSProperties = {
  display: "flex",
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
