/**
 * Position and working-order reference lines for a chart.
 *
 * Fincept draws one entry line for the focused account. showMe draws every
 * open position on the charted symbol across all connected accounts — with
 * side, size and unrealised move — plus each working limit / stop order's
 * level, so the chart shows the whole book at a glance.
 *
 * Only broker-reported numbers are drawn: a position without an entry price,
 * or an order without a limit / stop level, has no line. Nothing is guessed.
 */
import type { PortfolioGroup } from "@/lib/portfolio-store";
import type { PositionLine } from "./types";

/** Colours as CSS tokens; the chart resolves them against the theme. */
const LONG_COLOR = "var(--positive)";
const SHORT_COLOR = "var(--negative)";
const ORDER_BUY_COLOR = "var(--positive)";
const ORDER_SELL_COLOR = "var(--negative)";

const WORKING_STATUSES = new Set(["new", "open", "partially_filled", "pending", "accepted", "working"]);

/**
 * Comparable key for a symbol across venues: "BTC/USDT:USDT", "BTC-USDT"
 * and "BTCUSDT" all read as BTCUSDT; "AAPL" stays AAPL; "THYAO.IS" keeps its
 * listing suffix so it never matches a same-named US ticker.
 */
export function symbolKey(symbol: string): string {
  let s = symbol.trim().toUpperCase();
  const settle = s.indexOf(":");
  if (settle > 0) s = s.slice(0, settle);
  return s.replace(/[/\-_\s]/g, "");
}

function finite(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function fmtQty(q: number): string {
  const abs = Math.abs(q);
  return abs.toLocaleString("en-US", { maximumFractionDigits: abs >= 100 ? 0 : abs >= 1 ? 4 : 8 });
}

function sideOf(raw: unknown): "long" | "short" | null {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "buy" || v === "long") return "long";
  if (v === "sell" || v === "short") return "short";
  return null;
}

interface OrderLike {
  symbol?: unknown;
  side?: unknown;
  quantity?: unknown;
  filled_quantity?: unknown;
  order_type?: unknown;
  limit_price?: unknown;
  stop_price?: unknown;
  status?: unknown;
}

/**
 * Build the chart's reference lines for `symbol`.
 *
 * @param lastPrice live price used for the unrealised move; when absent the
 *   broker's own `current_price` is used, and with neither the move is omitted.
 */
export function buildPositionLines(
  symbol: string,
  groups: readonly PortfolioGroup[],
  lastPrice?: number | null,
): PositionLine[] {
  const key = symbolKey(symbol);
  if (!key) return [];
  const lines: PositionLine[] = [];
  const list = Array.isArray(groups) ? groups : [];
  const positionsOf = (g: PortfolioGroup) => (Array.isArray(g.positions) ? g.positions : []);
  const ordersOf = (g: PortfolioGroup) => (Array.isArray(g.orders) ? g.orders : []);
  const multiAccount = list.filter((g) => positionsOf(g).length > 0 || ordersOf(g).length > 0).length > 1;

  for (const group of list) {
    const account = multiAccount && group.account_label ? ` · ${group.account_label}` : "";

    for (const pos of positionsOf(group)) {
      if (symbolKey(pos.symbol) !== key) continue;
      const entry = finite(pos.entry_price);
      const qty = finite(pos.quantity);
      const side = sideOf(pos.side);
      if (entry == null || entry <= 0 || qty == null || qty === 0 || side == null) continue;
      const mark = finite(lastPrice) ?? finite(pos.current_price);
      let move = "";
      if (mark != null && mark > 0) {
        const pct = ((side === "long" ? mark - entry : entry - mark) / entry) * 100;
        move = ` ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
      }
      lines.push({
        price: entry,
        label: `${side === "long" ? "LONG" : "SHORT"} ${fmtQty(qty)}${move}${account}`,
        color: side === "long" ? LONG_COLOR : SHORT_COLOR,
      });
    }

    for (const raw of ordersOf(group)) {
      if (typeof raw !== "object" || raw === null) continue;
      const order = raw as OrderLike;
      if (symbolKey(String(order.symbol ?? "")) !== key) continue;
      const status = String(order.status ?? "open").toLowerCase();
      if (!WORKING_STATUSES.has(status)) continue;
      const side = sideOf(order.side);
      if (side == null) continue;
      const qty = finite(order.quantity);
      const filled = finite(order.filled_quantity) ?? 0;
      const remaining = qty != null ? Math.max(0, qty - filled) : null;
      const size = remaining != null && remaining > 0 ? ` ${fmtQty(remaining)}` : "";
      const verb = side === "long" ? "BUY" : "SELL";
      const color = side === "long" ? ORDER_BUY_COLOR : ORDER_SELL_COLOR;
      const type = String(order.order_type ?? "").toLowerCase();
      const limit = finite(order.limit_price);
      const stop = finite(order.stop_price);
      if (stop != null && stop > 0) {
        lines.push({ price: stop, label: `${verb} ${type === "stop_limit" ? "STP-L" : "STP"}${size}${account}`, color });
      }
      if (limit != null && limit > 0) {
        lines.push({ price: limit, label: `${verb} LMT${size}${account}`, color });
      }
    }
  }
  return lines;
}
