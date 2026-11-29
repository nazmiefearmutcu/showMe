import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./sidecar", () => ({
  loadSidecarAuthToken: vi.fn(async () => "tok-123"),
  sidecarWsUrl: vi.fn(() => "ws://127.0.0.1:9999"),
}));

import {
  CRYPTO_TICKER_PAIRS,
  applyCryptoFrame,
  cryptoBackoffMs,
  cryptoTickerQuery,
  emptyCryptoBook,
  pairKey,
  subscribeCryptoTicker,
} from "./crypto-ticker";

class FakeSocket {
  static instances: FakeSocket[] = [];
  url: string;
  protocols: string[] | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(url: string, protocols?: string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeSocket.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.();
  }
  send(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop() {
    this.onclose?.();
  }
}

const realWebSocket = globalThis.WebSocket;

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
});

afterEach(() => {
  vi.useRealTimers();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket;
});

describe("applyCryptoFrame", () => {
  it("folds a ticks frame into the book keyed by venue and symbol", () => {
    const book = applyCryptoFrame(emptyCryptoBook(), {
      type: "ticks",
      ticks: [
        {
          venue: "binance",
          symbol: "BTCUSDT",
          last: 60000,
          change_pct_24h: 2.5,
          buy_flow: 1,
          sell_flow: 3,
          state: "live",
          ts_ms: 1000,
        },
      ],
      venues: { binance: "live" },
    });
    const tick = book.ticks[pairKey("binance", "BTCUSDT")];
    expect(tick).toMatchObject({ last: 60000, changePct24h: 2.5, buyFlow: 1, sellFlow: 3 });
    expect(book.venues.binance).toBe("live");
    expect(book.asOfMs).toBe(1000);
  });

  it("keeps missing numbers as null, never zero", () => {
    const book = applyCryptoFrame(emptyCryptoBook(), {
      type: "ticks",
      ticks: [
        {
          venue: "kraken",
          symbol: "BTC/USD",
          last: 97000,
          change_pct_24h: null,
          state: "live",
        },
      ],
    });
    const tick = book.ticks[pairKey("kraken", "BTC/USD")];
    expect(tick.changePct24h).toBeNull();
    expect(tick.buyFlow).toBeNull();
  });

  it("ignores non-tick frames, unknown venues and malformed rows", () => {
    const start = emptyCryptoBook();
    expect(applyCryptoFrame(start, { type: "hello" })).toBe(start);
    expect(applyCryptoFrame(start, null)).toBe(start);
    const book = applyCryptoFrame(start, {
      type: "ticks",
      ticks: [{ venue: "ftx", symbol: "BTC", last: 1 }, "junk", { venue: "kraken" }],
    });
    expect(Object.keys(book.ticks)).toHaveLength(0);
  });

  it("keeps the newest tick timestamp as the as-of time", () => {
    let book = applyCryptoFrame(emptyCryptoBook(), {
      type: "ticks",
      ticks: [{ venue: "kraken", symbol: "BTC/USD", last: 1, ts_ms: 5000 }],
    });
    book = applyCryptoFrame(book, {
      type: "ticks",
      ticks: [{ venue: "kraken", symbol: "BTC/USD", last: 2, ts_ms: 4000 }],
    });
    expect(book.asOfMs).toBe(5000);
    expect(book.ticks[pairKey("kraken", "BTC/USD")].last).toBe(2);
  });
});

describe("cryptoTickerQuery and backoff", () => {
  it("encodes venue:symbol pairs into one query value", () => {
    expect(
      cryptoTickerQuery([
        { venue: "kraken", symbol: "BTC/USD" },
        { venue: "hyperliquid", symbol: "BTC" },
      ]),
    ).toBe("pairs=kraken%3ABTC%2FUSD%2Chyperliquid%3ABTC");
    expect(cryptoTickerQuery([])).toBe("");
  });

  it("doubles the retry delay and caps it at 15 seconds", () => {
    expect([0, 1, 2, 3, 4, 5].map(cryptoBackoffMs)).toEqual([
      1000, 2000, 4000, 8000, 15000, 15000,
    ]);
  });

  it("default pairs cover all three venues", () => {
    const venues = new Set(CRYPTO_TICKER_PAIRS.map((p) => p.venue));
    expect([...venues].sort()).toEqual(["binance", "hyperliquid", "kraken"]);
  });
});

describe("subscribeCryptoTicker socket", () => {
  it("opens the ticker socket with the token subprotocol and forwards frames", async () => {
    const onFrame = vi.fn();
    const onSocket = vi.fn();
    subscribeCryptoTicker([{ venue: "binance", symbol: "BTCUSDT" }], { onFrame, onSocket });
    await vi.runAllTimersAsync();
    const socket = FakeSocket.instances[0];
    expect(socket.url).toBe("ws://127.0.0.1:9999/ws/crypto-ticker?pairs=binance%3ABTCUSDT");
    expect(socket.protocols).toEqual(["showme.token.tok-123"]);
    socket.open();
    expect(onSocket).toHaveBeenLastCalledWith("open");
    socket.send({ type: "ticks", ticks: [] });
    expect(onFrame).toHaveBeenCalledWith({ type: "ticks", ticks: [] });
  });

  it("reconnects with backoff after the socket drops, and stops on close()", async () => {
    const onSocket = vi.fn();
    const handle = subscribeCryptoTicker([{ venue: "kraken", symbol: "BTC/USD" }], {
      onFrame: vi.fn(),
      onSocket,
    });
    await vi.runAllTimersAsync();
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].drop();
    expect(onSocket).toHaveBeenLastCalledWith("reconnecting");
    vi.advanceTimersByTime(1000);
    await vi.runOnlyPendingTimersAsync();
    expect(FakeSocket.instances).toHaveLength(2);
    handle.close();
    FakeSocket.instances[1].drop();
    vi.advanceTimersByTime(60_000);
    await vi.runAllTimersAsync();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(FakeSocket.instances[1].closed).toBe(true);
  });

  it("opens nothing when there are no pairs", async () => {
    subscribeCryptoTicker([], { onFrame: vi.fn(), onSocket: vi.fn() });
    await vi.runAllTimersAsync();
    expect(FakeSocket.instances).toHaveLength(0);
  });
});
