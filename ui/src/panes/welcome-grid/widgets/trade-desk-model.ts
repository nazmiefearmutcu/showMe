/**
 * Pure helpers for the trade-desk home tiles (approval queue, kill switch,
 * working orders). No I/O here: the store module fetches, this module shapes.
 *
 * Honesty rules: a field the broker did not return stays null and renders as a
 * dash; an account whose read failed is named as unavailable and is never
 * counted as "no orders". A kill preview total is null when any selected
 * account's count is unknown, so the confirmation never shows a partial sum
 * as if it were complete.
 */
import type { QueueItem } from "@/functions/ordq-model";

export interface WorkingOrder {
  account: string;
  broker: string;
  order_id: string | null;
  symbol: string | null;
  side: string | null;
  quantity: number | null;
  price: number | null;
  type: string | null;
  status: string | null;
  created_at: string | null;
}

export interface KillPreviewCount {
  orders: number | null;
  positions: number | null;
  error?: string;
}

export interface KillPreviewTotals {
  accounts: number;
  orders: number | null;
  positions: number | null;
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function textOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Normalises one `/api/broker/orders` row. Missing fields stay null. */
export function toWorkingOrder(
  account: string,
  broker: string,
  raw: Record<string, unknown>,
): WorkingOrder {
  const id = raw.order_id ?? raw.id;
  return {
    account,
    broker,
    order_id: id == null ? null : String(id),
    symbol: textOrNull(raw.symbol),
    side: textOrNull(raw.side),
    quantity: numberOrNull(raw.quantity ?? raw.qty),
    price: numberOrNull(raw.price ?? raw.limit_price),
    type: textOrNull(raw.type ?? raw.order_type),
    status: textOrNull(raw.status),
    created_at: textOrNull(raw.created_at),
  };
}

/** Stable React key and cancel-state key for one working order. */
export function workingOrderKey(order: WorkingOrder): string {
  return `${order.broker}:${order.order_id ?? "no-id"}`;
}

/** Pending items only, soonest expiry first. Items without a parseable expiry sort last. */
export function pendingByExpiry(items: readonly QueueItem[]): QueueItem[] {
  const pending = items.filter((i) => i.status === "pending");
  const stamp = (iso: string): number => {
    const t = Date.parse(iso);
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
  };
  return [...pending].sort((a, b) => stamp(a.expires_at) - stamp(b.expires_at));
}

/**
 * Sums a kill preview over the selected accounts. A total is null as soon as
 * one account's count is unknown: a partial sum must not look complete.
 */
export function killPreviewTotals(
  names: readonly string[],
  counts: Readonly<Record<string, KillPreviewCount | undefined>>,
): KillPreviewTotals {
  let orders: number | null = 0;
  let positions: number | null = 0;
  for (const name of names) {
    const c = counts[name];
    if (!c) {
      orders = null;
      positions = null;
      continue;
    }
    if (orders !== null) orders = c.orders === null ? null : orders + c.orders;
    if (positions !== null)
      positions = c.positions === null ? null : positions + c.positions;
  }
  return { accounts: names.length, orders, positions };
}

/** Human line for a kill result step, e.g. "cancel_open_orders: ok". Unknown steps keep their raw name. */
export function killStepLabel(step: string): string {
  switch (step) {
    case "stop_bots":
      return "Stop bots";
    case "reject_queue":
      return "Reject queued orders";
    case "cancel_open_orders":
      return "Cancel open orders";
    case "flatten":
      return "Close positions";
    default:
      return step;
  }
}

/** Shared "as of" wording; null means the store has not answered yet. */
export function deskAsOf(iso: string | null | undefined): string {
  if (!iso) return "not loaded yet";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "not loaded yet";
  return `${new Date(t).toISOString().slice(11, 19)} UTC`;
}
