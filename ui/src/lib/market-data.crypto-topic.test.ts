import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  cryptoTopicKey,
  subscribeCryptoTopic,
  useCryptoTickerBook,
  type CryptoSocketFactory,
  type CryptoTopicListener,
} from "./market-data";
import type { CryptoPair } from "./crypto-ticker";
import {
  cryptoTicksFromFrame,
  cryptoVenueStatesFromFrame,
  mergeCryptoTick,
  mergeVenueStates,
  emptyCryptoBook,
} from "./crypto-ticker";

interface Opened {
  pairs: CryptoPair[];
  handlers: { onFrame: (frame: unknown) => void; onSocket: (s: string) => void };
  close: ReturnType<typeof vi.fn>;
}

/** Fake socket factory: records every upstream the hub opens. */
function makeFactory() {
  const opened: Opened[] = [];
  const factory = vi.fn((pairs: CryptoPair[], handlers: Opened["handlers"]) => {
    const record: Opened = { pairs, handlers, close: vi.fn() };
    opened.push(record);
    return { close: record.close };
  });
  return { factory: factory as unknown as CryptoSocketFactory, opened };
}

const BTC: CryptoPair = { venue: "binance", symbol: "BTCUSDT" };
const ETH: CryptoPair = { venue: "binance", symbol: "ETHUSDT" };
const KBTC: CryptoPair = { venue: "kraken", symbol: "BTC/USD" };

function listener(): CryptoTopicListener & {
  ticks: unknown[];
  states: unknown[];
  sockets: string[];
} {
  const rec = { ticks: [] as unknown[], states: [] as unknown[], sockets: [] as string[] };
  return {
    ...rec,
    onTick: (tick) => rec.ticks.push(tick),
    onVenueStates: (states) => rec.states.push(states),
    onSocket: (status) => rec.sockets.push(status),
  } as CryptoTopicListener & typeof rec;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function tickFrame(rows: Record<string, unknown>[], venues?: Record<string, string>) {
  return { type: "ticks", ticks: rows, ...(venues ? { venues } : {}) };
}

function row(venue: string, symbol: string, last: number | null, ts = 1_000) {
  return {
    venue,
    symbol,
    last,
    change_pct_24h: 1.5,
    buy_flow: null,
    sell_flow: null,
    state: "live",
    ts_ms: ts,
  };
}

afterEach(() => {
  cleanup();
});

describe("crypto ticker topic hub", () => {
  it("names quote-channel topics per exchange pair", () => {
    expect(cryptoTopicKey("binance", "BTCUSDT")).toBe("crypto:binance:BTCUSDT");
  });

  it("opens one shared upstream for every subscriber in the same task", async () => {
    const { factory, opened } = makeFactory();
    const a = subscribeCryptoTopic(BTC, listener(), factory);
    const b = subscribeCryptoTopic(ETH, listener(), factory);
    const c = subscribeCryptoTopic(KBTC, listener(), factory);
    await flush();
    expect(opened).toHaveLength(1);
    expect(opened[0]!.pairs.map((p) => `${p.venue}:${p.symbol}`)).toEqual([
      "binance:BTCUSDT",
      "binance:ETHUSDT",
      "kraken:BTC/USD",
    ]);
    a.close();
    b.close();
    c.close();
  });

  it("routes each tick only to the listeners of that pair", async () => {
    const { factory, opened } = makeFactory();
    const btc = listener();
    const eth = listener();
    subscribeCryptoTopic(BTC, btc, factory);
    subscribeCryptoTopic(ETH, eth, factory);
    await flush();
    act(() => {
      opened[0]!.handlers.onFrame(tickFrame([row("binance", "BTCUSDT", 101.25)]));
    });
    expect(btc.ticks).toHaveLength(1);
    expect((btc.ticks[0] as { last: number }).last).toBe(101.25);
    expect(eth.ticks).toHaveLength(0);
  });

  it("keeps a missing last price as null, never zero", async () => {
    const { factory, opened } = makeFactory();
    const btc = listener();
    subscribeCryptoTopic(BTC, btc, factory);
    await flush();
    opened[0]!.handlers.onFrame(tickFrame([row("binance", "BTCUSDT", null)]));
    expect((btc.ticks[0] as { last: number | null }).last).toBeNull();
  });

  it("fans socket status and venue states out to listeners", async () => {
    const { factory, opened } = makeFactory();
    const btc = listener();
    subscribeCryptoTopic(BTC, btc, factory);
    await flush();
    opened[0]!.handlers.onSocket("open");
    opened[0]!.handlers.onFrame(tickFrame([], { binance: "live", kraken: "polled" }));
    expect(btc.sockets).toEqual(["open"]);
    expect(btc.states).toEqual([{ binance: "live", kraken: "polled" }]);
  });

  it("reopens the upstream with the remaining pairs when one pair unsubscribes", async () => {
    const { factory, opened } = makeFactory();
    const a = subscribeCryptoTopic(BTC, listener(), factory);
    subscribeCryptoTopic(ETH, listener(), factory);
    await flush();
    expect(opened).toHaveLength(1);
    a.close();
    await flush();
    expect(opened[0]!.close).toHaveBeenCalledTimes(1);
    expect(opened).toHaveLength(2);
    expect(opened[1]!.pairs.map((p) => p.symbol)).toEqual(["ETHUSDT"]);
  });

  it("closes the upstream when the last listener leaves", async () => {
    const { factory, opened } = makeFactory();
    const a = subscribeCryptoTopic(BTC, listener(), factory);
    await flush();
    a.close();
    await flush();
    expect(opened).toHaveLength(1);
    expect(opened[0]!.close).toHaveBeenCalledTimes(1);
  });

  it("does not deliver ticks after a listener closed", async () => {
    const { factory, opened } = makeFactory();
    const btc = listener();
    const handle = subscribeCryptoTopic(BTC, btc, factory);
    await flush();
    handle.close();
    opened[0]!.handlers.onFrame(tickFrame([row("binance", "BTCUSDT", 5)]));
    expect(btc.ticks).toHaveLength(0);
  });

  it("isolates a listener that throws from the others", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { factory, opened } = makeFactory();
    const bad: CryptoTopicListener = {
      onTick: () => {
        throw new Error("boom");
      },
      onVenueStates: () => undefined,
      onSocket: () => undefined,
    };
    const good = listener();
    subscribeCryptoTopic(BTC, bad, factory);
    subscribeCryptoTopic(BTC, good, factory);
    await flush();
    opened[0]!.handlers.onFrame(tickFrame([row("binance", "BTCUSDT", 7)]));
    expect(good.ticks).toHaveLength(1);
    warn.mockRestore();
  });
});

describe("useCryptoTickerBook", () => {
  it("merges ticks per pair and leaves unticked pairs absent", async () => {
    const { factory, opened } = makeFactory();
    const { result } = renderHook(() =>
      useCryptoTickerBook([BTC, ETH], { socket: factory }),
    );
    await act(async () => {
      await flush();
    });
    act(() => {
      opened[0]!.handlers.onFrame(tickFrame([row("binance", "BTCUSDT", 100, 5_000)]));
    });
    expect(result.current.ticks["binance:BTCUSDT"]?.last).toBe(100);
    expect(result.current.ticks["binance:ETHUSDT"]).toBeUndefined();
    expect(result.current.asOfMs).toBe(5_000);
  });

  it("reports the shared socket status and closes the upstream on unmount", async () => {
    const { factory, opened } = makeFactory();
    const { result, unmount } = renderHook(() =>
      useCryptoTickerBook([BTC], { socket: factory }),
    );
    await act(async () => {
      await flush();
    });
    act(() => {
      opened[0]!.handlers.onSocket("open");
    });
    expect(result.current.socket).toBe("open");
    unmount();
    await act(async () => {
      await flush();
    });
    expect(opened[0]!.close).toHaveBeenCalledTimes(1);
  });

  it("opens nothing while disabled", async () => {
    const { factory, opened } = makeFactory();
    renderHook(() => useCryptoTickerBook([BTC], { socket: factory, enabled: false }));
    await act(async () => {
      await flush();
    });
    expect(opened).toHaveLength(0);
  });
});

describe("pure frame helpers", () => {
  it("parses ticks and skips malformed rows and non-tick frames", () => {
    const ticks = cryptoTicksFromFrame(
      tickFrame([row("kraken", "BTC/USD", 9), { venue: "nope", symbol: "X" }]),
    );
    expect(ticks.map((t) => `${t.venue}:${t.symbol}`)).toEqual(["kraken:BTC/USD"]);
    expect(cryptoTicksFromFrame({ type: "venue" })).toEqual([]);
    expect(cryptoTicksFromFrame(null)).toEqual([]);
  });

  it("extracts only the venue states a frame carries", () => {
    expect(
      cryptoVenueStatesFromFrame(tickFrame([], { hyperliquid: "degraded", bogus: "x" })),
    ).toEqual({
      hyperliquid: "degraded",
    });
    expect(cryptoVenueStatesFromFrame(tickFrame([]))).toEqual({});
  });

  it("merges a tick without moving the as-of time backwards", () => {
    const [first] = cryptoTicksFromFrame(tickFrame([row("binance", "BTCUSDT", 1, 2_000)]));
    const [older] = cryptoTicksFromFrame(tickFrame([row("binance", "ETHUSDT", 1, 1_000)]));
    let book = mergeCryptoTick(emptyCryptoBook(), first!);
    book = mergeCryptoTick(book, older!);
    expect(book.asOfMs).toBe(2_000);
    expect(Object.keys(book.ticks).sort()).toEqual(["binance:BTCUSDT", "binance:ETHUSDT"]);
  });

  it("returns the same book object when venue states do not change", () => {
    const book = emptyCryptoBook();
    expect(mergeVenueStates(book, {})).toBe(book);
    const next = mergeVenueStates(book, { kraken: "live" });
    expect(next.venues.kraken).toBe("live");
    expect(mergeVenueStates(next, { kraken: "live" })).toBe(next);
  });
});
