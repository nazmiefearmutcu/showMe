/**
 * OSA straddle simulator helpers: the response shape of GET /api/osa/straddle-sim, the
 * P&L chart series, the summary and trade-log rows, and the status message. Pure functions;
 * a missing number is a dash, never a zero.
 */
import type { TsSeries } from "@/viz";

export interface StraddlePnlPoint {
  ts: string;
  spot?: number | null;
  cum_pnl: number | null;
  open_pnl: number | null;
  strike?: number | null;
}

export interface StraddleTrade {
  open_ts: string;
  close_ts: string;
  strike: number;
  premium_received: number;
  close_value: number;
  costs: number;
  pnl: number;
  reason: string;
}

export interface StraddleSummary {
  start_ts?: string;
  end_ts?: string;
  start_spot?: number | null;
  iv?: number | null;
  threshold?: number | null;
  slippage_pct_per_leg?: number | null;
  trades?: number | null;
  recentres?: number | null;
  total_pnl?: number | null;
  total_costs?: number | null;
  max_drawdown?: number | null;
  skipped_bars?: number | null;
}

export interface StraddlePayload {
  status: string;
  reason?: string | null;
  symbol?: string;
  expiry?: string | null;
  as_of?: string | null;
  window_days?: number;
  bar_interval?: string;
  model: string;
  sources?: { bars?: string; chain?: string };
  iv?: number | null;
  atm_strike?: number | null;
  spot?: number | null;
  time_to_expiry_years?: number | null;
  days_to_expiry?: number | null;
  rate?: number | null;
  dividend_yield?: number | null;
  bars_used?: number;
  skipped_bars?: number;
  pnl?: StraddlePnlPoint[];
  trades?: StraddleTrade[];
  summary?: StraddleSummary | null;
  missing?: string[];
  warnings?: string[];
  errors?: Array<{ param: string; message: string }>;
}

export const DASH = "—";
export const STRADDLE_SERIES_LIMIT = 25;

export function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function fmtMoney(value: unknown, decimals = 2): string {
  const v = finiteOrNull(value);
  if (v === null) return DASH;
  return v.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function fmtPct(value: unknown, decimals = 2): string {
  const v = finiteOrNull(value);
  if (v === null) return DASH;
  return `${(v * 100).toFixed(decimals)}%`;
}

export function fmtTime(value: unknown): string {
  if (typeof value !== "string" || value === "") return DASH;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return DASH;
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** The P&L chart: cumulative and open P&L against bar time. Points without a valid time are dropped. */
export function pnlSeries(pnl: readonly StraddlePnlPoint[]): TsSeries[] {
  const rows = pnl
    .map((p) => ({
      t: Date.parse(p.ts),
      cum: finiteOrNull(p.cum_pnl),
      open: finiteOrNull(p.open_pnl),
    }))
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
  if (rows.length === 0) return [];
  return [
    {
      id: "cum_pnl",
      label: "Cumulative P&L (model)",
      kind: "line",
      points: rows.map((r) => ({ t: r.t, v: r.cum })),
    },
    {
      id: "open_pnl",
      label: "Open P&L (model)",
      kind: "line",
      points: rows.map((r) => ({ t: r.t, v: r.open })),
    },
  ];
}

export interface SummaryItem {
  label: string;
  value: string;
}

/** The summary block: P&L, costs (slippage per leg and total), drawdown and the model inputs. */
export function summaryItems(payload: StraddlePayload): SummaryItem[] {
  const s = payload.summary ?? {};
  return [
    { label: "Total P&L (model)", value: fmtMoney(s.total_pnl) },
    { label: "Total costs", value: fmtMoney(s.total_costs) },
    { label: "Slippage per leg", value: fmtPct(s.slippage_pct_per_leg) },
    { label: "Max drawdown", value: fmtMoney(s.max_drawdown) },
    { label: "Trades", value: s.trades == null ? DASH : String(s.trades) },
    { label: "Re-centres", value: s.recentres == null ? DASH : String(s.recentres) },
    { label: "ATM implied vol", value: fmtPct(payload.iv) },
    { label: "Chain ATM strike (IV source)", value: fmtMoney(payload.atm_strike) },
    {
      label: "Days to expiry",
      value: payload.days_to_expiry == null ? DASH : String(payload.days_to_expiry),
    },
    {
      label: "Bars used",
      value: payload.bars_used == null ? DASH : String(payload.bars_used),
    },
    {
      label: "Bars skipped (gaps)",
      value: payload.skipped_bars == null ? DASH : String(payload.skipped_bars),
    },
  ];
}

export interface TradeRow {
  key: string;
  open: string;
  close: string;
  strike: string;
  premium: string;
  costs: string;
  pnl: string;
  reason: string;
}

export function tradeRows(trades: readonly StraddleTrade[]): TradeRow[] {
  return trades.map((t, i) => ({
    key: `${i}-${t.open_ts}`,
    open: fmtTime(t.open_ts),
    close: fmtTime(t.close_ts),
    strike: fmtMoney(t.strike),
    premium: fmtMoney(t.premium_received),
    costs: fmtMoney(t.costs),
    pnl: fmtMoney(t.pnl),
    reason:
      t.reason === "recentre"
        ? "Re-centred"
        : t.reason === "end_of_bars"
          ? "End of bars"
          : t.reason === "expiry"
            ? "Expiry"
            : t.reason,
  }));
}

export interface StatusMessage {
  tone: "ok" | "needs_input" | "error";
  title: string;
  body: string;
  missing: string[];
}

/** The honest state line above the simulator: what is missing, or why the run stopped. */
export function statusMessage(payload: StraddlePayload): StatusMessage | null {
  const missing = payload.missing ?? [];
  switch (payload.status) {
    case "ok":
      return null;
    case "needs_input":
      return {
        tone: "needs_input",
        title: "Needs input",
        body: payload.reason ?? "The simulation needs data that was not returned.",
        missing,
      };
    case "insufficient_bars":
      return {
        tone: "needs_input",
        title: "Not enough bars",
        body: payload.reason ?? "At least two valid timestamped bars are needed.",
        missing,
      };
    case "provider_unavailable":
      return {
        tone: "error",
        title: "Provider unavailable",
        body:
          payload.reason ??
          "The data provider did not answer. Nothing is estimated in its place.",
        missing,
      };
    case "input_error":
      return {
        tone: "error",
        title: "Check the inputs",
        body:
          (payload.errors ?? []).map((e) => e.message).join(" ") ||
          "An input is not valid.",
        missing,
      };
    default:
      return {
        tone: "error",
        title: `Status ${payload.status}`,
        body: payload.reason ?? "The simulation did not finish.",
        missing,
      };
  }
}
