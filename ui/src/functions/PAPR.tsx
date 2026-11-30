/**
 * PAPR — Paper Trading. Named PAPER portfolios with live marks.
 *
 * Everything on this pane is simulated. The header, every stat and every
 * table say PAPER. Marks come from the live quote provider; a symbol with no
 * live quote is listed as unpriced and is never valued at zero or at cost.
 *
 * Tabs: Positions, Orders, Fills, Trade, Multi-leg (basket + broadcast),
 * Target (target-position order) and Portfolio (create, replicate, top-up,
 * reset, delete). Live accounts are reached only through the backend's
 * broker adapters, and every live leg needs its typed account label.
 *
 * The pane refreshes itself on the live cadence. There is no manual
 * Refresh control.
 */
import { useState, type CSSProperties, type ReactNode } from "react";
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
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { runFunction } from "@/lib/functions";
import { formatMissing, formatNumber } from "@/lib/format";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { LoadState } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

/* ── Types (mirror the PAPR handler payloads) ──────────────────────── */

export interface PaperAccount {
  name: string;
  label: string;
  portfolio_id: string;
  cash: number;
  equity: number;
  buying_power: number;
  margin_used: number;
  unrealized_pnl: number;
  realized_pnl: number;
  starting_cash: number;
  total_pnl: number;
  slippage_bps: number;
  fee_bps: number;
  n_positions: number;
  n_orders: number;
  n_open_orders: number;
  last_mark_ts: string | null;
  as_of: string;
  created_at: string;
}

export interface PaperPosition {
  symbol: string;
  side: string;
  quantity: number;
  entry_price: number;
  mark_price: number;
  mark_ts: string | null;
  /** "model" when the mark is the OSA model price (option legs), "live" for a quote. */
  mark_source?: string | null;
  notional: number;
  margin: number;
  leverage: number;
  margin_mode: string;
  liquidation_price: number | null;
  unrealized_pnl: number;
  unrealized_pct: number | null;
  realized_pnl: number;
  opened_at: string | null;
}

export interface PaperOrder {
  id: string;
  symbol: string;
  side: string;
  quantity: number;
  order_type: string;
  time_in_force: string;
  limit_price: number | null;
  stop_price: number | null;
  status: string;
  leverage: number;
  margin_mode: string;
  reduce_only: boolean;
  filled_quantity: number;
  avg_fill_price: number | null;
  fee_paid: number;
  submitted_at: string | null;
  reject_reason: string | null;
}

export interface PaperFill {
  id: string;
  symbol: string;
  side: string;
  quantity: number;
  price: number;
  fee: number;
  realized_pnl: number;
  ref_price?: number | null;
  slippage_bps?: number | null;
  quote_ts?: string | null;
  ts: string;
}

export interface PaperOverview {
  status?: string;
  action?: string;
  reason?: string;
  portfolios?: PaperAccount[];
  portfolio_id?: string;
  account?: PaperAccount;
  positions?: PaperPosition[];
  orders?: PaperOrder[];
  fills?: PaperFill[];
  marks?: Record<string, { price: number; ts: string }> | unknown;
  /** Backend sends symbol -> reason; a plain list is accepted too. */
  unpriced?: Record<string, string> | string[];
  model_marked?: string[];
  next_actions?: string[];
}

export interface PaperLegRow {
  index?: number;
  broker?: string;
  symbol?: string;
  side?: string;
  quantity?: number;
  order_type?: string;
  reference_price?: number | null;
  notional?: number | null;
  status?: string;
  reason?: string | null;
  order_id?: string | null;
  label?: string;
}

export interface PaperActionResult {
  status?: string;
  action?: string;
  reason?: string;
  portfolio_id?: string;
  label?: string;
  legs?: PaperLegRow[];
  errors?: { index?: number; status?: string; reason?: string }[];
  placed?: number;
  failed?: number;
  total_notional?: number;
  unpriced_symbols?: string[];
  rows?: { symbol?: string | null; status?: string; reason?: string }[];
  skipped?: { symbol?: string | null; status?: string; reason?: string }[];
  added?: number;
  current_qty?: number;
  delta_qty?: number;
  target_qty?: number;
  side?: string;
  quantity?: number;
  broker?: string;
  symbol?: string;
  order?: { id?: string; status?: string } | null;
  as_of?: string;
  basket_id?: string;
}

/* ── Pure helpers (exported for tests) ────────────────────────────── */

export const PAPER_LABEL = "PAPER";

/** True when the account name points at a live broker adapter, not a PAPER book. */
export function isLiveAccount(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n.length > 0 && n !== "paper" && !n.startsWith("paper:");
}

export function parseAccounts(text: string): string[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter((s, i, arr) => s.length > 0 && arr.indexOf(s) === i);
}

/** Money with two decimals; null and non-finite values are the missing glyph. */
export function fmtMoney(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return formatMissing;
  return formatNumber(v, 2, { minimumFractionDigits: 2 });
}

export function fmtSigned(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return formatMissing;
  // Sign follows the shown (rounded) value, so float noise never prints "-0.00".
  const shown = Math.round(v * 100) / 100;
  const body = formatNumber(Math.abs(shown), 2, { minimumFractionDigits: 2 });
  if (shown > 0) return `+${body}`;
  if (shown < 0) return `-${body}`;
  return body;
}

export function fmtQty(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return formatMissing;
  return formatNumber(v, 8);
}

export function fmtPriceCell(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return formatMissing;
  return formatNumber(v, v >= 1 ? 2 : 6, { minimumFractionDigits: v >= 1 ? 2 : 0 });
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return formatMissing;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatMissing;
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

export function fmtBps(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return formatMissing;
  return `${formatNumber(v, 1)} bps`;
}

export interface LegDraft {
  broker: string;
  symbol: string;
  side: "buy" | "sell";
  quantity: string;
  order_type: "market" | "limit";
  limit_price: string;
}

export function blankLeg(): LegDraft {
  return {
    broker: "",
    symbol: "",
    side: "buy",
    quantity: "",
    order_type: "market",
    limit_price: "",
  };
}

/** Turns drafts into the JSON the handler expects. Returns the first problem, if any. */
export function draftToLegs(drafts: LegDraft[]): {
  legs: Record<string, unknown>[];
  error: string | null;
} {
  const legs: Record<string, unknown>[] = [];
  for (let i = 0; i < drafts.length; i += 1) {
    const d = drafts[i]!;
    const qty = Number(d.quantity);
    if (!d.broker.trim()) return { legs: [], error: `Leg ${i + 1}: account is required.` };
    if (!d.symbol.trim()) return { legs: [], error: `Leg ${i + 1}: symbol is required.` };
    if (!Number.isFinite(qty) || qty <= 0)
      return { legs: [], error: `Leg ${i + 1}: quantity must be positive.` };
    const limit = d.order_type === "limit" ? Number(d.limit_price) : null;
    if (
      d.order_type === "limit" &&
      (limit == null || !Number.isFinite(limit) || limit <= 0)
    ) {
      return { legs: [], error: `Leg ${i + 1}: limit price must be positive.` };
    }
    legs.push({
      broker: d.broker.trim(),
      symbol: d.symbol.trim().toUpperCase(),
      side: d.side,
      quantity: qty,
      order_type: d.order_type,
      limit_price: limit,
    });
  }
  if (legs.length === 0) return { legs, error: "Add at least one leg." };
  return { legs, error: null };
}

/** Live accounts that need a typed label before a submit can go out. */
export function liveAccountsIn(names: string[]): string[] {
  return Array.from(new Set(names.filter((n) => isLiveAccount(n))));
}

export function describeResult(r: PaperActionResult | null | undefined): string {
  if (!r) return "No response.";
  const head = r.status ?? "ok";
  if (r.reason) return `${head}: ${r.reason}`;
  if (r.action) return `${head} (${r.action.replace(/_/g, " ")})`;
  return head;
}

/** Tone for a status word. Only explicit success is positive. */
export function statusTone(
  status: string | undefined,
): "positive" | "warn" | "negative" | "muted" {
  if (!status) return "muted";
  if (
    [
      "ok",
      "created",
      "deleted",
      "placed",
      "submitted",
      "filled",
      "replicated",
      "preview",
      "at_target",
    ].includes(status)
  ) {
    return status === "preview" ? "muted" : "positive";
  }
  if (
    [
      "failed",
      "rejected",
      "position_unavailable",
      "source_unavailable",
      "invalid_request",
      "not_found",
    ].includes(status)
  ) {
    return "negative";
  }
  return "warn";
}

/** Uniform IDs for client-side idempotency keys. */
export function newClientId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `papr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ── Styles (theme tokens only) ───────────────────────────────────── */

const gridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))",
  gap: 10,
  alignItems: "end",
};
const sectionStyle: CSSProperties = { display: "grid", gap: 12 };
const noteStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontSize: 12,
  lineHeight: 1.5,
};
const labelStyle: CSSProperties = {
  display: "grid",
  gap: 4,
  fontSize: 12,
  color: "var(--text-mute)",
};
const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
  gap: 10,
};
const rowActionsStyle: CSSProperties = {
  display: "flex",
  gap: 8,
  flexWrap: "wrap",
  alignItems: "center",
};
const messageStyle = (tone: "ok" | "warn" | "err"): CSSProperties => ({
  padding: "8px 10px",
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  fontSize: 13,
  color:
    tone === "err"
      ? "var(--negative)"
      : tone === "warn"
        ? "var(--warn)"
        : "var(--text-primary)",
});
const pnlColor = (v: number | null | undefined): string | undefined =>
  v == null || !Number.isFinite(v) || v === 0
    ? undefined
    : v > 0
      ? "var(--positive)"
      : "var(--negative)";
const numericCell: CSSProperties = {
  textAlign: "right",
  fontVariantNumeric: "tabular-nums",
};

/* ── Shared form bits ─────────────────────────────────────────────── */

function Field({
  label,
  children,
  testId,
}: {
  label: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <label style={labelStyle} data-testid={testId}>
      <span>{label}</span>
      {children}
    </label>
  );
}

const SIDE_OPTIONS = ["buy", "sell"] as const;
const ORDER_TYPES = ["market", "limit", "stop", "stop_limit"] as const;
const TIFS = ["day", "gtc", "ioc", "fok"] as const;
const LEVERAGE_STEPS = [1, 2, 3, 5, 10, 20, 50, 100, 125];

interface Message {
  tone: "ok" | "warn" | "err";
  text: string;
}

type TabId =
  "positions" | "orders" | "fills" | "trade" | "multileg" | "target" | "portfolio";

const TABS: { id: TabId; label: string }[] = [
  { id: "positions", label: "Positions" },
  { id: "orders", label: "Orders" },
  { id: "fills", label: "Fills" },
  { id: "trade", label: "Trade" },
  { id: "multileg", label: "Multi-leg" },
  { id: "target", label: "Target" },
  { id: "portfolio", label: "Portfolio" },
];

/* ── Pane ─────────────────────────────────────────────────────────── */

export function PAPRPane({ code }: FunctionPaneProps) {
  const [picked, setPicked] = useState("");
  const [tab, setTab] = useState<TabId>("positions");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [lastBasket, setLastBasket] = useState<PaperActionResult | null>(null);

  // First call has no portfolio; it returns the list. Later calls target the
  // picked (or first) portfolio id.
  const probe = useFunction<PaperOverview>({
    code,
    params: { action: "overview" },
    enabled: picked === "",
  });
  const probeRows = probe.data?.data?.portfolios ?? [];
  const activeId = picked || probeRows[0]?.portfolio_id || "";

  const overviewFn = useFunction<PaperOverview>({
    code,
    params: { action: "overview", portfolio: activeId, order_status: "all" },
    enabled: activeId !== "",
  });
  const overview = activeId ? overviewFn.data?.data : probe.data?.data;
  const portfolios = overview?.portfolios ?? probeRows;
  const account = overview?.account ?? null;
  const positions = overview?.positions ?? [];
  const orders = overview?.orders ?? [];
  const fills = overview?.fills ?? [];
  const unpricedRaw = overview?.unpriced;
  const unpriced: string[] = Array.isArray(unpricedRaw)
    ? unpricedRaw
    : Object.keys(unpricedRaw ?? {});
  const modelMarked = overview?.model_marked ?? [];
  const loadingFirst = (probe.state === "loading" || probe.state === "idle") && !probe.data;
  const refetchAll = () => {
    probe.refetch();
    overviewFn.refetch();
  };
  const loadState = activeId ? overviewFn.state : probe.state;

  async function act(
    action: string,
    extra: Record<string, unknown> = {},
  ): Promise<PaperActionResult | null> {
    setBusy(action);
    setMessage(null);
    try {
      const res = await runFunction<PaperActionResult>(code, {
        params: { action, portfolio: activeId, ...extra },
      });
      const r = res.data ?? null;
      setMessage({
        tone:
          statusTone(r?.status) === "negative"
            ? "err"
            : statusTone(r?.status) === "warn"
              ? "warn"
              : "ok",
        text: `${PAPER_LABEL}: ${describeResult(r)}`,
      });
      refetchAll();
      return r;
    } catch (err) {
      setMessage({
        tone: "err",
        text: `${PAPER_LABEL}: ${err instanceof Error ? err.message : String(err)}`,
      });
      return null;
    } finally {
      setBusy(null);
    }
  }

  const hasPortfolio = portfolios.length > 0 && activeId !== "";
  const visibleTab: TabId = hasPortfolio ? tab : "portfolio";

  const positionCols: DataGridColumn<PaperPosition>[] = [
    { key: "symbol", header: "Symbol", render: (r) => r.symbol },
    { key: "side", header: "Side", render: (r) => r.side.toUpperCase() },
    {
      key: "quantity",
      header: "Qty",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtQty(r.quantity)}</span>,
    },
    {
      key: "entry",
      header: "Entry",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtPriceCell(r.entry_price)}</span>,
    },
    {
      key: "mark",
      header: "Mark",
      align: "right",
      numeric: true,
      render: (r) => (
        <span style={numericCell}>
          {fmtPriceCell(r.mark_price)}
          {r.mark_source === "model" ? " (model)" : ""}
        </span>
      ),
    },
    {
      key: "notional",
      header: "Notional",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtMoney(r.notional)}</span>,
    },
    { key: "lev", header: "Lev / mode", render: (r) => `${r.leverage}x ${r.margin_mode}` },
    {
      key: "liq",
      header: "Liq. est.",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtPriceCell(r.liquidation_price)}</span>,
    },
    {
      key: "upnl",
      header: "Unrealized P&L",
      align: "right",
      numeric: true,
      render: (r) => (
        <span style={{ ...numericCell, color: pnlColor(r.unrealized_pnl) }}>
          {fmtSigned(r.unrealized_pnl)}
        </span>
      ),
    },
  ];

  const orderCols: DataGridColumn<PaperOrder>[] = [
    { key: "submitted", header: "Submitted", render: (r) => fmtTime(r.submitted_at) },
    { key: "symbol", header: "Symbol", render: (r) => r.symbol },
    { key: "side", header: "Side", render: (r) => r.side.toUpperCase() },
    { key: "type", header: "Type", render: (r) => r.order_type },
    {
      key: "quantity",
      header: "Qty",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtQty(r.quantity)}</span>,
    },
    {
      key: "price",
      header: "Limit / stop",
      align: "right",
      numeric: true,
      render: (r) => (
        <span style={numericCell}>{fmtPriceCell(r.limit_price ?? r.stop_price)}</span>
      ),
    },
    { key: "status", header: "Status", render: (r) => r.status },
    {
      key: "actions",
      header: "",
      render: (r) =>
        ["new", "accepted", "partially_filled"].includes(r.status) ? (
          <button
            type="button"
            className="btn btn--ghost"
            disabled={busy !== null}
            onClick={() => void act("cancel", { order_id: r.id })}
          >
            Cancel
          </button>
        ) : null,
    },
  ];

  const fillCols: DataGridColumn<PaperFill>[] = [
    { key: "ts", header: "Time", render: (r) => fmtTime(r.ts) },
    { key: "symbol", header: "Symbol", render: (r) => r.symbol },
    { key: "side", header: "Side", render: (r) => r.side.toUpperCase() },
    {
      key: "quantity",
      header: "Qty",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtQty(r.quantity)}</span>,
    },
    {
      key: "price",
      header: "Fill price",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtPriceCell(r.price)}</span>,
    },
    {
      key: "ref",
      header: "Ref price",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtPriceCell(r.ref_price)}</span>,
    },
    {
      key: "slip",
      header: "Slippage",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtBps(r.slippage_bps)}</span>,
    },
    {
      key: "fee",
      header: "Fee",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtMoney(r.fee)}</span>,
    },
    {
      key: "rpnl",
      header: "Realized P&L",
      align: "right",
      numeric: true,
      render: (r) => (
        <span style={{ ...numericCell, color: pnlColor(r.realized_pnl) }}>
          {fmtSigned(r.realized_pnl)}
        </span>
      ),
    },
  ];

  const asOf = account?.as_of ?? null;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Paper Trading"
          subtitle={
            account
              ? `${account.name} · PAPER book · simulated fills, live marks`
              : "PAPER portfolios · simulated fills, live marks"
          }
          trailing={
            <FunctionControlGroup>
              <Pill tone="warn" variant="soft" withDot={false}>
                PAPER
              </Pill>
              {account && (
                <Pill tone="muted" variant="soft" withDot={false}>
                  slippage {fmtBps(account.slippage_bps)} · fee {fmtBps(account.fee_bps)}
                </Pill>
              )}
              <LoadStatePill state={(loadState ?? "idle") as LoadState} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div style={sectionStyle}>
            {portfolios.length > 0 && (
              <div style={rowActionsStyle} role="group" aria-label="PAPER portfolio">
                <Field label="Portfolio">
                  <select
                    value={activeId}
                    onChange={(e) => setPicked(e.target.value)}
                    data-testid="papr-portfolio-select"
                  >
                    {portfolios.map((p) => (
                      <option key={p.portfolio_id} value={p.portfolio_id}>
                        {p.name} (PAPER)
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            )}

            {modelMarked.length > 0 && (
              <div role="note" style={messageStyle("ok")} data-testid="papr-model-marked">
                Model-marked, not quoted: {modelMarked.join(", ")}. Option legs are valued at the
                OSA Black-Scholes price from the underlying's live quote, not a live option quote.
              </div>
            )}

            {unpriced.length > 0 && (
              <div role="note" style={messageStyle("warn")} data-testid="papr-unpriced">
                Unpriced, so not valued: {unpriced.join(", ")}. No live quote is available
                for these symbols.
              </div>
            )}

            {message && (
              <div
                role="status"
                style={messageStyle(message.tone)}
                data-testid="papr-message"
              >
                {message.text}
              </div>
            )}

            {loadingFirst && <Skeleton height={64} />}

            {!loadingFirst && probe.state === "error" && portfolios.length === 0 && (
              <Empty
                title="PAPER trading unavailable"
                body={probe.error?.message ?? "The PAPER engine did not answer."}
                icon="!"
                action={
                  <button type="button" className="btn" onClick={refetchAll}>
                    Retry
                  </button>
                }
              />
            )}

            {!loadingFirst && !(probe.state === "error" && portfolios.length === 0) && (
              <>
                {account && (
                  <section style={kpiGridStyle} aria-label="PAPER account">
                    <StatCard
                      label="Equity"
                      value={fmtMoney(account.equity)}
                      caption="PAPER"
                      tone="neutral"
                    />
                    <StatCard
                      label="Cash"
                      value={fmtMoney(account.cash)}
                      caption="PAPER"
                      tone="neutral"
                    />
                    <StatCard
                      label="Unrealized P&L"
                      value={fmtSigned(account.unrealized_pnl)}
                      caption="MARK-TO-MARKET"
                      tone={
                        account.unrealized_pnl < 0
                          ? "negative"
                          : account.unrealized_pnl > 0
                            ? "positive"
                            : "neutral"
                      }
                    />
                    <StatCard
                      label="Realized P&L"
                      value={fmtSigned(account.realized_pnl)}
                      caption="CLOSED FILLS"
                      tone={
                        account.realized_pnl < 0
                          ? "negative"
                          : account.realized_pnl > 0
                            ? "positive"
                            : "neutral"
                      }
                    />
                    <StatCard
                      label="Margin used"
                      value={fmtMoney(account.margin_used)}
                      caption={`${account.n_open_orders} OPEN ORDERS`}
                      tone="neutral"
                    />
                  </section>
                )}

                {hasPortfolio && (
                  <Tabs
                    items={TABS.map((t) => ({ id: t.id, label: t.label }))}
                    active={visibleTab}
                    onChange={(id) => setTab(id as TabId)}
                    ariaLabel="PAPER trading sections"
                  />
                )}

                {visibleTab === "positions" &&
                  (positions.length === 0 ? (
                    <Empty
                      title="No PAPER positions"
                      body="Place a PAPER order on the Trade tab to open a position."
                      icon="∅"
                    />
                  ) : (
                    <DataGrid
                      columns={positionCols}
                      rows={positions}
                      rowKey={(r) => `${r.symbol}-${r.side}`}
                      density="compact"
                      ariaLabel="PAPER positions"
                    />
                  ))}

                {visibleTab === "orders" &&
                  (orders.length === 0 ? (
                    <Empty
                      title="No PAPER orders"
                      body="Orders you place, including resting limit and stop orders, appear here."
                      icon="∅"
                    />
                  ) : (
                    <DataGrid
                      columns={orderCols}
                      rows={orders}
                      rowKey={(r) => r.id}
                      density="compact"
                      ariaLabel="PAPER orders"
                    />
                  ))}

                {visibleTab === "fills" &&
                  (fills.length === 0 ? (
                    <Empty
                      title="No PAPER fills"
                      body="Fills show the fill price, the reference price and slippage."
                      icon="∅"
                    />
                  ) : (
                    <DataGrid
                      columns={fillCols}
                      rows={fills}
                      rowKey={(r) => r.id}
                      density="compact"
                      ariaLabel="PAPER fills"
                    />
                  ))}

                {visibleTab === "trade" && hasPortfolio && (
                  <TradeForm
                    disabled={busy !== null}
                    busy={busy}
                    onSubmit={(p) => act("order", p)}
                  />
                )}

                {visibleTab === "multileg" && hasPortfolio && (
                  <MultiLeg
                    busy={busy}
                    previous={lastBasket}
                    onBasket={(action, legs, confirmations, previous) =>
                      act(action, {
                        legs: JSON.stringify(legs),
                        confirmations: JSON.stringify(confirmations),
                        ...(previous?.legs
                          ? { previous: JSON.stringify(previous.legs) }
                          : {}),
                      }).then((r) => {
                        if (action === "basket_submit") setLastBasket(r);
                        return r;
                      })
                    }
                    onBroadcast={(action, body, confirmations) =>
                      act(action, { ...body, confirmations: JSON.stringify(confirmations) })
                    }
                  />
                )}

                {visibleTab === "target" && hasPortfolio && (
                  <TargetForm busy={busy} onAct={(action, body) => act(action, body)} />
                )}

                {visibleTab === "portfolio" && (
                  <PortfolioAdmin
                    busy={busy}
                    account={account}
                    hasPortfolio={hasPortfolio}
                    onAct={(action, body) => act(action, body)}
                  />
                )}
              </>
            )}
          </div>
        </PaneBody>
        <PaneFooter>
          <span style={noteStyle}>
            Source: PAPER book stored on this machine. Marks and fills use the live quote
            provider. {asOf ? `As of ${fmtTime(asOf)}.` : "No portfolio read yet."} Every
            figure here is PAPER, not a live account.
          </span>
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── Trade ────────────────────────────────────────────────────────── */

function TradeForm({
  disabled,
  busy,
  onSubmit,
}: {
  disabled: boolean;
  busy: string | null;
  onSubmit: (params: Record<string, unknown>) => Promise<PaperActionResult | null>;
}) {
  const [symbol, setSymbol] = useState("");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [quantity, setQuantity] = useState("");
  const [orderType, setOrderType] = useState<(typeof ORDER_TYPES)[number]>("market");
  const [limitPrice, setLimitPrice] = useState("");
  const [stopPrice, setStopPrice] = useState("");
  const [leverage, setLeverage] = useState(1);
  const [marginMode, setMarginMode] = useState<"cross" | "isolated">("cross");
  const [reduceOnly, setReduceOnly] = useState(false);
  const [tif, setTif] = useState<(typeof TIFS)[number]>("gtc");
  const [error, setError] = useState<string | null>(null);

  const crypto = /\//.test(symbol) || /-PERP$/i.test(symbol) || /:/.test(symbol);
  const needsLimit = orderType === "limit" || orderType === "stop_limit";
  const needsStop = orderType === "stop" || orderType === "stop_limit";

  async function submit() {
    const qty = Number(quantity);
    if (!symbol.trim()) return setError("Symbol is required.");
    if (!Number.isFinite(qty) || qty <= 0) return setError("Quantity must be positive.");
    if (needsLimit && !(Number(limitPrice) > 0))
      return setError("Limit price must be positive.");
    if (needsStop && !(Number(stopPrice) > 0))
      return setError("Stop price must be positive.");
    setError(null);
    await onSubmit({
      symbol: symbol.trim().toUpperCase(),
      side,
      quantity: qty,
      order_type: orderType,
      limit_price: needsLimit ? Number(limitPrice) : null,
      stop_price: needsStop ? Number(stopPrice) : null,
      time_in_force: tif,
      leverage: crypto ? leverage : 1,
      margin_mode: crypto ? marginMode : "cross",
      reduce_only: crypto ? reduceOnly : false,
      client_id: newClientId(),
    });
  }

  return (
    <form
      style={sectionStyle}
      aria-label="PAPER order ticket"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div style={gridStyle}>
        <Field label="Symbol">
          <input
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
            placeholder="BTC/USDT or AAPL"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Field label="Side">
          <select value={side} onChange={(e) => setSide(e.target.value as "buy" | "sell")}>
            {SIDE_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Quantity">
          <input
            type="number"
            inputMode="decimal"
            step="any"
            min="0"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
          />
        </Field>
        <Field label="Type">
          <select
            value={orderType}
            onChange={(e) => setOrderType(e.target.value as (typeof ORDER_TYPES)[number])}
          >
            {ORDER_TYPES.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </Field>
        {needsLimit && (
          <Field label="Limit price">
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              value={limitPrice}
              onChange={(e) => setLimitPrice(e.target.value)}
            />
          </Field>
        )}
        {needsStop && (
          <Field label="Stop price">
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              value={stopPrice}
              onChange={(e) => setStopPrice(e.target.value)}
            />
          </Field>
        )}
        <Field label="Time in force">
          <select
            value={tif}
            onChange={(e) => setTif(e.target.value as (typeof TIFS)[number])}
          >
            {TIFS.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </Field>
        {crypto && (
          <>
            <Field label="Leverage" testId="papr-leverage">
              <select
                value={leverage}
                onChange={(e) => setLeverage(Number(e.target.value))}
              >
                {LEVERAGE_STEPS.map((x) => (
                  <option key={x} value={x}>
                    {x}x
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Margin mode">
              <select
                value={marginMode}
                onChange={(e) => setMarginMode(e.target.value as "cross" | "isolated")}
              >
                <option value="cross">cross</option>
                <option value="isolated">isolated</option>
              </select>
            </Field>
            <label style={labelStyle}>
              <span>Reduce only</span>
              <input
                type="checkbox"
                checked={reduceOnly}
                onChange={(e) => setReduceOnly(e.target.checked)}
              />
            </label>
          </>
        )}
      </div>
      {error && (
        <div role="alert" style={messageStyle("err")}>
          {error}
        </div>
      )}
      <div style={rowActionsStyle}>
        <button type="submit" className="btn btn--accent" disabled={disabled}>
          {busy === "order" ? "Placing PAPER order…" : "Place PAPER order"}
        </button>
        <span style={noteStyle}>
          Fills use the live price plus the portfolio slippage and fee. Leverage and margin
          apply to crypto symbols only.
        </span>
      </div>
    </form>
  );
}

/* ── Multi-leg: basket + broadcast ────────────────────────────────── */

function LiveConfirmFields({
  accounts,
  typed,
  onChange,
}: {
  accounts: string[];
  typed: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
}) {
  if (accounts.length === 0) return null;
  return (
    <div style={sectionStyle} data-testid="papr-live-confirm">
      <div style={messageStyle("warn")}>
        Live accounts are on the list. Each one places a real order. Type its account label
        to confirm.
      </div>
      {accounts.map((a) => (
        <Field key={a} label={`Account label for ${a}`}>
          <input
            value={typed[a] ?? ""}
            onChange={(e) => onChange({ ...typed, [a]: e.target.value })}
            autoComplete="off"
            spellCheck={false}
            aria-label={`Account label for ${a}`}
          />
        </Field>
      ))}
    </div>
  );
}

function LegRows({ result }: { result: PaperActionResult | null }) {
  const legs = result?.legs ?? [];
  if (!result || legs.length === 0) return null;
  const cols: DataGridColumn<PaperLegRow>[] = [
    {
      key: "index",
      header: "#",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{(r.index ?? 0) + 1}</span>,
    },
    { key: "broker", header: "Account", render: (r) => r.broker ?? formatMissing },
    { key: "label", header: "Label", render: (r) => r.label ?? formatMissing },
    { key: "symbol", header: "Symbol", render: (r) => r.symbol ?? formatMissing },
    { key: "side", header: "Side", render: (r) => (r.side ?? "").toUpperCase() },
    {
      key: "quantity",
      header: "Qty",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtQty(r.quantity)}</span>,
    },
    {
      key: "ref",
      header: "Ref price",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtPriceCell(r.reference_price)}</span>,
    },
    {
      key: "notional",
      header: "Notional",
      align: "right",
      numeric: true,
      render: (r) => <span style={numericCell}>{fmtMoney(r.notional)}</span>,
    },
    { key: "status", header: "Status", render: (r) => r.status ?? formatMissing },
    { key: "reason", header: "Reason", render: (r) => r.reason ?? "" },
  ];
  return (
    <div style={sectionStyle}>
      <div style={noteStyle}>
        {result.status ?? "ok"} · placed {result.placed ?? 0} · failed {result.failed ?? 0}{" "}
        · notional {fmtMoney(result.total_notional)}
        {result.unpriced_symbols && result.unpriced_symbols.length > 0
          ? ` · unpriced ${result.unpriced_symbols.join(", ")}`
          : ""}
      </div>
      <DataGrid
        columns={cols}
        rows={legs}
        rowKey={(r, i) => `${r.index ?? i}-${r.broker ?? ""}`}
        density="compact"
        ariaLabel="Basket legs"
      />
    </div>
  );
}

function MultiLeg({
  busy,
  previous,
  onBasket,
  onBroadcast,
}: {
  busy: string | null;
  previous: PaperActionResult | null;
  onBasket: (
    action: "basket_preview" | "basket_submit",
    legs: Record<string, unknown>[],
    confirmations: Record<string, string>,
    previous: PaperActionResult | null,
  ) => Promise<PaperActionResult | null>;
  onBroadcast: (
    action: "broadcast_preview" | "broadcast_submit",
    body: Record<string, unknown>,
    confirmations: Record<string, string>,
  ) => Promise<PaperActionResult | null>;
}) {
  const [legs, setLegs] = useState<LegDraft[]>([blankLeg()]);
  const [basketResult, setBasketResult] = useState<PaperActionResult | null>(null);
  const [basketTyped, setBasketTyped] = useState<Record<string, string>>({});
  const [basketError, setBasketError] = useState<string | null>(null);

  const [accounts, setAccounts] = useState("");
  const [bSymbol, setBSymbol] = useState("");
  const [bSide, setBSide] = useState<"buy" | "sell">("buy");
  const [bQty, setBQty] = useState("");
  const [bType, setBType] = useState<"market" | "limit">("market");
  const [bLimit, setBLimit] = useState("");
  const [bcResult, setBcResult] = useState<PaperActionResult | null>(null);
  const [bcTyped, setBcTyped] = useState<Record<string, string>>({});
  const [bcError, setBcError] = useState<string | null>(null);

  const basketAccounts = liveAccountsIn(legs.map((l) => l.broker.trim()));
  const bcAccounts = liveAccountsIn(parseAccounts(accounts));
  const basketConfirmed = basketAccounts.every(
    (a) => (basketTyped[a] ?? "").trim().length > 0,
  );
  const bcConfirmed = bcAccounts.every((a) => (bcTyped[a] ?? "").trim().length > 0);

  function updateLeg(i: number, patch: Partial<LegDraft>) {
    setLegs((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }

  async function runBasket(action: "basket_preview" | "basket_submit") {
    const { legs: payload, error } = draftToLegs(legs);
    if (error) return setBasketError(error);
    if (action === "basket_submit" && !basketConfirmed)
      return setBasketError("Type the account label for every live account.");
    setBasketError(null);
    const confirmations = action === "basket_submit" ? basketTyped : {};
    const r = await onBasket(
      action,
      payload,
      confirmations,
      action === "basket_submit" ? previous : null,
    );
    setBasketResult(r);
  }

  async function runBroadcast(action: "broadcast_preview" | "broadcast_submit") {
    const list = parseAccounts(accounts);
    const qty = Number(bQty);
    if (list.length === 0) return setBcError("Add at least one account.");
    if (!bSymbol.trim()) return setBcError("Symbol is required.");
    if (!Number.isFinite(qty) || qty <= 0) return setBcError("Quantity must be positive.");
    if (bType === "limit" && !(Number(bLimit) > 0))
      return setBcError("Limit price must be positive.");
    if (action === "broadcast_submit" && !bcConfirmed)
      return setBcError("Type the account label for every live account.");
    setBcError(null);
    const body = {
      accounts: JSON.stringify(list),
      symbol: bSymbol.trim().toUpperCase(),
      side: bSide,
      quantity: qty,
      order_type: bType,
      limit_price: bType === "limit" ? Number(bLimit) : null,
      client_id: newClientId(),
    };
    const r = await onBroadcast(action, body, action === "broadcast_submit" ? bcTyped : {});
    setBcResult(r);
  }

  return (
    <div style={sectionStyle}>
      <section style={sectionStyle} aria-label="Basket builder">
        <h3 style={{ margin: 0, fontSize: 14 }}>Basket</h3>
        <span style={noteStyle}>
          Legs are checked all or nothing before any order goes out. A PAPER leg fills in
          the book; a live leg uses its own account and needs a typed label.
        </span>
        {legs.map((leg, i) => (
          <div key={i} style={gridStyle} data-testid="papr-basket-leg">
            <Field label={`Leg ${i + 1} account`}>
              <input
                value={leg.broker}
                onChange={(e) => updateLeg(i, { broker: e.target.value })}
                placeholder="paper:<id> or account name"
                spellCheck={false}
              />
            </Field>
            <Field label={`Leg ${i + 1} symbol`}>
              <input
                value={leg.symbol}
                onChange={(e) => updateLeg(i, { symbol: e.target.value })}
                spellCheck={false}
              />
            </Field>
            <Field label="Side">
              <select
                value={leg.side}
                onChange={(e) => updateLeg(i, { side: e.target.value as "buy" | "sell" })}
              >
                <option value="buy">buy</option>
                <option value="sell">sell</option>
              </select>
            </Field>
            <Field label={`Leg ${i + 1} quantity`}>
              <input
                type="number"
                inputMode="decimal"
                step="any"
                min="0"
                value={leg.quantity}
                onChange={(e) => updateLeg(i, { quantity: e.target.value })}
              />
            </Field>
            <Field label="Type">
              <select
                value={leg.order_type}
                onChange={(e) =>
                  updateLeg(i, { order_type: e.target.value as "market" | "limit" })
                }
              >
                <option value="market">market</option>
                <option value="limit">limit</option>
              </select>
            </Field>
            {leg.order_type === "limit" && (
              <Field label="Limit price">
                <input
                  type="number"
                  inputMode="decimal"
                  step="any"
                  min="0"
                  value={leg.limit_price}
                  onChange={(e) => updateLeg(i, { limit_price: e.target.value })}
                />
              </Field>
            )}
            <div>
              <button
                type="button"
                className="btn btn--ghost"
                disabled={legs.length === 1}
                onClick={() => setLegs((p) => p.filter((_, idx) => idx !== i))}
              >
                Remove leg
              </button>
            </div>
          </div>
        ))}
        <div style={rowActionsStyle}>
          <button
            type="button"
            className="btn"
            onClick={() => setLegs((p) => [...p, blankLeg()])}
            disabled={legs.length >= 20}
          >
            Add leg
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy !== null}
            onClick={() => void runBasket("basket_preview")}
          >
            Preview basket
          </button>
          <button
            type="button"
            className="btn btn--accent"
            disabled={busy !== null || !basketConfirmed}
            onClick={() => void runBasket("basket_submit")}
          >
            {previous && previous.legs?.some((l) => l.status === "failed")
              ? "Retry failed legs"
              : "Submit basket"}
          </button>
        </div>
        <LiveConfirmFields
          accounts={basketAccounts}
          typed={basketTyped}
          onChange={setBasketTyped}
        />
        {basketError && (
          <div role="alert" style={messageStyle("err")}>
            {basketError}
          </div>
        )}
        <LegRows result={basketResult} />
      </section>

      <section style={sectionStyle} aria-label="Broadcast order">
        <h3 style={{ margin: 0, fontSize: 14 }}>Broadcast</h3>
        <span style={noteStyle}>
          The same order goes to every account listed, as one basket.
        </span>
        <div style={gridStyle}>
          <Field label="Accounts (comma separated)">
            <input
              value={accounts}
              onChange={(e) => setAccounts(e.target.value)}
              placeholder="paper:<id>, binance-main"
              spellCheck={false}
            />
          </Field>
          <Field label="Symbol">
            <input
              value={bSymbol}
              onChange={(e) => setBSymbol(e.target.value)}
              spellCheck={false}
            />
          </Field>
          <Field label="Side">
            <select
              value={bSide}
              onChange={(e) => setBSide(e.target.value as "buy" | "sell")}
            >
              <option value="buy">buy</option>
              <option value="sell">sell</option>
            </select>
          </Field>
          <Field label="Quantity">
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              value={bQty}
              onChange={(e) => setBQty(e.target.value)}
            />
          </Field>
          <Field label="Type">
            <select
              value={bType}
              onChange={(e) => setBType(e.target.value as "market" | "limit")}
            >
              <option value="market">market</option>
              <option value="limit">limit</option>
            </select>
          </Field>
          {bType === "limit" && (
            <Field label="Limit price">
              <input
                type="number"
                inputMode="decimal"
                step="any"
                min="0"
                value={bLimit}
                onChange={(e) => setBLimit(e.target.value)}
              />
            </Field>
          )}
        </div>
        <div style={rowActionsStyle}>
          <button
            type="button"
            className="btn"
            disabled={busy !== null}
            onClick={() => void runBroadcast("broadcast_preview")}
          >
            Preview broadcast
          </button>
          <button
            type="button"
            className="btn btn--accent"
            disabled={busy !== null || !bcConfirmed}
            onClick={() => void runBroadcast("broadcast_submit")}
          >
            Broadcast
          </button>
        </div>
        <LiveConfirmFields accounts={bcAccounts} typed={bcTyped} onChange={setBcTyped} />
        {bcError && (
          <div role="alert" style={messageStyle("err")}>
            {bcError}
          </div>
        )}
        <LegRows result={bcResult} />
      </section>
    </div>
  );
}

/* ── Target position ─────────────────────────────────────────────── */

function TargetForm({
  busy,
  onAct,
}: {
  busy: string | null;
  onAct: (
    action: "target_preview" | "target_submit",
    body: Record<string, unknown>,
  ) => Promise<PaperActionResult | null>;
}) {
  const [broker, setBroker] = useState("");
  const [symbol, setSymbol] = useState("");
  const [target, setTarget] = useState("");
  const [preview, setPreview] = useState<PaperActionResult | null>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const live = isLiveAccount(broker);
  const targetNum = Number(target);
  const valid =
    broker.trim() !== "" &&
    symbol.trim() !== "" &&
    target.trim() !== "" &&
    Number.isFinite(targetNum);

  async function run(action: "target_preview" | "target_submit") {
    if (!valid)
      return setError("Account, symbol and a signed target quantity are required.");
    if (action === "target_submit" && live && typed.trim() === "")
      return setError("Type the account label to confirm.");
    setError(null);
    const r = await onAct(action, {
      broker: broker.trim(),
      symbol: symbol.trim().toUpperCase(),
      target_qty: targetNum,
      ...(action === "target_submit" && live
        ? { confirmations: JSON.stringify({ [broker.trim()]: typed.trim() }) }
        : {}),
    });
    if (action === "target_preview") setPreview(r);
  }

  return (
    <div style={sectionStyle} aria-label="Target position">
      <span style={noteStyle}>
        Set the position you want. The order sends only the difference. If the current
        position cannot be read, nothing is sent.
      </span>
      <div style={gridStyle}>
        <Field label="Account">
          <input
            value={broker}
            onChange={(e) => setBroker(e.target.value)}
            placeholder="paper:<id>"
            spellCheck={false}
          />
        </Field>
        <Field label="Symbol">
          <input
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
            spellCheck={false}
          />
        </Field>
        <Field label="Target quantity (signed)">
          <input
            type="number"
            inputMode="decimal"
            step="any"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
        </Field>
      </div>
      <div style={rowActionsStyle}>
        <button
          type="button"
          className="btn"
          disabled={busy !== null || !valid}
          onClick={() => void run("target_preview")}
        >
          Preview delta
        </button>
        {live && (
          <Field label="Account label to confirm">
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              aria-label="Account label to confirm"
            />
          </Field>
        )}
        <button
          type="button"
          className="btn btn--accent"
          disabled={busy !== null || !valid}
          onClick={() => void run("target_submit")}
        >
          Send delta
        </button>
      </div>
      {error && (
        <div role="alert" style={messageStyle("err")}>
          {error}
        </div>
      )}
      {preview && (
        <div style={kpiGridStyle} data-testid="papr-target-preview">
          <StatCard
            label="Current"
            value={fmtQty(preview.current_qty)}
            caption={preview.symbol ?? ""}
            tone="neutral"
          />
          <StatCard
            label="Target"
            value={fmtQty(preview.target_qty)}
            caption={preview.symbol ?? ""}
            tone="neutral"
          />
          <StatCard
            label="Delta"
            value={fmtQty(preview.delta_qty)}
            caption={
              preview.side
                ? `${preview.side.toUpperCase()} ${fmtQty(preview.quantity)}`
                : "NO ORDER"
            }
            tone="neutral"
          />
          <StatCard
            label="Status"
            value={preview.status ?? formatMissing}
            caption={preview.reason ?? preview.label ?? ""}
            tone="neutral"
          />
        </div>
      )}
    </div>
  );
}

/* ── Portfolio admin ──────────────────────────────────────────────── */

function PortfolioAdmin({
  busy,
  account,
  hasPortfolio,
  onAct,
}: {
  busy: string | null;
  account: PaperAccount | null;
  hasPortfolio: boolean;
  onAct: (
    action: string,
    body: Record<string, unknown>,
  ) => Promise<PaperActionResult | null>;
}) {
  const [name, setName] = useState("");
  const [cash, setCash] = useState("100000");
  const [slip, setSlip] = useState("0");
  const [fee, setFee] = useState("0");
  const [source, setSource] = useState("");
  const [replicaName, setReplicaName] = useState("");
  const [replicaCash, setReplicaCash] = useState("");
  const [topUp, setTopUp] = useState("");
  const [confirmName, setConfirmName] = useState("");

  return (
    <div style={sectionStyle}>
      <section style={sectionStyle} aria-label="Create PAPER portfolio">
        <h3 style={{ margin: 0, fontSize: 14 }}>New PAPER portfolio</h3>
        <div style={gridStyle}>
          <Field label="Name">
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          </Field>
          <Field label="Starting cash">
            <input
              type="number"
              inputMode="decimal"
              min="1"
              value={cash}
              onChange={(e) => setCash(e.target.value)}
            />
          </Field>
          <Field label="Slippage (bps)">
            <input
              type="number"
              inputMode="decimal"
              min="0"
              max="1000"
              step="0.5"
              value={slip}
              onChange={(e) => setSlip(e.target.value)}
            />
          </Field>
          <Field label="Fee (bps)">
            <input
              type="number"
              inputMode="decimal"
              min="0"
              max="1000"
              step="0.5"
              value={fee}
              onChange={(e) => setFee(e.target.value)}
            />
          </Field>
        </div>
        <div style={rowActionsStyle}>
          <button
            type="button"
            className="btn btn--accent"
            disabled={busy !== null || name.trim() === ""}
            onClick={() =>
              void onAct("create", {
                portfolio: "",
                name: name.trim(),
                starting_cash: Number(cash),
                slippage_bps: Number(slip),
                fee_bps: Number(fee),
              })
            }
          >
            Create PAPER portfolio
          </button>
        </div>
      </section>

      <section style={sectionStyle} aria-label="Replicate a live account into PAPER">
        <h3 style={{ margin: 0, fontSize: 14 }}>Replicate a live account</h3>
        <span style={noteStyle}>
          Copies the source positions 1:1 at the live quote into a new PAPER portfolio.
          Symbols with no live quote are listed and skipped.
        </span>
        <div style={gridStyle}>
          <Field label="Source account">
            <input
              value={source}
              onChange={(e) => setSource(e.target.value)}
              spellCheck={false}
            />
          </Field>
          <Field label="New PAPER name">
            <input
              value={replicaName}
              onChange={(e) => setReplicaName(e.target.value)}
              maxLength={60}
            />
          </Field>
          <Field label="Starting cash (optional)">
            <input
              type="number"
              inputMode="decimal"
              min="1"
              value={replicaCash}
              onChange={(e) => setReplicaCash(e.target.value)}
            />
          </Field>
        </div>
        <div style={rowActionsStyle}>
          <button
            type="button"
            className="btn"
            disabled={busy !== null || source.trim() === "" || replicaName.trim() === ""}
            onClick={() =>
              void onAct("replicate", {
                source: source.trim(),
                new_name: replicaName.trim(),
                ...(replicaCash.trim() ? { starting_cash: Number(replicaCash) } : {}),
              })
            }
          >
            Replicate into PAPER
          </button>
        </div>
      </section>

      {hasPortfolio && account && (
        <section style={sectionStyle} aria-label="Selected PAPER portfolio">
          <h3 style={{ margin: 0, fontSize: 14 }}>{account.name} · PAPER</h3>
          <span style={noteStyle}>
            Starting cash {fmtMoney(account.starting_cash)} · total P&L{" "}
            {fmtSigned(account.total_pnl)} · created {fmtTime(account.created_at)}
          </span>
          <div style={gridStyle}>
            <Field label="Top-up (PAPER cash)">
              <input
                type="number"
                inputMode="decimal"
                min="0.01"
                value={topUp}
                onChange={(e) => setTopUp(e.target.value)}
              />
            </Field>
          </div>
          <div style={rowActionsStyle}>
            <button
              type="button"
              className="btn"
              disabled={busy !== null || !(Number(topUp) > 0)}
              onClick={() => void onAct("top_up", { amount: Number(topUp) })}
            >
              Add PAPER cash
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy !== null}
              onClick={() => void onAct("reset", {})}
            >
              Reset to starting cash
            </button>
          </div>
          <div style={gridStyle}>
            <Field label={`Type "${account.name}" to delete`}>
              <input
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
                spellCheck={false}
              />
            </Field>
          </div>
          <div style={rowActionsStyle}>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy !== null || confirmName !== account.name}
              onClick={() => void onAct("delete", { confirm: confirmName })}
            >
              Delete this PAPER portfolio
            </button>
            <span style={noteStyle}>
              Deletion is permanent. Only the PAPER book is removed; no live account is
              touched.
            </span>
          </div>
        </section>
      )}
    </div>
  );
}

export default PAPRPane;
export { PAPRPane as PAPR };
