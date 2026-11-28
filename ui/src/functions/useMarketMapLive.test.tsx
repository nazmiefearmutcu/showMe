import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizeMapRows } from "./market-map-model";
const visibility = vi.hoisted(() => ({ current: true }));
vi.mock("@/lib/sidecar", () => ({ loadSidecarAuthToken: async () => "test-token", sidecarWsUrl: () => "ws://localhost:8765" }));
vi.mock("@/lib/store", () => ({ useAppStore: (select: (state: unknown) => unknown) => select({ sidecarPort: 8765 }) }));
vi.mock("@/lib/tauri", () => ({ isInTauri: () => false }));
vi.mock("@/lib/pane-visibility", () => ({ usePaneIsVisible: () => visibility.current }));
import { overlayMapLiveQuotes, parseMapLiveQuotes, useMarketMapLive } from "./useMarketMapLive";

class Socket {
  static all: Socket[] = [];
  onopen?: () => void; onmessage?: (event: { data: string }) => void;
  onclose?: () => void; onerror?: () => void;
  close = vi.fn();
  constructor(readonly url: string, readonly protocols: string[]) { Socket.all.push(this); }
  sendFrame(rows: unknown[]) { this.onmessage?.({ data: JSON.stringify({ type: "tickers", mode: "poll", rows }) }); }
}
const base = normalizeMapRows([
  { id: "bitcoin", country: "CRYPTO", symbol: "BTC", source: "coingecko", last: 100, change_pct: 1, currency: "USD", market_cap: 500, market_cap_currency: "USD" },
  { id: "figure-heloc", country: "CRYPTO", symbol: "FIGR_HELOC", source: "coingecko", last: 1, change_pct: 0, currency: "USD" },
]);
const quote = (overrides = {}) => ({ id: "bitcoin", pair: "BTCUSDT", price: 101, change_pct: 1.123, ts: Date.now(), source: "binance", currency: "USDT", period: "24h", ...overrides });
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("WebSocket", Socket); Socket.all = []; visibility.current = true; });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
async function flush() { await act(async () => {}); }

it("updates real quote fields without changing cap sizing or asset identity", async () => {
  const hook = renderHook(() => useMarketMapLive(base));
  await flush();
  const socket = Socket.all[0];
  expect(socket.url).toContain("/ws/market-map");
  expect(socket.protocols).toEqual(["showme.token.test-token"]);
  act(() => socket.sendFrame([quote()]));
  expect(hook.result.current.rows[0]).toMatchObject({ id: "bitcoin", source: "coingecko", last: 101, change_pct: 1.123, currency: "USDT", market_cap: 500, market_cap_currency: "USD", quote_state: "live" });
  expect(hook.result.current.rows[1]).toEqual(base[1]);
  expect(hook.result.current.feed.moves).toBe(0);
  act(() => socket.sendFrame([quote({ price: 102, change_pct: 1.234, ts: Date.now() + 1 })]));
  expect(hook.result.current.rows[0].change_pct).toBe(1.234);
  expect(hook.result.current.feed.moves).toBe(1);
  act(() => socket.sendFrame([quote({ price: 99, ts: Date.now() - 1000 })]));
  expect(hook.result.current.rows[0].last).toBe(102);
});

it("retains last prices with stale status and closes when the pane is hidden", async () => {
  const hook = renderHook(() => useMarketMapLive(base));
  await flush();
  const socket = Socket.all[0];
  act(() => socket.sendFrame([quote()]));
  act(() => vi.advanceTimersByTime(16_000));
  expect(hook.result.current.rows[0]).toMatchObject({ last: 101, quote_state: "stale" });
  expect(hook.result.current.feed.covered).toBe(0);
  visibility.current = false;
  hook.rerender();
  expect(socket.close).toHaveBeenCalledOnce();
});

it("rejects malformed/currency-mismatched data and cannot fabricate a quote", () => {
  expect(parseMapLiveQuotes([quote({ currency: "USD" }), quote({ price: NaN }), quote({ ts: 1 })])).toEqual([]);
  expect(overlayMapLiveQuotes(base, {}, Date.now())).toEqual(base);
});

it("labels the world peer as an exchange subset with actual cap weights", () => {
  const world = normalizeMapRows([{ id: "CRYPTO", country: "CRYPTO", source: "coingecko", basket_constituents: [{ id: "bitcoin", market_cap: 300 }, { id: "ethereum", market_cap: 100 }] }]);
  const quotes = parseMapLiveQuotes([quote({ change_pct: 2 }), quote({ id: "ethereum", pair: "ETHUSDT", change_pct: -2 })]);
  const rows = overlayMapLiveQuotes(world, Object.fromEntries(quotes.map(item => [item.id, item])), Date.now());
  expect(rows[0].change_pct).toBe(1);
  expect(rows[0].name).toBe("Crypto (exchange basket)");
  expect(rows[0].quote_basis).toContain("2-coin Binance USDT basket");
});

it("cannot mark a partially stale basket live using one fresh small constituent", () => {
  const world = normalizeMapRows([{ id: "CRYPTO", country: "CRYPTO", source: "coingecko", basket_constituents: [{ id: "bitcoin", market_cap: 300 }, { id: "ethereum", market_cap: 100 }] }]);
  const quotes = parseMapLiveQuotes([quote({ ts: Date.now() - 30_000 }), quote({ id: "ethereum", pair: "ETHUSDT" })]);
  const rows = overlayMapLiveQuotes(world, Object.fromEntries(quotes.map(item => [item.id, item])), Date.now());
  expect(rows[0].quote_state).toBe("stale");
  expect(Date.parse(rows[0].as_of!)).toBe(Date.now() - 30_000);
});
