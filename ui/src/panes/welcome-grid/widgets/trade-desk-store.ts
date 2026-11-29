/**
 * Shared poller for the trade-desk home tiles.
 *
 * One timer serves every mounted tile: it reads the approval queue, the saved
 * credentials (the accounts) and the open orders of each account. It runs only
 * while at least one tile is mounted and stops with the last one. Nothing here
 * is a manual refresh; the tiles update themselves on DESK_REFRESH_MS.
 *
 * Every read keeps its own status. A failed read is recorded as an error with
 * its message; it is never replaced by an empty list.
 */
import { useSyncExternalStore } from "react";
import {
  accountsFromCredentials,
  type AccountRef,
  type CredentialRecord,
  type QueueItem,
} from "@/functions/ordq-model";
import { sidecarFetch } from "@/lib/sidecar";
import {
  toWorkingOrder,
  type KillPreviewCount,
  type WorkingOrder,
} from "./trade-desk-model";

export const DESK_REFRESH_MS = 10_000;
const ORDERS_LIMIT = 100;

export interface DeskQueue {
  status: "ok" | "error";
  error?: string;
  items: QueueItem[];
  as_of: string;
}

export interface DeskAccountOrders {
  status: "ok" | "error";
  error?: string;
  rows: WorkingOrder[];
  /** True when the read hit ORDERS_LIMIT, so more open orders may exist than are shown. */
  truncated: boolean;
  as_of: string;
}

export interface DeskSnapshot {
  /** null until the first queue read has answered. */
  queue: DeskQueue | null;
  accounts: AccountRef[];
  accountsError: string | null;
  orders: Record<string, DeskAccountOrders>;
  /** Time of the last completed poll, or null before the first. */
  as_of: string | null;
}

const EMPTY: DeskSnapshot = {
  queue: null,
  accounts: [],
  accountsError: null,
  orders: {},
  as_of: null,
};

let current: DeskSnapshot = EMPTY;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let inflight: Promise<void> | null = null;

function publish(next: DeskSnapshot): void {
  current = next;
  for (const fn of listeners) fn();
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readQueue(asOf: string): Promise<DeskQueue> {
  try {
    const body = await sidecarFetch<{ items?: QueueItem[] }>(
      "/api/trading/queue?status=pending",
    );
    return { status: "ok", items: body.items ?? [], as_of: asOf };
  } catch (err) {
    return { status: "error", error: message(err), items: [], as_of: asOf };
  }
}

async function readOrders(
  names: string[],
  asOf: string,
): Promise<Record<string, DeskAccountOrders>> {
  const pairs = await Promise.all(
    names.map(async (name): Promise<[string, DeskAccountOrders]> => {
      try {
        const body = await sidecarFetch<{
          broker?: string;
          rows?: Record<string, unknown>[];
        }>(
          `/api/broker/orders?name=${encodeURIComponent(name)}&status=open&limit=${ORDERS_LIMIT}`,
        );
        const broker = body.broker ?? name;
        const raw = body.rows ?? [];
        return [
          name,
          {
            status: "ok",
            rows: raw.map((r) => toWorkingOrder(name, broker, r)),
            truncated: raw.length >= ORDERS_LIMIT,
            as_of: asOf,
          },
        ];
      } catch (err) {
        return [
          name,
          { status: "error", error: message(err), rows: [], truncated: false, as_of: asOf },
        ];
      }
    }),
  );
  return Object.fromEntries(pairs);
}

/** One poll: queue, accounts, then the open orders of every account. */
export function refreshTradeDesk(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    const asOf = new Date().toISOString();
    const [queue, credsResult] = await Promise.all([
      readQueue(asOf),
      sidecarFetch<{ records?: CredentialRecord[] }>("/api/exchange/credentials").then(
        (b) => ({ ok: true as const, records: b.records ?? [] }),
        (err: unknown) => ({ ok: false as const, error: message(err) }),
      ),
    ]);
    const accounts = accountsFromCredentials(credsResult.ok ? credsResult.records : []);
    const orders = await readOrders(
      accounts.map((a) => a.name),
      asOf,
    );
    publish({
      queue,
      accounts,
      accountsError: credsResult.ok ? null : credsResult.error,
      orders,
      as_of: asOf,
    });
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

export function getTradeDeskSnapshot(): DeskSnapshot {
  return current;
}

/** Subscribes a listener. The first subscriber starts the timer and an immediate poll. */
export function subscribeTradeDesk(fn: () => void): () => void {
  listeners.add(fn);
  if (timer === null) {
    timer = setInterval(() => {
      void refreshTradeDesk();
    }, DESK_REFRESH_MS);
    void refreshTradeDesk();
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export function useTradeDesk(): DeskSnapshot {
  return useSyncExternalStore(
    subscribeTradeDesk,
    getTradeDeskSnapshot,
    getTradeDeskSnapshot,
  );
}

/**
 * Open positions and open orders for one account, read on demand for the kill
 * preview. A failed read returns nulls and the error text, never zeros.
 */
export async function previewKillAccount(name: string): Promise<KillPreviewCount> {
  const [orders, positions] = await Promise.all([
    sidecarFetch<{ rows?: unknown[] }>(
      `/api/broker/orders?name=${encodeURIComponent(name)}&status=open&limit=${ORDERS_LIMIT}`,
    ).then(
      (b) => {
        const n = (b.rows ?? []).length;
        // A full page means the broker may hold more; the count would be a silent cap.
        return n >= ORDERS_LIMIT
          ? { ok: false as const, error: `more than ${ORDERS_LIMIT} open orders; exact count unknown` }
          : { ok: true as const, count: n };
      },
      (err: unknown) => ({ ok: false as const, error: message(err) }),
    ),
    sidecarFetch<{ rows?: unknown[] }>(
      `/api/broker/positions?name=${encodeURIComponent(name)}`,
    ).then(
      (b) => ({ ok: true as const, count: (b.rows ?? []).length }),
      (err: unknown) => ({ ok: false as const, error: message(err) }),
    ),
  ]);
  const errors = [orders, positions].flatMap((r) => (r.ok ? [] : [r.error]));
  return {
    orders: orders.ok ? orders.count : null,
    positions: positions.ok ? positions.count : null,
    ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
  };
}

/** Test seam: drop cached state and stop the timer. */
export function __resetTradeDeskForTests(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
  listeners.clear();
  inflight = null;
  current = EMPTY;
}
