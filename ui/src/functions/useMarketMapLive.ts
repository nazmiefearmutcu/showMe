import { useEffect, useMemo, useState } from "react";
import { loadSidecarAuthToken, sidecarWsUrl } from "@/lib/sidecar";
import { useAppStore } from "@/lib/store";
import { isInTauri } from "@/lib/tauri";
import { usePaneIsVisible } from "@/lib/pane-visibility";
import type { MarketMapRow } from "./market-map-model";

export interface MapLiveQuote {
  id: string; pair: string; price: number; change_pct: number; ts: number;
  currency: "USDT"; period: "24h"; source: "binance";
  volume?: number | null; traded_value?: number | null;
}
const FRESH_MS = 15_000;
const numeric = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export function parseMapLiveQuotes(value: unknown, now = Date.now()): MapLiveQuote[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 150).filter((row): row is MapLiveQuote => row != null && typeof row === "object" &&
    typeof row.id === "string" && /^[a-z0-9-]{1,100}$/.test(row.id) &&
    typeof row.pair === "string" && /^[A-Z0-9]+USDT$/.test(row.pair) &&
    row.currency === "USDT" && row.period === "24h" && row.source === "binance" &&
    numeric(row.price) && row.price > 0 && numeric(row.change_pct) && numeric(row.ts) &&
    row.ts > now - 120_000 && row.ts <= now + 60_000);
}

/** Market-cap weights keep their USD source; exchange prices/returns are USDT. */
export function overlayMapLiveQuotes(rows: MarketMapRow[], quotes: Record<string, MapLiveQuote>, now: number): MarketMapRow[] {
  return rows.map(row => {
    if (row.country !== "CRYPTO" || row.quote_type === "model") return row;
    const quote = quotes[row.id] ?? (row.source === "binance" ? Object.values(quotes).find(item => item.pair === row.symbol) : undefined);
    if (quote && ["coingecko", "binance"].includes(row.source)) {
      return { ...row, last: quote.price, change_pct: quote.change_pct, currency: "USDT",
        change_pct_period: "24h", quote_type: "exchange", quote_source: "binance", live_pair: quote.pair,
        quote_state: now - quote.ts < FRESH_MS ? "live" : "stale", snapshot_as_of: row.as_of,
        as_of: new Date(quote.ts).toISOString(), volume: numeric(quote.volume) ? quote.volume : null,
        dollar_volume: numeric(quote.traded_value) ? quote.traded_value : null,
        quote_basis: "Binance USDT rolling 24h return. Market-cap size: CoinGecko USD." };
    }
    // World's Crypto peer is a clearly labeled, cap-weighted exchange subset.
    // Never pretend a Bitcoin-only return represents the entire crypto market.
    const available = row.basket_constituents?.flatMap(member => quotes[member.id] ? [{ cap: member.market_cap, quote: quotes[member.id] }] : []) ?? [];
    if (row.id !== "CRYPTO" || available.length < 2) return row;
    const fresh = available.filter(member => now - member.quote.ts < FRESH_MS);
    const members = fresh.length >= 2 ? fresh : available;
    const largest = Math.max(...members.map(member => member.cap));
    const total = members.reduce((sum, member) => sum + member.cap / largest, 0);
    const oldest = Math.min(...members.map(member => member.quote.ts));
    return { ...row, name: "Crypto (exchange basket)", change_pct: members.reduce((sum, member) => sum + member.cap / largest / total * member.quote.change_pct, 0),
      quote_type: "exchange", quote_source: "binance", currency: "USDT", change_pct_period: "24h",
      quote_state: now - oldest < FRESH_MS ? "live" : "stale", snapshot_as_of: row.as_of,
      as_of: new Date(oldest).toISOString(),
      quote_basis: `Cap-weighted ${members.length}-coin Binance USDT basket; CoinGecko USD weights. Other assets are outside this exchange basket.` };
  });
}

export function useMarketMapLive(baseRows: MarketMapRow[]) {
  const visible = usePaneIsVisible();
  const port = useAppStore(state => state.sidecarPort);
  const enabled = baseRows.some(row => row.country === "CRYPTO" && ["coingecko", "binance"].includes(row.source) && row.quote_type !== "model");
  const [live, setLive] = useState<{ quotes: Record<string, MapLiveQuote>; moves: number }>({ quotes: {}, moves: 0 });
  const { quotes, moves } = live;
  const [mode, setMode] = useState<"stream" | "poll">("poll");
  const [transport, setTransport] = useState("connecting");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled || !visible || (isInTauri() && port == null)) return;
    let closed = false, attempt = 0;
    let socket: WebSocket | null = null;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    setNow(Date.now());
    const connect = async () => {
      setTransport("connecting");
      const token = await loadSidecarAuthToken();
      if (closed) return;
      socket = new WebSocket(`${sidecarWsUrl()}/ws/market-map`, token ? [`showme.token.${token}`] : undefined);
      socket.onopen = () => { attempt = 0; };
      socket.onmessage = event => {
        if (closed) return;
        try {
          const frame = JSON.parse(event.data);
          if (frame?.type === "status") { setTransport("reconnecting"); return; }
          if (frame?.type !== "tickers") return;
          const incoming = parseMapLiveQuotes(frame.rows);
          if (!incoming.length) return;
          setMode(frame.mode === "stream" ? "stream" : "poll");
          setTransport("connected");
          setNow(Date.now());
          setLive(previous => {
            const next = { ...previous.quotes };
            let changed = 0;
            for (const quote of incoming) {
              if (previous.quotes[quote.id]?.ts > quote.ts) continue;
              if (previous.quotes[quote.id] && previous.quotes[quote.id].price !== quote.price) changed++;
              next[quote.id] = quote;
            }
            return { quotes: next, moves: previous.moves + changed };
          });
        } catch { /* Malformed frames never replace last-good prices. */ }
      };
      socket.onerror = () => setTransport("reconnecting");
      socket.onclose = () => {
        if (closed) return;
        setTransport("reconnecting");
        reconnect = setTimeout(() => void connect(), Math.min(10_000, 1000 * 2 ** attempt++));
      };
    };
    void connect();
    return () => { closed = true; clearInterval(clock); clearTimeout(reconnect); socket?.close(); };
  }, [enabled, visible, port]);
  const rows = useMemo(() => overlayMapLiveQuotes(baseRows, quotes, now), [baseRows, quotes, now]);
  const covered = rows.filter(row => row.quote_state === "live").length;
  const lastTick = Math.max(0, ...rows.filter(row => row.quote_source).map(row => Date.parse(row.as_of ?? "" ) || 0));
  return { rows, feed: { enabled, covered, moves, mode, lastTick, state: covered && transport === "connected" ? "live" : transport } };
}
