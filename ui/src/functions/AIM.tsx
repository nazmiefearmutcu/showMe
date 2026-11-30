/**
 * AIM — Order Management (cross-broker open + history ledger).
 *
 * Read-only counterpart to EMSX/TSOX. The sidecar handler
 * (`engine/functions/trade/_funcs.py::AIMFunction`) returns a single
 * `orders[]` array (live open orders from every configured broker plus a
 * persisted history tail), a `cards{}` KPI dict, a `data_mode`, the
 * `brokers_checked` / `brokers_online` lists, `warnings`, `next_actions`,
 * `methodology` and (in `metadata`) a `provider_errors` list.
 *
 * Open vs terminal: a row is Open when the backend says `confirmed_open`
 * (a live broker listed it); rows without that flag fall back to `OPEN_STATES`
 * (mirrors the backend status vocabulary). Order history is never Open. With no broker adapters configured the handler
 * returns `orders: []`, `data_mode: "not_configured"` and an actionable
 * `next_actions` — the pane renders an empty-but-honest blotter and never
 * fakes fills.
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
import { useOrderStream, type OrderPush } from "@/lib/order-stream";
import { navigate } from "@/lib/router";
import { useWorkspace } from "@/lib/workspace";
import { formatMissing, formatNumber } from "@/lib/format";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

interface AimOrder {
  created_at?: string | null;
  broker?: string | null;
  order_id?: string | null;
  symbol?: string | null;
  side?: string | null;
  quantity?: number | null;
  price?: number | null;
  type?: string | null;
  tif?: string | null;
  status?: string | null;
  /** true only when a live broker listed the order (sidecar AIM row flag). */
  confirmed_open?: boolean | null;
  filled_qty?: number | null;
  avg_fill_px?: number | null;
  /** True when this row's latest state came from a pushed order event. */
  pushed?: boolean;
}

/** Push states that describe a broker order (the guard's queued / rejected /
 *  failed states have no broker order row and only refresh the pane). */
const BROKER_PUSH_STATES = new Set(["accepted", "partially_filled", "filled", "cancelled", "expired"]);
const PUSH_OPEN_STATES = new Set(["accepted", "partially_filled"]);

/**
 * Folds pushed order events into the polled order list. A push newer than the
 * poll wins over that poll's row for the same order id. A push that is OLDER
 * than the poll (for example a replayed `hello` event, or one whose later update
 * was dropped) is superseded by the poll and is skipped for a row the poll
 * already lists, so a stale "accepted" can never hide a poll-confirmed fill. An
 * order the poll has not listed yet is added at the top, so a fill is shown as
 * soon as it is pushed, not at the next poll. `polledAtMs` is when the poll
 * response arrived; omitted, every push is treated as newer.
 */
export function applyOrderPushes(
  rows: AimOrder[],
  events: OrderPush[],
  polledAtMs?: number,
): AimOrder[] {
  if (events.length === 0) return rows;
  const out: AimOrder[] = rows.map((r) => ({ ...r }));
  const byId = new Map<string, AimOrder>();
  for (const r of out) if (r.order_id) byId.set(String(r.order_id), r);
  for (const ev of events) {
    if (!ev.order_id || !BROKER_PUSH_STATES.has(ev.state)) continue;
    const existing = byId.get(ev.order_id);
    if (existing && polledAtMs !== undefined) {
      const pushedAt = ev.ts ? Date.parse(ev.ts) : NaN;
      if (Number.isFinite(pushedAt) && pushedAt <= polledAtMs) continue;
    }
    const patch: Partial<AimOrder> = {
      status: ev.state,
      confirmed_open: PUSH_OPEN_STATES.has(ev.state),
      filled_qty: ev.filled_quantity ?? existing?.filled_qty ?? null,
      avg_fill_px: ev.avg_fill_price ?? existing?.avg_fill_px ?? null,
      pushed: true,
    };
    if (existing) {
      Object.assign(existing, patch);
    } else {
      const row: AimOrder = {
        order_id: ev.order_id,
        broker: ev.broker ?? null,
        symbol: ev.symbol ?? null,
        side: ev.side ?? null,
        quantity: ev.quantity ?? null,
        price: null,
        type: null,
        tif: null,
        created_at: ev.ts ?? null,
        ...patch,
      };
      out.unshift(row);
      byId.set(ev.order_id, row);
    }
  }
  return out;
}

// Backend returns `cards` as a flat dict keyed by slot name.
interface AimCards {
  open_count?: number;
  filled_today?: number;
  brokers_online?: number;
  total_notional?: number;
  priced_count?: number;
  unpriced_count?: number;
  data_mode?: string;
  as_of?: string;
}

/** One broker adapter's status: a live probe row or a curated catalog row. */
interface AimAdapterState {
  name?: string;
  exchange_id?: string;
  display_name?: string;
  adapter?: string;
  state?: string;
  detail?: string;
}

interface AimPayload {
  status?: string;
  reason?: string;
  orders?: AimOrder[];
  cards?: AimCards;
  brokers_checked?: string[];
  brokers_online?: string[];
  adapter_states?: AimAdapterState[];
  data_mode?: string;
  as_of?: string;
  methodology?: string;
  warnings?: string[];
  next_actions?: string[];
}

// Open is decided by the backend's `confirmed_open` flag (a live broker listed
// the order). This set is only a fallback for rows without that flag; history
// rows always carry `confirmed_open: false` from the sidecar.
const OPEN_STATES = new Set([
  "open",
  "working",
  "partially_filled",
  "pending",
  "pending_new",
  "accepted",
  "new",
  "submitted",
]);

function isOpenOrder(o: AimOrder): boolean {
  if (typeof o.confirmed_open === "boolean") return o.confirmed_open;
  return OPEN_STATES.has((o.status ?? "").toLowerCase());
}

const TABS = ["open", "history"] as const;
type TabId = (typeof TABS)[number];

const REFRESH_MS = 15_000;
const LIVE_MODES = new Set(["live_exchange"]);

export function AIMPane({ code, symbol }: FunctionPaneProps) {
  const [tab, setTab] = usePersistentOption<TabId>(
    "showme.aim-tab",
    TABS,
    "open",
  );
  // DES cross-link (B2): the order's symbol opens its security description.
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  // Bundle D / PERF-04. Visibility-aware poll.
  const tick = useVisibilityTick(REFRESH_MS);

  const { state, data, error, refetch } = useFunction<unknown>({
    code,
    symbol,
    // F9 [M]: `tick` must NOT live in params — a tick inside the params object
    // changes the fetch key every cycle, so useFunction clears `data` and the
    // blotter gets wiped to a skeleton every 15s. The tick only drives
    // `refetch()` below (same pattern as FORM4).
    params: { limit: 200 },
  });

  useEffect(() => {
    if (tick === 0) return; // initial mount is useFunction's own load
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tick is the trigger
  }, [tick]);

  // Order state pushes. Polling stays on as the fallback; the badge says which
  // one is feeding the blotter right now.
  const stream = useOrderStream(true);
  const pushLive = stream.status === "live";
  useEffect(() => {
    // A push can change the KPI cards too (fills today, open count), so the
    // snapshot is re-read shortly after each push. Debounced: a burst of
    // pushes costs one fetch.
    if (stream.events.length === 0) return undefined;
    const t = setTimeout(() => refetch(), 750);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one re-read per push burst
  }, [stream.events.length]);

  const payload = useMemo<AimPayload>(
    () =>
      data?.data && typeof data.data === "object" && !Array.isArray(data.data)
        ? (data.data as AimPayload)
        : {},
    [data?.data],
  );

  // When the current poll answer arrived. A push older than it is superseded.
  const [pollAt, setPollAt] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (data !== undefined) setPollAt(Date.now());
  }, [data]);

  // Handler returns one combined `orders[]`; scope to the focused symbol when
  // the pane has one so a per-symbol blotter is honest.
  const allOrders = useMemo<AimOrder[]>(() => {
    const polled = Array.isArray(payload.orders) ? payload.orders : [];
    const list = applyOrderPushes(polled, stream.events, pollAt);
    if (!symbol) return list;
    const want = symbol.toUpperCase();
    return list.filter((o) => (o.symbol ?? "").toUpperCase() === want);
  }, [payload.orders, stream.events, symbol, pollAt]);

  const openOrders = useMemo(
    () => allOrders.filter(isOpenOrder),
    [allOrders],
  );
  const historyOrders = useMemo(
    () => allOrders.filter((o) => !isOpenOrder(o)),
    [allOrders],
  );
  const activeRows = tab === "open" ? openOrders : historyOrders;

  const dataMode = payload.data_mode ?? payload.cards?.data_mode ?? "not_configured";
  const isLive = LIVE_MODES.has(dataMode);
  const isDegraded = dataMode === "provider_unavailable" || dataMode === "degraded";
  const notConfigured = dataMode === "not_configured";

  const brokersChecked = Array.isArray(payload.brokers_checked)
    ? payload.brokers_checked
    : [];
  // provider_errors lives under metadata (string[]) per the handler.
  const providerErrors = useMemo<string[]>(() => {
    const meta = (data as { metadata?: { provider_errors?: unknown } } | undefined)
      ?.metadata;
    return Array.isArray(meta?.provider_errors)
      ? (meta?.provider_errors as unknown[]).map((e) => String(e))
      : [];
  }, [data]);
  const warningsList = Array.isArray(payload.warnings)
    ? payload.warnings
    : Array.isArray(data?.warnings)
      ? (data?.warnings as string[])
      : [];
  const nextActions = Array.isArray(payload.next_actions)
    ? payload.next_actions
    : [];

  const cards = payload.cards ?? {};
  const openCount = numeric(cards.open_count) ?? openOrders.length;
  // F9 [L]: a missing `cards` must render the "—" sentinel, not a fabricated
  // hard 0 that reads like a real "no fills" count.
  const filledToday = numeric(cards.filled_today);
  const brokersOnline =
    numeric(cards.brokers_online) ??
    (Array.isArray(payload.brokers_online) ? payload.brokers_online.length : 0);
  const totalNotional = numeric(cards.total_notional) ?? 0;
  const unpricedCount = numeric(cards.unpriced_count) ?? 0;
  const rejectedCount = historyOrders.filter(
    (o) => (o.status ?? "").toLowerCase() === "rejected",
  ).length;

  const sources =
    data?.sources?.join(", ") ||
    (brokersChecked.length ? brokersChecked.join(", ") : "no broker adapters");
  // Client wall-clock fallback for "AS OF" captions when the server omits as_of.
  const utcStamp = useUtcStamp(tick);
  // Server data-freshness (payload.as_of) as an HH:MM UTC stamp; falls back to
  // the client clock so the header always shows something honest.
  const asOfStamp = useMemo(() => extractAsOfHHMM(payload.as_of) ?? utcStamp, [
    payload.as_of,
    utcStamp,
  ]);

  const cols = useMemo<DataGridColumn<AimOrder>[]>(
    () => [
      {
        key: "symbol",
        header: "Symbol",
        width: 92,
        render: (r) => {
          const sym = r.symbol ?? "";
          if (!sym) return <span style={symbolCell}>{formatMissing}</span>;
          return (
            <button
              type="button"
              className="u-symbol-link"
              style={symbolLinkStyle}
              aria-label={`Open DES for ${sym}`}
              title="Open DES"
              onClick={() => {
                setFocusedTarget("DES", sym);
                navigate(`/symbol/${sym}/DES`);
              }}
            >
              {sym}
            </button>
          );
        },
      },
      {
        key: "side",
        header: "Side",
        width: 64,
        render: (r) => <SideChip side={r.side} />,
      },
      {
        key: "type",
        header: "Type",
        width: 84,
        render: (r) => (
          <span style={typeCell}>{(r.type || formatMissing).toUpperCase()}</span>
        ),
      },
      {
        key: "quantity",
        header: "Qty",
        numeric: true,
        width: 108,
        render: (r) => {
          const q = numeric(r.quantity);
          const f = numeric(r.filled_qty);
          const partial = f != null && q != null && f > 0 && f < q;
          return (
            <span style={mutedNumStyle}>
              {fmtNum(r.quantity)}
              {partial && (
                <span style={fillTagStyle}>· {fmtNum(r.filled_qty)} fl</span>
              )}
            </span>
          );
        },
      },
      {
        key: "price",
        header: "Price",
        numeric: true,
        width: 100,
        render: (r) =>
          r.price == null ? (
            <span style={marketTagStyle}>MKT</span>
          ) : (
            <span style={primaryNumStyle}>{fmtNum(r.price)}</span>
          ),
      },
      {
        key: "avg_fill_px",
        header: "Avg Fill",
        numeric: true,
        width: 100,
        render: (r) =>
          r.avg_fill_px == null ? (
            <span style={mutedNumStyle}>{formatMissing}</span>
          ) : (
            <span style={primaryNumStyle}>{fmtNum(r.avg_fill_px)}</span>
          ),
      },
      {
        key: "status",
        header: "Status",
        width: 124,
        render: (r) => <StatusPill status={r.status} />,
      },
      {
        key: "tif",
        header: "TIF",
        width: 56,
        render: (r) => (
          <span style={mutedNumStyle}>{(r.tif || "—").toUpperCase()}</span>
        ),
      },
      {
        key: "broker",
        header: "Broker",
        width: 124,
        render: (r) => (
          <Pill tone="muted" variant="soft" withDot={false}>
            {r.broker ?? formatMissing}
          </Pill>
        ),
      },
      {
        key: "created_at",
        header: "Created",
        width: 162,
        render: (r) => <span style={mutedNumStyle}>{fmtTime(r.created_at)}</span>,
      },
    ],
    [setFocusedTarget],
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Order management"
          subtitle={`${symbol ? `${symbol} · ` : ""}${openOrders.length} open · ${historyOrders.length} history · ${brokersOnline} broker${brokersOnline === 1 ? "" : "s"} · ${pushLive ? "live push" : `polled ${REFRESH_MS / 1000}s`}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {openOrders.length} open
              </Pill>
              {/* Which feed is updating the blotter: pushed by the sidecar, or polled. */}
              <Pill
                tone={pushLive ? "positive" : "muted"}
                variant="soft"
                withDot={pushLive}
                aria-label={
                  pushLive
                    ? "Order updates are pushed live from the sidecar"
                    : `Order updates are polled every ${REFRESH_MS / 1000} seconds`
                }
              >
                {pushLive ? "Live · pushed" : `Polled · ${REFRESH_MS / 1000}s`}
              </Pill>
              {/* H3 — freshness derived from server as_of (falls back to client). */}
              <Pill tone="accent" variant="soft" withDot={false}>
                {`Data: ${asOfStamp} UTC`}
              </Pill>
              <Pill
                tone={isLive ? "positive" : isDegraded ? "negative" : "warn"}
                variant="soft"
                aria-label={`Data mode: ${dataModeExplanation(dataMode)}`}
              >
                {dataMode}
              </Pill>
              <LoadStatePill state={state} />

            </FunctionControlGroup>
          }
        />
        <div style={tabBarStyle}>
          <Tabs
            variant="segmented"
            items={[
              { id: "open", label: `Open (${openOrders.length})` },
              { id: "history", label: `History (${historyOrders.length})` },
            ]}
            active={tab}
            onChange={(id) => setTab(id as TabId)}
          />
        </div>
        {pushLive && (stream.alpaca?.state === "not_configured" || stream.binance?.state === "not_configured") && (
          <p
            data-testid="aim-alpaca-note"
            style={{ margin: "0 14px 6px", fontSize: 12, color: "var(--text-mute)" }}
          >
            {stream.alpaca?.state === "not_configured"
              ? "Alpaca trade updates are off: set ALPACA_PAPER_KEY and ALPACA_PAPER_SECRET to receive fills as they happen. "
              : ""}
            {stream.binance?.state === "not_configured"
              ? "Binance user-data updates are off: set BINANCE_API_KEY and BINANCE_API_SECRET to receive fills as they happen. "
              : ""}
            Paper fills and guard decisions already push.
          </p>
        )}
        <PaneBody>
          {/* A1 — async transitions (loading / error) are announced to screen
              readers via a SCOPED polite live region; aria-busy flips while the
              first paint is in flight. The success branch below re-renders on
              every 15s poll, so it is deliberately kept OUTSIDE any live region —
              otherwise the order grid would re-announce itself on each update. */}
          {state === "loading" || state === "idle" ? (
            <div role="status" aria-live="polite" aria-busy>
              <Skeleton height={300} />
            </div>
          ) : state === "error" ? (
            <div role="status" aria-live="polite">
              <Empty
                title="Function error"
                body={error?.message ?? formatMissing}
                icon="!"
              />
            </div>
          ) : (
            <div className="u-grid-gap-14">
              <AdapterStatesPanel
                rows={Array.isArray(payload.adapter_states) ? payload.adapter_states : []}
              />
              {/* H3 — the degraded/cached state EXPLAINS itself rather than just
                  colouring a pill. role=status so the reason reaches SR users. */}
              {!isLive ? (
                <section
                  style={noticeStyle}
                  role="status"
                  aria-live="polite"
                  data-testid="aim-mode-notice"
                >
                  <strong className="u-text-warn">{dataModeTitle(dataMode)}</strong>
                  <span className="u-text-secondary">
                    {dataModeExplanation(dataMode)}
                    {payload.reason ? ` — ${payload.reason}` : ""}
                  </span>
                  {nextActions[0] ? (
                    <span className="u-text-mute">{nextActions[0]}</span>
                  ) : null}
                </section>
              ) : null}
              {providerErrors.length ? (
                <section style={warningBox} role="alert">
                  <strong className="u-text-warn">Broker errors</strong>
                  <ul style={warningList}>
                    {providerErrors.slice(0, 3).map((e, i) => (
                      <li key={i} className="u-text-secondary">
                        {e}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : warningsList.length ? (
                <section style={warningBox} role="status" aria-live="polite">
                  <strong className="u-text-warn">Warnings</strong>
                  <ul style={warningList}>
                    {warningsList.slice(0, 3).map((w, i) => (
                      <li key={i} className="u-text-secondary">
                        {String(w)}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              <section style={kpiGridStyle} aria-label="AIM KPI ribbon">
                <StatCard
                  label="Open"
                  value={String(openCount)}
                  caption={`${historyOrders.length} historical`}
                  tone="neutral"
                />
                {/* H1 — counts ALL filled/partially-filled rows in the history
                    tail, not just today's. Labelled honestly as "Filled". */}
                <StatCard
                  label="Filled"
                  value={filledToday == null ? formatMissing : String(filledToday)}
                  caption={`AS OF ${asOfStamp} UTC`}
                  tone={filledToday != null && filledToday > 0 ? "positive" : "neutral"}
                />
                <StatCard
                  label="Brokers"
                  value={String(brokersOnline)}
                  caption={
                    providerErrors.length
                      ? `${providerErrors.length} erroring`
                      : brokersOnline > 0
                        ? "online"
                        : "none configured"
                  }
                  tone={
                    providerErrors.length
                      ? "negative"
                      : brokersOnline > 0
                        ? "positive"
                        : "neutral"
                  }
                />
                <StatCard
                  label="Notional (indicative)"
                  value={fmtNotional(totalNotional)}
                  caption={
                    rejectedCount > 0
                      ? `${rejectedCount} rejected`
                      : unpricedCount > 0
                        ? `${unpricedCount} unpriced · mixed units`
                        : "mixed units, no FX"
                  }
                  tone={rejectedCount > 0 ? "negative" : "neutral"}
                />
              </section>

              {activeRows.length === 0 ? (
                <Empty
                  title={tab === "open" ? "No open orders" : "No order history"}
                  body={
                    tab === "open"
                      ? notConfigured
                        ? "Configure a broker adapter in Settings to view live orders."
                        : symbol
                          ? `No working orders for ${symbol}.`
                          : "No working orders across configured brokers."
                      : "No filled, cancelled, or rejected orders on record."
                  }
                />
              ) : (
                <DataGrid
                  columns={cols}
                  rows={activeRows}
                  rowKey={(r, i) =>
                    `${r.broker ?? ""}-${r.order_id ?? r.symbol ?? "order"}-${i}`
                  }
                  density="compact"
                  ariaLabel="AIM order blotter"
                  defaultSortKey="created_at"
                  defaultSortDir="descending"
                  keyboardNavigable
                />
              )}
            </div>
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="brokers" value={sources} />
          <StatusDivider />
          <StatusSection
            label="mode"
            value={dataMode}
            tone={isLive ? "positive" : isDegraded ? "negative" : "muted"}
          />
          <StatusDivider />
          <StatusSection label="orders" value={allOrders.length} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection
            label="as of"
            value={payload.as_of ? fmtTime(payload.as_of) : `${utcStamp} UTC`}
            tone="accent"
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

// D1 — design-system Pill (not a hand-rolled span) so side is theme-consistent.
// A3 — accessible name so buy/sell isn't conveyed by colour alone.
/** Labels and tones for an adapter state; an unknown state is shown as is. */
const ADAPTER_STATE: Record<string, { label: string; tone: "positive" | "negative" | "warn" | "muted" | "neutral" }> = {
  connected: { label: "connected", tone: "positive" },
  configured: { label: "configured", tone: "neutral" },
  not_configured: { label: "not configured", tone: "muted" },
  blocked: { label: "blocked", tone: "warn" },
  error: { label: "error", tone: "negative" },
};

/**
 * Native broker adapters and their honest state. "not configured" and "blocked"
 * are shown as states, never as an empty book. Collapsed by default to keep the
 * pane calm; the summary counts the rows.
 */
function AdapterStatesPanel({ rows }: { rows: AimAdapterState[] }) {
  if (rows.length === 0) return null;
  return (
    <details style={adapterPanelStyle} aria-label="Broker adapters">
      <summary style={adapterSummaryStyle}>Broker adapters · {rows.length}</summary>
      <ul style={adapterListStyle}>
        {rows.map((row, i) => {
          const key = row.state ?? "";
          const meta = ADAPTER_STATE[key] ?? { label: key || "unknown", tone: "neutral" as const };
          return (
            <li key={`${row.name ?? row.exchange_id ?? "adapter"}-${i}`} style={adapterRowStyle}>
              <span style={adapterNameStyle}>{row.display_name ?? row.name ?? row.exchange_id ?? "—"}</span>
              <Pill tone={meta.tone} variant="soft" withDot={false}>
                {meta.label}
              </Pill>
              <span className="u-text-mute" style={adapterDetailStyle}>
                {row.detail ?? ""}
              </span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function SideChip({ side }: { side?: string | null }) {
  const s = (side ?? "").toLowerCase();
  if (!s) return <span style={mutedNumStyle}>{formatMissing}</span>;
  const tone: "positive" | "negative" | "accent" =
    s === "buy" ? "positive" : s === "sell" ? "negative" : "accent";
  return (
    <Pill
      tone={tone}
      variant="soft"
      withDot={false}
      aria-label={`direction: ${s === "buy" ? "long" : s === "sell" ? "short" : s}`}
    >
      {s.toUpperCase()}
    </Pill>
  );
}

function StatusPill({ status }: { status?: string | null }) {
  const s = (status ?? "").toLowerCase();
  const tone: "neutral" | "positive" | "negative" | "accent" | "warn" | "muted" =
    s === "filled"
      ? "positive"
      : s === "rejected" || s === "expired"
        ? "negative"
        : s === "partially_filled" || s === "working" || s === "pending"
          ? "warn"
          : s === "cancelled"
            ? "muted"
            : s === "open" || s === "accepted" || s === "new" || s === "submitted"
              ? "accent"
              : "muted";
  const text = s ? s.replace(/_/g, " ").toUpperCase() : formatMissing;
  // A3 — accessible name so status isn't conveyed by colour alone.
  return (
    <Pill
      tone={tone}
      variant="soft"
      withDot={false}
      aria-label={s ? `status: ${s.replace(/_/g, " ")}` : "status: none"}
    >
      {text}
    </Pill>
  );
}

function numeric(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

// D1 — delegate to the shared format.ts (single source of truth). Quantities /
// prices keep up to 6 fractional digits; missing values share the "—" sentinel.
function fmtNum(v: number | null | undefined): string {
  return formatNumber(v, 6);
}

// Notional sums qty x price across symbols and quote currencies with no FX, so
// it carries no currency symbol: a "$" would claim a USD figure it is not.
function fmtNotional(v: number): string {
  if (!Number.isFinite(v) || v === 0) return formatMissing;
  return formatNumber(v, 2);
}

// format.ts has no ISO HH:MM helper, so keep a local UTC time formatter.
function fmtTime(ts: string | null | undefined): string {
  if (!ts) return formatMissing;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toISOString().slice(0, 16).replace("T", " ");
}

/** Server data-freshness (`as_of`) as an HH:MM UTC stamp, if parseable. */
function extractAsOfHHMM(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString().slice(11, 16);
}

// H3 — honest, human-readable data_mode title + reason (no raw token).
function dataModeTitle(mode: string): string {
  switch (mode) {
    case "live_exchange":
      return "Live";
    case "cached_snapshot":
      return "Cached snapshot";
    case "not_configured":
      return "Broker not configured";
    case "provider_unavailable":
    case "degraded":
      return "Brokers unreachable";
    default:
      return "Reference ledger";
  }
}

function dataModeExplanation(mode: string): string {
  switch (mode) {
    case "live_exchange":
      return "Live broker order flow.";
    case "cached_snapshot":
      return "No live broker connection — showing the last snapshot.";
    case "not_configured":
      return "Broker not configured.";
    case "provider_unavailable":
    case "degraded":
      return "Brokers unreachable — showing the recorded order history.";
    default:
      return "No live broker order flow. The book is labeled and no fills are fabricated.";
  }
}

const tabBarStyle: CSSProperties = {
  padding: "8px 14px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
};

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
  gap: 10,
};

const symbolCell: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontWeight: 600,
  letterSpacing: "0.02em",
  color: "var(--text-display)",
};

/**
 * R2 — DES-link variant of {@link symbolCell} with NO inline `color`: the
 * `.u-symbol-link` class owns the accent (+ hover underline) so the cell
 * reads as a link instead of plain text.
 */
const symbolLinkStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontWeight: 600,
  letterSpacing: "0.02em",
};

const typeCell: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-sm)",
  letterSpacing: "0.04em",
  color: "var(--text-secondary)",
};

const primaryNumStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-display)",
};

const mutedNumStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
};

const adapterPanelStyle: CSSProperties = {
  display: "grid",
  gap: 8,
};

const adapterSummaryStyle: CSSProperties = {
  cursor: "pointer",
  color: "var(--text-mute)",
  fontSize: 12,
};

const adapterListStyle: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "grid",
  gap: 6,
};

const adapterRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  flexWrap: "wrap",
};

const adapterNameStyle: CSSProperties = {
  fontWeight: 600,
  minWidth: 180,
};

const adapterDetailStyle: CSSProperties = {
  fontSize: 12,
};

const fillTagStyle: CSSProperties = {
  marginLeft: 4,
  color: "var(--text-mute)",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.02em",
};

const marketTagStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  fontWeight: 600,
  letterSpacing: "0.06em",
  color: "var(--text-mute)",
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
