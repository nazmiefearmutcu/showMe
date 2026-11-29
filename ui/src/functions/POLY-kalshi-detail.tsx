/**
 * POLY Kalshi market detail: the public YES bid ladder and the recent prints for
 * one Kalshi ticker. POLYD serves both sections with exchange=kalshi (keyless
 * trade API). The Polymarket drawer (POLY-detail.tsx) is separate and untouched.
 *
 * Prices are dollar quotes in [0, 1] shown in cents. A missing value is "—", never
 * zero. Kalshi combo (KXMVE) markets publish no resting book, so their empty book
 * is named as such instead of looking like a broken feed.
 */
import { useMemo, useState, type CSSProperties } from "react";
import { Empty, Skeleton, StatCard, Tabs } from "@/design-system";
import { DepthChart, TradeTape, VizEmpty } from "@/viz";
import { useFunction } from "@/lib/useFunction";

const CODE = "POLYD";
const SOURCE = "Kalshi";
const KALSHI_TICKER_RE = /^[A-Za-z0-9._-]{1,120}$/;
const COMBO_PREFIX = "KXMVE";

const TABS = [
  { id: "book", label: "Order book" },
  { id: "trades", label: "Trades" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/** Kalshi tickers are case-sensitive identifiers. Anything else is never sent. */
export function isKalshiTicker(id: string | null | undefined): boolean {
  return typeof id === "string" && KALSHI_TICKER_RE.test(id);
}

export interface KalshiLevel {
  price: number;
  size: number;
  total?: number;
}

export interface KalshiBook {
  bids: KalshiLevel[];
  asks: KalshiLevel[];
  best_bid: number | null;
  best_ask: number | null;
  mid: number | null;
  spread: number | null;
  tick?: number | null;
  unit?: string;
  source?: string;
}

export interface KalshiTrade {
  time: string | null;
  ticker?: string | null;
  trade_id?: string | null;
  /** YES-side dollar price. */
  price: number | null;
  no_price?: number | null;
  size: number | null;
  /** Side of the taker on the YES contract: "yes" buys YES, "no" sells it. */
  taker_side: "yes" | "no" | null;
  is_block_trade?: boolean;
  source?: string;
}

export interface KalshiDetailPayload {
  status?: string;
  data_mode?: string;
  reason?: string | null;
  as_of?: string;
  source?: string | null;
  section?: string;
  slug?: string | null;
  book?: KalshiBook;
  trades?: KalshiTrade[];
}

type TapeTrade = Parameters<typeof TradeTape>[0]["trades"][number];

/**
 * Kalshi prints in the shape TradeTape expects. A YES-side taker is a buy of the
 * contract, a NO-side taker a sell of it. Rows without a time, price or size are
 * dropped rather than drawn with a guessed value.
 */
export function toKalshiTapeTrades(trades: readonly KalshiTrade[]): TapeTrade[] {
  const out: TapeTrade[] = [];
  for (const t of trades) {
    const at = t.time ? Date.parse(t.time) : Number.NaN;
    if (!Number.isFinite(at) || t.price == null || !Number.isFinite(t.price)) continue;
    if (t.size == null || !Number.isFinite(t.size)) continue;
    const side = t.taker_side === "yes" ? "buy" : t.taker_side === "no" ? "sell" : null;
    out.push({ t: at, price: t.price, size: t.size, side, id: t.trade_id ?? undefined });
  }
  return out;
}

/** Cents with one decimal, e.g. 0.375 -> "37.5¢". Null or non-finite -> "—". */
export function fmtKalshiCents(price: number | null | undefined): string {
  if (price == null || !Number.isFinite(price)) return "—";
  return `${(price * 100).toFixed(1)}¢`;
}

function fmtAsOf(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString();
}

export interface KalshiMarketDetailProps {
  ticker: string;
  question?: string;
  onClose?: () => void;
}

export function KalshiMarketDetail({ ticker, question, onClose }: KalshiMarketDetailProps) {
  const [tab, setTab] = useState<TabId>("book");
  const enabled = isKalshiTicker(ticker);
  const { state, data, error } = useFunction<KalshiDetailPayload>({
    code: CODE,
    params: { exchange: "kalshi", section: tab, slug: ticker },
    enabled,
  });
  const payload = useMemo<KalshiDetailPayload>(
    () =>
      data?.data && typeof data.data === "object" && !Array.isArray(data.data)
        ? (data.data as KalshiDetailPayload)
        : {},
    [data?.data],
  );
  const title = question ?? ticker;
  const asOf = fmtAsOf(payload.as_of);
  const loading = enabled && (state === "idle" || state === "loading");

  return (
    <section
      aria-label={`Market detail: ${title}`}
      style={panelStyle}
      data-testid="kalshi-detail"
    >
      <header style={headerStyle}>
        <div style={{ minWidth: 0 }}>
          <div style={eyebrowStyle}>Market detail · {SOURCE}</div>
          <h3 style={titleStyle}>{title}</h3>
          <div style={metaStyle}>{ticker}</div>
        </div>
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
      </header>

      <Tabs
        variant="segmented"
        ariaLabel="Kalshi market detail sections"
        items={TABS.map((t) => ({ id: t.id, label: t.label }))}
        active={tab}
        onChange={(id) => setTab(id as TabId)}
      />

      <div role="tabpanel" style={{ marginTop: 12 }}>
        {!enabled ? (
          <Empty
            title="No Kalshi ticker"
            body="This row has no valid Kalshi market ticker."
            icon="!"
          />
        ) : loading ? (
          <Skeleton height={240} />
        ) : state === "error" ? (
          <Empty title="Kalshi detail error" body={error?.message ?? "—"} icon="!" />
        ) : payload.status === "provider_unavailable" ? (
          <Empty
            title="Kalshi feed unavailable"
            body={
              payload.reason ?? "The Kalshi trade API did not answer. No quotes are shown."
            }
            icon="◇"
          />
        ) : tab === "book" ? (
          <BookBody payload={payload} ticker={ticker} asOf={asOf} />
        ) : (
          <TradesBody payload={payload} ticker={ticker} asOf={asOf} />
        )}
      </div>
    </section>
  );
}

function emptyHint(
  ticker: string,
  reason: string | null | undefined,
  fallback: string,
): string {
  if (ticker.startsWith(COMBO_PREFIX)) {
    return "Kalshi combo markets (KXMVE) publish no resting order book, so there is no depth to show.";
  }
  return reason ?? fallback;
}

function BookBody({
  payload,
  ticker,
  asOf,
}: {
  payload: KalshiDetailPayload;
  ticker: string;
  asOf: string | null;
}) {
  const book = payload.book;
  const bids = book?.bids ?? [];
  const asks = book?.asks ?? [];
  const hasLevels = bids.length > 0 || asks.length > 0;
  return (
    <div className="u-grid-gap-14">
      <div style={statGrid}>
        <StatCard label="Best bid" value={fmtKalshiCents(book?.best_bid)} tone="positive" />
        <StatCard label="Best ask" value={fmtKalshiCents(book?.best_ask)} tone="negative" />
        <StatCard label="Mid" value={fmtKalshiCents(book?.mid)} tone="neutral" />
        <StatCard
          label="Spread"
          value={fmtKalshiCents(book?.spread)}
          tone="neutral"
          caption="YES side"
        />
      </div>
      {hasLevels ? (
        <DepthChart
          bids={bids.map((l) => [l.price, l.size] as const)}
          asks={asks.map((l) => [l.price, l.size] as const)}
          title="Order book depth (YES)"
          priceDecimals={2}
          source="Kalshi trade API"
          asOf={payload.as_of ?? null}
          exportName={`kalshi-${ticker}-book`}
          emptyText="The order book is empty for this market."
          testId="kalshi-depth"
        />
      ) : (
        <VizEmpty>
          {emptyHint(ticker, payload.reason, "The Kalshi order book is empty right now.")}
        </VizEmpty>
      )}
      <SourceLine
        text={`Source: Kalshi trade API${asOf ? ` · as of ${asOf}` : ""} · ask = 1 − NO bid`}
      />
    </div>
  );
}

function TradesBody({
  payload,
  ticker,
  asOf,
}: {
  payload: KalshiDetailPayload;
  ticker: string;
  asOf: string | null;
}) {
  const trades = payload.trades ?? [];
  return (
    <div className="u-grid-gap-14">
      <TradeTape
        trades={toKalshiTapeTrades(trades)}
        title="Recent prints"
        subtitle={ticker}
        emptyText={emptyHint(
          ticker,
          payload.reason,
          "No recent Kalshi trades were returned for this market.",
        )}
        testId="kalshi-tape"
      />
      <SourceLine
        text={`Source: Kalshi trade API${asOf ? ` · as of ${asOf}` : ""} · prices are the YES side`}
      />
    </div>
  );
}

function SourceLine({ text }: { text: string }) {
  return <p style={sourceStyle}>{text}</p>;
}

// ── styles (theme tokens only) ──────────────────────────────────────────
const panelStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 8,
  background: "var(--surface-1)",
  padding: 14,
  minWidth: 0,
};
const headerStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "space-between",
  gap: 12,
  marginBottom: 10,
};
const eyebrowStyle: CSSProperties = {
  fontSize: 11,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--text-mute)",
};
const titleStyle: CSSProperties = {
  margin: "2px 0 0",
  fontSize: 15,
  fontWeight: 600,
  color: "var(--text-primary)",
  overflowWrap: "anywhere",
};
const metaStyle: CSSProperties = {
  marginTop: 2,
  fontSize: 12,
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-mute)",
};
const closeStyle: CSSProperties = {
  flexShrink: 0,
  padding: "4px 10px",
  borderRadius: 6,
  border: "1px solid var(--border-strong)",
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  cursor: "pointer",
};
const statGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
  gap: 8,
};
const sourceStyle: CSSProperties = {
  margin: 0,
  fontSize: 12,
  color: "var(--text-mute)",
};
