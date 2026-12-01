/**
 * Order state pushes from the sidecar (`/ws/trading/orders`).
 *
 * The sidecar publishes each order transition as it happens: accepted, filled,
 * cancelled (paper broker, Alpaca trade updates and Binance execution reports) and queued, rejected, failed
 * (order guard). This hook keeps the socket open, retries with a capped backoff,
 * and reports whether the push channel is live. Polling the order list stays in
 * place as the fallback, so the pane is never blind when the socket is down.
 */
import { useEffect, useState } from "react";
import { loadSidecarAuthToken, sidecarWsUrl } from "./sidecar";

/** Keep the pane's memory bounded; the REST list remains the source of truth. */
export const ORDER_PUSH_CAP = 200;

export interface OrderPush {
  seq?: number;
  ts?: string;
  source?: string;
  state: string;
  broker?: string | null;
  order_id?: string | null;
  symbol?: string | null;
  side?: string | null;
  quantity?: number | null;
  filled_quantity?: number | null;
  avg_fill_price?: number | null;
  status?: string | null;
  reason?: string | null;
}

export interface AlpacaStreamStatus {
  state: string;
  reason?: string | null;
  stream_url?: string;
}

/** Binance user-data stream status: same shape as the Alpaca one. */
export type BinanceStreamStatus = AlpacaStreamStatus;

export type OrderStreamStatus = "connecting" | "live" | "down";

export interface OrderStreamSnapshot {
  status: OrderStreamStatus;
  events: OrderPush[];
  alpaca: AlpacaStreamStatus | null;
  binance: BinanceStreamStatus | null;
}

export type OrderFrame =
  | {
      kind: "hello";
      recent: OrderPush[];
      alpaca: AlpacaStreamStatus | null;
      binance: BinanceStreamStatus | null;
    }
  | { kind: "order"; event: OrderPush };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOrderPush(value: unknown): OrderPush | null {
  if (!isRecord(value) || typeof value.state !== "string" || value.state === "")
    return null;
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return {
    seq: num(value.seq) ?? undefined,
    ts: str(value.ts) ?? undefined,
    source: str(value.source) ?? undefined,
    state: value.state,
    broker: str(value.broker),
    order_id: str(value.order_id),
    symbol: str(value.symbol),
    side: str(value.side),
    quantity: num(value.quantity),
    filled_quantity: num(value.filled_quantity),
    avg_fill_price: num(value.avg_fill_price),
    status: str(value.status),
    reason: str(value.reason),
  };
}

function asAlpaca(value: unknown): AlpacaStreamStatus | null {
  if (!isRecord(value) || typeof value.state !== "string") return null;
  return {
    state: value.state,
    reason: typeof value.reason === "string" ? value.reason : null,
    stream_url: typeof value.stream_url === "string" ? value.stream_url : undefined,
  };
}

/**
 * Shape-checks one websocket frame. Anything that is not a hello or an order
 * push returns null, so a malformed frame can never reach the order list.
 */
export function parseOrderFrame(raw: unknown): OrderFrame | null {
  if (!isRecord(raw)) return null;
  if (raw.type === "hello") {
    const recent = Array.isArray(raw.recent)
      ? raw.recent.map(asOrderPush).filter((e): e is OrderPush => e !== null)
      : [];
    return {
      kind: "hello",
      recent,
      alpaca: asAlpaca(raw.alpaca),
      binance: asAlpaca(raw.binance),
    };
  }
  if (raw.type === "order") {
    const event = asOrderPush(raw);
    return event ? { kind: "order", event } : null;
  }
  return null;
}

export function appendOrderPush(events: OrderPush[], event: OrderPush): OrderPush[] {
  return [...events, event].slice(-ORDER_PUSH_CAP);
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Live order pushes for the pane. `enabled` false keeps the socket closed.
 * Starts `connecting`; becomes `live` after the sidecar's hello frame and `down`
 * while the socket is not connected (polling then carries the pane).
 */
export function useOrderStream(enabled = true): OrderStreamSnapshot {
  const [snap, setSnap] = useState<OrderStreamSnapshot>({
    status: "connecting",
    events: [],
    alpaca: null,
    binance: null,
  });

  useEffect(() => {
    if (!enabled) return undefined;
    let closed = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const scheduleRetry = () => {
      if (closed) return;
      attempt += 1;
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
      timer = setTimeout(() => {
        timer = null;
        void connect();
      }, delay);
    };

    const connect = async () => {
      if (closed) return;
      setSnap((s) => (s.status === "connecting" ? s : { ...s, status: "connecting" }));
      let token: string | null = null;
      try {
        token = await loadSidecarAuthToken();
      } catch {
        token = null;
      }
      if (closed) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(
          `${sidecarWsUrl()}/ws/trading/orders`,
          token ? [`showme.token.${token}`] : undefined,
        );
      } catch {
        setSnap((s) => ({ ...s, status: "down" }));
        scheduleRetry();
        return;
      }
      socket = ws;
      ws.onmessage = (ev: MessageEvent) => {
        if (closed || socket !== ws) return;
        const frame = parseOrderFrame(parseJson(ev.data));
        if (!frame) return;
        attempt = 0;
        if (frame.kind === "hello") {
          setSnap({
            status: "live",
            events: frame.recent.slice(-ORDER_PUSH_CAP),
            alpaca: frame.alpaca,
            binance: frame.binance,
          });
        } else {
          setSnap((s) => ({
            ...s,
            status: "live",
            events: appendOrderPush(s.events, frame.event),
          }));
        }
      };
      ws.onclose = () => {
        if (closed || socket !== ws) return;
        socket = null;
        setSnap((s) => ({ ...s, status: "down" }));
        scheduleRetry();
      };
    };

    void connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
      socket = null;
    };
  }, [enabled]);

  return snap;
}
