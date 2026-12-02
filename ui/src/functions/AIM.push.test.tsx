/**
 * AIM order pushes: the mode badge (live pushed vs polled), the merge of pushed
 * states into the polled blotter, and the order-stream frame contract.
 */
import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSnapshot = vi.hoisted(() => ({
  current: { status: "down", events: [], alpaca: null, binance: null } as {
    status: "connecting" | "live" | "down";
    events: Array<Record<string, unknown>>;
    alpaca: { state: string; reason?: string | null } | null;
    binance?: { state: string; reason?: string | null } | null;
  },
}));

vi.mock("@/lib/order-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/order-stream")>();
  return {
    ...actual,
    useOrderStream: () => mockSnapshot.current,
  };
});

vi.mock("@/lib/useFunction", () => {
  // One result object for every render, like the real hook's cached state. A fresh object
  // per call re-ran AIM's [data] effect (setPollAt(Date.now())) on every render, a loop that
  // only settles when two renders land in the same millisecond: never under v8 coverage,
  // where this file ran the CI worker out of heap.
  const result = {
    state: "ok",
    data: {
      data: {
        status: "ok",
        orders: [
          {
            created_at: "2026-06-09T10:00:00.000Z",
            broker: "paper",
            order_id: "p-1",
            symbol: "AAPL",
            side: "buy",
            quantity: 4,
            price: null,
            type: "limit",
            tif: "day",
            status: "open",
            confirmed_open: true,
          },
        ],
        cards: {
          open_count: 1,
          data_mode: "live_exchange",
          as_of: "2026-06-09T11:55:00.000Z",
        },
        brokers_checked: ["paper"],
        brokers_online: ["paper"],
        data_mode: "live_exchange",
        as_of: "2026-06-09T11:55:00.000Z",
      },
    },
    error: null,
    refetch: vi.fn(),
  };
  return { useFunction: () => result };
});

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

import { AIMPane, applyOrderPushes } from "./AIM";
import { parseOrderFrame, type OrderPush } from "@/lib/order-stream";
import { loadSidecarAuthToken } from "@/lib/sidecar";

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return {
    ...actual,
    loadSidecarAuthToken: vi.fn(async () => null),
    sidecarWsUrl: () => "ws://127.0.0.1:8765",
  };
});

const fillPush: OrderPush = {
  state: "filled",
  source: "paper",
  broker: "paper",
  order_id: "p-1",
  symbol: "AAPL",
  side: "buy",
  quantity: 4,
  filled_quantity: 4,
  avg_fill_price: 191.2,
  ts: "2026-06-09T12:00:01.000Z",
};

const baseRows = [
  {
    order_id: "p-1",
    broker: "paper",
    symbol: "AAPL",
    side: "buy",
    quantity: 4,
    price: null,
    type: "limit",
    tif: "day",
    status: "open",
    confirmed_open: true,
    created_at: "2026-06-09T10:00:00.000Z",
  },
];

beforeEach(() => {
  mockSnapshot.current = { status: "down", events: [], alpaca: null };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("order frame contract", () => {
  it("reads the hello frame with recent events and the Alpaca state", () => {
    const frame = parseOrderFrame({
      type: "hello",
      channel: "trading_orders",
      recent: [fillPush],
      alpaca: { state: "not_configured", reason: "keys missing" },
    });
    expect(frame).toEqual({
      kind: "hello",
      recent: [expect.objectContaining({ state: "filled", order_id: "p-1" })],
      alpaca: { state: "not_configured", reason: "keys missing", stream_url: undefined },
      binance: null,
    });
  });

  it("reads one pushed order event", () => {
    const frame = parseOrderFrame({
      type: "order",
      seq: 7,
      state: "accepted",
      order_id: "x",
    });
    expect(frame?.kind).toBe("order");
    if (frame?.kind === "order") expect(frame.event.seq).toBe(7);
  });

  it("drops frames that are not orders, and events without a state", () => {
    expect(parseOrderFrame("not json")).toBeNull();
    expect(parseOrderFrame({ type: "order" })).toBeNull();
    expect(parseOrderFrame({ type: "heartbeat" })).toBeNull();
    expect(parseOrderFrame(null)).toBeNull();
  });
});

describe("applyOrderPushes", () => {
  it("moves a polled open order to filled when the push arrives first", () => {
    const [row] = applyOrderPushes(baseRows, [fillPush]);
    expect(row.status).toBe("filled");
    expect(row.confirmed_open).toBe(false);
    expect(row.avg_fill_px).toBeCloseTo(191.2);
    expect(row.filled_qty).toBe(4);
    expect(row.pushed).toBe(true);
  });

  it("does not mutate the polled rows it was given", () => {
    applyOrderPushes(baseRows, [fillPush]);
    expect(baseRows[0].status).toBe("open");
  });

  it("adds an order the poll has not listed yet, at the top", () => {
    const newcomer: OrderPush = {
      ...fillPush,
      order_id: "p-2",
      state: "accepted",
      symbol: "MSFT",
    };
    const out = applyOrderPushes(baseRows, [newcomer]);
    expect(out[0].order_id).toBe("p-2");
    expect(out[0].confirmed_open).toBe(true);
    expect(out).toHaveLength(2);
  });

  it("keeps the latest pushed state for an order", () => {
    const out = applyOrderPushes(baseRows, [
      { ...fillPush, state: "accepted", avg_fill_price: null, filled_quantity: 0 },
      fillPush,
    ]);
    expect(out[0].status).toBe("filled");
  });

  it("ignores guard states that have no broker order row", () => {
    const out = applyOrderPushes(baseRows, [
      { state: "queued", order_id: "q-9", symbol: "TSLA" },
      { state: "rejected", order_id: undefined, symbol: "TSLA" },
      { state: "filled" }, // no id: nothing to merge into
    ]);
    expect(out).toEqual(baseRows);
  });

  it("does not let a push older than the poll override a poll-confirmed state", () => {
    const polledFilled = [{ ...baseRows[0], status: "filled", confirmed_open: false }];
    const pollAt = Date.parse("2026-06-09T12:00:05.000Z");
    // A replayed or late "accepted" event must not reopen an order the poll shows filled.
    const stale: OrderPush = {
      ...fillPush,
      state: "accepted",
      filled_quantity: 0,
      avg_fill_price: null,
      ts: "2026-06-09T12:00:02.000Z",
    };
    const [row] = applyOrderPushes(polledFilled, [stale], pollAt);
    expect(row.status).toBe("filled");
    expect(row.confirmed_open).toBe(false);
  });

  it("applies a push that is newer than the poll", () => {
    const pollAt = Date.parse("2026-06-09T12:00:05.000Z");
    const [row] = applyOrderPushes(
      baseRows,
      [{ ...fillPush, ts: "2026-06-09T12:00:06.000Z" }],
      pollAt,
    );
    expect(row.status).toBe("filled");
    expect(row.pushed).toBe(true);
  });

  it("returns the rows unchanged when nothing was pushed", () => {
    expect(applyOrderPushes(baseRows, [])).toBe(baseRows);
  });
});

describe("AIM update mode badge", () => {
  it("reads Live · pushed when the order socket is live", () => {
    mockSnapshot.current = { status: "live", events: [], alpaca: null };
    render(<AIMPane code="AIM" />);
    expect(screen.getByText("Live · pushed")).toBeTruthy();
    expect(screen.getAllByText(/live push/).length).toBeGreaterThan(0);
  });

  it("reads Polled with the interval when the socket is down", () => {
    mockSnapshot.current = { status: "down", events: [], alpaca: null };
    render(<AIMPane code="AIM" />);
    expect(screen.getByText("Polled · 15s")).toBeTruthy();
    expect(screen.getAllByText(/polled 15s/).length).toBeGreaterThan(0);
  });

  it("says Alpaca trade updates are off when the sidecar reports not_configured", () => {
    mockSnapshot.current = {
      status: "live",
      events: [],
      alpaca: { state: "not_configured" },
    };
    render(<AIMPane code="AIM" />);
    expect(screen.getByTestId("aim-alpaca-note").textContent).toMatch(/ALPACA_PAPER_KEY/);
  });

  it("does not show the Alpaca note while the socket is down", () => {
    mockSnapshot.current = {
      status: "down",
      events: [],
      alpaca: { state: "not_configured" },
    };
    render(<AIMPane code="AIM" />);
    expect(screen.queryByTestId("aim-alpaca-note")).toBeNull();
  });

  it("says Binance user-data updates are off when the sidecar reports not_configured", () => {
    mockSnapshot.current = {
      status: "live",
      events: [],
      alpaca: { state: "configured" },
      binance: { state: "not_configured" },
    };
    render(<AIMPane code="AIM" />);
    const note = screen.getByTestId("aim-alpaca-note").textContent ?? "";
    expect(note).toMatch(/BINANCE_API_KEY/);
    expect(note).not.toMatch(/ALPACA_PAPER_KEY/);
  });

  it("names both brokers when neither stream has keys", () => {
    mockSnapshot.current = {
      status: "live",
      events: [],
      alpaca: { state: "not_configured" },
      binance: { state: "not_configured" },
    };
    render(<AIMPane code="AIM" />);
    const note = screen.getByTestId("aim-alpaca-note").textContent ?? "";
    expect(note).toMatch(/ALPACA_PAPER_KEY/);
    expect(note).toMatch(/BINANCE_API_KEY/);
  });

  it("parses the binance status from the hello frame", () => {
    const frame = parseOrderFrame({
      type: "hello",
      recent: [],
      alpaca: { state: "not_configured" },
      binance: { state: "not_configured", reason: "keys missing" },
    });
    expect(frame).toMatchObject({
      kind: "hello",
      binance: { state: "not_configured", reason: "keys missing" },
    });
    const legacy = parseOrderFrame({ type: "hello", recent: [] });
    expect(legacy).toMatchObject({ kind: "hello", binance: null });
  });
});

describe("useOrderStream", () => {
  class FakeSocket {
    static instances: FakeSocket[] = [];
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onclose: (() => void) | null = null;
    url: string;
    protocols: string[] | undefined;
    closed = false;
    constructor(url: string, protocols?: string[]) {
      this.url = url;
      this.protocols = protocols;
      FakeSocket.instances.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket as unknown as typeof WebSocket);
  });

  it("opens the order socket with the sidecar token and turns live on hello", async () => {
    vi.mocked(loadSidecarAuthToken).mockResolvedValueOnce("tok");
    // The real hook is exercised here: the module mock above passes through
    // everything except the snapshot, so import the actual implementation.
    const actual =
      await vi.importActual<typeof import("@/lib/order-stream")>("@/lib/order-stream");
    const { result, unmount } = renderHook(() => actual.useOrderStream(true));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.instances[0].url).toBe("ws://127.0.0.1:8765/ws/trading/orders");
    expect(FakeSocket.instances[0].protocols).toEqual(["showme.token.tok"]);
    expect(result.current.status).toBe("connecting");

    act(() => {
      FakeSocket.instances[0].onmessage?.({
        data: JSON.stringify({
          type: "hello",
          recent: [],
          alpaca: { state: "not_configured" },
        }),
      } as MessageEvent);
    });
    expect(result.current.status).toBe("live");
    expect(result.current.alpaca?.state).toBe("not_configured");

    act(() => {
      FakeSocket.instances[0].onmessage?.({
        data: JSON.stringify({ ...fillPush, type: "order" }),
      } as MessageEvent);
    });
    expect(result.current.events).toHaveLength(1);
    expect(result.current.events[0].state).toBe("filled");

    unmount();
    expect(FakeSocket.instances[0].closed).toBe(true);
  });

  it("reports down when the socket closes, so polling carries the pane", async () => {
    const actual =
      await vi.importActual<typeof import("@/lib/order-stream")>("@/lib/order-stream");
    const { result, unmount } = renderHook(() => actual.useOrderStream(true));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      FakeSocket.instances[0].onmessage?.({
        data: JSON.stringify({ type: "hello", recent: [] }),
      } as MessageEvent);
    });
    expect(result.current.status).toBe("live");
    act(() => {
      FakeSocket.instances[0].onclose?.();
    });
    expect(result.current.status).toBe("down");
    unmount();
  });
});
