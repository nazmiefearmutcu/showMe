/**
 * Crypto ticker topic client (push-only).
 *
 * Opens one `/ws/crypto-ticker?pairs=venue:SYMBOL,...` socket. The backend
 * (showme/engine/data_sources/crypto/exchange_tickers.py) pushes coalesced
 * frames every 50 ms: `{type:"ticks", ticks:[...], venues?:{...}}`. This
 * module is pure where it can be (frame parsing and the book reducer) so the
 * tile and its tests share one source of truth. Missing values stay null.
 */
import { loadSidecarAuthToken, sidecarWsUrl } from "./sidecar";

export const CRYPTO_VENUES = ["binance", "kraken", "hyperliquid"] as const;
export type CryptoVenue = (typeof CRYPTO_VENUES)[number];

export const CRYPTO_VENUE_LABEL: Record<CryptoVenue, string> = {
  binance: "Binance",
  kraken: "Kraken",
  hyperliquid: "HyperLiquid",
};

/** Venue states the backend reports, plus the client-only ones. */
export type CryptoVenueState =
  "live" | "reconnecting" | "degraded" | "polled" | "error" | "connecting" | "offline";

export interface CryptoPair {
  venue: CryptoVenue;
  symbol: string;
}

/** Default strip: one or two majors per venue, all keyless public feeds. */
export const CRYPTO_TICKER_PAIRS: readonly CryptoPair[] = [
  { venue: "binance", symbol: "BTCUSDT" },
  { venue: "binance", symbol: "ETHUSDT" },
  { venue: "kraken", symbol: "BTC/USD" },
  { venue: "kraken", symbol: "ETH/USD" },
  { venue: "hyperliquid", symbol: "BTC" },
  { venue: "hyperliquid", symbol: "ETH" },
];

export interface CryptoTick {
  venue: CryptoVenue;
  symbol: string;
  last: number | null;
  changePct24h: number | null;
  buyFlow: number | null;
  sellFlow: number | null;
  state: CryptoVenueState;
  tsMs: number | null;
}

export interface CryptoTickerBook {
  ticks: Record<string, CryptoTick>;
  venues: Partial<Record<CryptoVenue, CryptoVenueState>>;
  /** Newest tick timestamp (ms) seen, or null before the first tick. */
  asOfMs: number | null;
}

export function emptyCryptoBook(): CryptoTickerBook {
  return { ticks: {}, venues: {}, asOfMs: null };
}

export function pairKey(venue: string, symbol: string): string {
  return `${venue}:${symbol}`;
}

export function isCryptoVenue(value: unknown): value is CryptoVenue {
  return typeof value === "string" && (CRYPTO_VENUES as readonly string[]).includes(value);
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Query string for the socket; empty pairs yield an empty string. */
export function cryptoTickerQuery(pairs: readonly CryptoPair[]): string {
  const joined = pairs.map((p) => `${p.venue}:${p.symbol}`).join(",");
  return joined ? `pairs=${encodeURIComponent(joined)}` : "";
}

function parseTick(raw: unknown): CryptoTick | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!isCryptoVenue(r.venue) || typeof r.symbol !== "string") return null;
  const state = typeof r.state === "string" ? (r.state as CryptoVenueState) : "live";
  return {
    venue: r.venue,
    symbol: r.symbol,
    last: finiteOrNull(r.last),
    changePct24h: finiteOrNull(r.change_pct_24h),
    buyFlow: finiteOrNull(r.buy_flow),
    sellFlow: finiteOrNull(r.sell_flow),
    state,
    tsMs: finiteOrNull(r.ts_ms),
  };
}

/**
 * Pure reducer: fold one server frame into the book. Frames that are not
 * `ticks` frames are ignored; a malformed tick is skipped, never zeroed.
 */
export function applyCryptoFrame(book: CryptoTickerBook, frame: unknown): CryptoTickerBook {
  if (!frame || typeof frame !== "object") return book;
  const f = frame as Record<string, unknown>;
  if (f.type !== "ticks") return book;
  let ticks = book.ticks;
  let asOfMs = book.asOfMs;
  if (Array.isArray(f.ticks)) {
    ticks = { ...book.ticks };
    for (const item of f.ticks) {
      const tick = parseTick(item);
      if (!tick) continue;
      ticks[pairKey(tick.venue, tick.symbol)] = tick;
      if (tick.tsMs != null && (asOfMs == null || tick.tsMs > asOfMs)) asOfMs = tick.tsMs;
    }
  }
  let venues = book.venues;
  if (f.venues && typeof f.venues === "object") {
    venues = { ...book.venues };
    for (const [venue, state] of Object.entries(f.venues as Record<string, unknown>)) {
      if (isCryptoVenue(venue) && typeof state === "string") {
        venues[venue] = state as CryptoVenueState;
      }
    }
  }
  return { ticks, venues, asOfMs };
}

/** The ticks carried by one `ticks` frame, validated; `[]` for anything else. */
export function cryptoTicksFromFrame(frame: unknown): CryptoTick[] {
  if (!frame || typeof frame !== "object") return [];
  const f = frame as Record<string, unknown>;
  if (f.type !== "ticks" || !Array.isArray(f.ticks)) return [];
  const out: CryptoTick[] = [];
  for (const item of f.ticks) {
    const tick = parseTick(item);
    if (tick) out.push(tick);
  }
  return out;
}

/** The venue states carried by one frame (only present when a state changed). */
export function cryptoVenueStatesFromFrame(
  frame: unknown,
): Partial<Record<CryptoVenue, CryptoVenueState>> {
  if (!frame || typeof frame !== "object") return {};
  const f = frame as Record<string, unknown>;
  if (f.type !== "ticks" || !f.venues || typeof f.venues !== "object") return {};
  const out: Partial<Record<CryptoVenue, CryptoVenueState>> = {};
  for (const [venue, state] of Object.entries(f.venues as Record<string, unknown>)) {
    if (isCryptoVenue(venue) && typeof state === "string") {
      out[venue] = state as CryptoVenueState;
    }
  }
  return out;
}

/** Fold one parsed tick into a book; the as-of time only moves forward. */
export function mergeCryptoTick(book: CryptoTickerBook, tick: CryptoTick): CryptoTickerBook {
  const asOfMs =
    tick.tsMs != null && (book.asOfMs == null || tick.tsMs > book.asOfMs) ? tick.tsMs : book.asOfMs;
  return { ...book, ticks: { ...book.ticks, [pairKey(tick.venue, tick.symbol)]: tick }, asOfMs };
}

/** Fold venue states into a book; returns the same object when nothing changed. */
export function mergeVenueStates(
  book: CryptoTickerBook,
  states: Partial<Record<CryptoVenue, CryptoVenueState>>,
): CryptoTickerBook {
  let venues = book.venues;
  for (const venue of CRYPTO_VENUES) {
    const next = states[venue];
    if (next !== undefined && venues[venue] !== next) {
      if (venues === book.venues) venues = { ...book.venues };
      venues[venue] = next;
    }
  }
  return venues === book.venues ? book : { ...book, venues };
}

/** Backoff between socket attempts: 1 s doubling, capped at 15 s. */
export function cryptoBackoffMs(attempt: number): number {
  return Math.min(15_000, 1_000 * 2 ** Math.max(0, attempt));
}

export interface CryptoSocketHandlers {
  onFrame: (frame: unknown) => void;
  /** Socket-level status (not venue state): connecting, open, or down. */
  onSocket: (status: "connecting" | "open" | "reconnecting" | "offline") => void;
}

/**
 * Open the ticker socket and reconnect with backoff until closed. Returns a
 * handle whose `close()` stops reconnecting and closes the socket. The token
 * follows the same subprotocol contract as the quote stream.
 */
export function subscribeCryptoTicker(
  pairs: readonly CryptoPair[],
  handlers: CryptoSocketHandlers,
): { close: () => void } {
  const query = cryptoTickerQuery(pairs);
  let socket: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleRetry = () => {
    if (closed) return;
    handlers.onSocket("reconnecting");
    timer = setTimeout(() => {
      timer = null;
      void connect();
    }, cryptoBackoffMs(attempt));
    attempt += 1;
  };

  const connect = async () => {
    if (closed || !query) return;
    handlers.onSocket("connecting");
    let token: string | null = null;
    try {
      token = await loadSidecarAuthToken();
    } catch {
      token = null;
    }
    if (closed) return;
    try {
      const url = `${sidecarWsUrl()}/ws/crypto-ticker?${query}`;
      const next = new WebSocket(url, token ? [`showme.token.${token}`] : undefined);
      socket = next;
      next.onopen = () => {
        attempt = 0;
        handlers.onSocket("open");
      };
      next.onmessage = (event: MessageEvent) => {
        if (closed) return;
        try {
          handlers.onFrame(JSON.parse(String(event.data)));
        } catch {
          /* malformed frame: skip */
        }
      };
      next.onclose = () => {
        socket = null;
        if (closed) return;
        scheduleRetry();
      };
      next.onerror = () => {
        handlers.onSocket("offline");
      };
    } catch {
      handlers.onSocket("offline");
      scheduleRetry();
    }
  };

  void connect();

  return {
    close: () => {
      if (closed) return;
      closed = true;
      if (timer != null) clearTimeout(timer);
      socket?.close();
      socket = null;
    },
  };
}
