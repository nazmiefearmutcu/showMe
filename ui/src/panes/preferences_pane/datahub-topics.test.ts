import { describe, expect, it } from "vitest";
import type { TopicRow } from "@/lib/datahub-inspector";
import type { StreamChannelStats, WebSocketTopicStats } from "@/lib/sidecar";
import {
  buildDataHubRows,
  filterDataHubRows,
  sortDataHubRows,
  type DataHubTopicRow,
} from "./datahub-topics";

const NOW = 1_800_000_000_000;

function clientTopic(overrides: Partial<TopicRow> & { topic: string }): TopicRow {
  return {
    subscribers: 1,
    publishes: 0,
    lastPublishAt: null,
    lastRefreshAt: null,
    transport: null,
    errors: 0,
    lastError: null,
    state: "idle",
    ...overrides,
  };
}

function channel(
  overrides: Partial<StreamChannelStats> & { symbol: string },
): StreamChannelStats {
  return { subscribers: 1, last_price: null, source: null, ...overrides };
}

function ws(
  overrides: Partial<WebSocketTopicStats> & { topic: string },
): WebSocketTopicStats {
  return { subscribers: 0, publish_count: 0, ...overrides };
}

function byId(rows: DataHubTopicRow[], id: string): DataHubTopicRow {
  const row = rows.find((r) => r.id === id);
  if (!row) throw new Error(`no row ${id}`);
  return row;
}

describe("buildDataHubRows", () => {
  it("keeps the client, stream and websocket origin of every row", () => {
    const rows = buildDataHubRows(
      [
        clientTopic({
          topic: "quote:AAPL",
          subscribers: 2,
          state: "push",
          transport: "live",
        }),
      ],
      {
        channels: [channel({ symbol: "BTCUSDT", status: "live", publish_count: 10 })],
        websocket: [ws({ topic: "/ws/quote", subscribers: 1 })],
      },
      NOW,
    );
    expect(rows.map((r) => r.origin)).toEqual(["client", "stream", "websocket"]);
    expect(rows.map((r) => r.id)).toEqual([
      "client:quote:AAPL",
      "stream:BTCUSDT",
      "websocket:/ws/quote",
    ]);
  });

  it("derives client ages from the window clock and keeps never-happened as null", () => {
    const rows = buildDataHubRows(
      [
        clientTopic({
          topic: "quote:AAPL",
          lastPublishAt: NOW - 4_000,
          lastRefreshAt: NOW - 9_000,
        }),
        clientTopic({ topic: "quote:MSFT" }),
      ],
      null,
      NOW,
    );
    expect(byId(rows, "client:quote:AAPL").lastPublishAgeMs).toBe(4_000);
    expect(byId(rows, "client:quote:AAPL").lastRefreshAgeMs).toBe(9_000);
    expect(byId(rows, "client:quote:MSFT").lastPublishAgeMs).toBeNull();
    expect(byId(rows, "client:quote:MSFT").lastRefreshAgeMs).toBeNull();
  });

  it("maps client states to the PUSH, IN-FLIGHT, ERROR and IDLE labels", () => {
    const rows = buildDataHubRows(
      [
        clientTopic({ topic: "a", state: "push" }),
        clientTopic({ topic: "b", state: "in-flight" }),
        clientTopic({
          topic: "c",
          state: "error",
          lastError: { message: "x", at: NOW - 1 },
        }),
        clientTopic({ topic: "d", state: "idle" }),
      ],
      null,
      NOW,
    );
    expect(rows.map((r) => r.stateLabel)).toEqual(["PUSH", "IN-FLIGHT", "ERROR", "IDLE"]);
    expect(rows.map((r) => r.stateTone)).toEqual(["positive", "warn", "negative", "muted"]);
  });

  it("shows the backend last refresh age for a stream channel and a gap when it is absent", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [
          channel({ symbol: "BTCUSDT", last_refresh_age_ms: 4_000, last_tick_age_ms: 900 }),
          channel({ symbol: "ADAUSDT", last_refresh_age_ms: null }),
          channel({ symbol: "DOGEUSDT" }),
        ],
        websocket: [],
      },
      NOW,
    );
    expect(byId(rows, "stream:BTCUSDT").lastRefreshAgeMs).toBe(4_000);
    expect(byId(rows, "stream:BTCUSDT").lastPublishAgeMs).toBe(900);
    expect(byId(rows, "stream:ADAUSDT").lastRefreshAgeMs).toBeNull();
    expect(byId(rows, "stream:DOGEUSDT").lastRefreshAgeMs).toBeNull();
  });

  it("reports stream channel gaps as null, never as zero, and marks status error", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [
          channel({ symbol: "SOLUSDT" }),
          channel({
            symbol: "ETHUSDT",
            status: "error",
            error_count: 3,
            last_error: "socket reset by peer",
            last_error_age_ms: 2_000,
            last_tick_age_ms: 90_000,
            source: "binance",
            last_price: 3000,
          }),
        ],
        websocket: [],
      },
      NOW,
    );
    const sol = byId(rows, "stream:SOLUSDT");
    expect(sol.publishes).toBeNull();
    expect(sol.errors).toBeNull();
    expect(sol.lastPublishAgeMs).toBeNull();
    expect(sol.lastRefreshAgeMs).toBeNull();
    const eth = byId(rows, "stream:ETHUSDT");
    expect(eth.stateLabel).toBe("ERROR");
    expect(eth.lastErrorAgeMs).toBe(2_000);
    expect(eth.detail).toBe("binance · last 3000");
  });

  it("uses the stream tier labels for a live channel and IDLE for an idle one", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [
          channel({ symbol: "BTCUSDT", status: "live", last_tick_age_ms: 500 }),
          channel({ symbol: "XRPUSDT", status: "idle" }),
        ],
        websocket: [],
      },
      NOW,
    );
    expect(byId(rows, "stream:BTCUSDT").stateLabel).toBe("LIVE");
    expect(byId(rows, "stream:XRPUSDT").stateLabel).toBe("IDLE");
  });

  it("carries websocket refresh and error ages and derives the endpoint state", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [],
        websocket: [
          ws({
            topic: "/ws/market-map",
            subscribers: 0,
            error_count: 2,
            last_error: "rejected",
            last_error_age_ms: 7_000,
            last_refresh_age_ms: 7_000,
          }),
          ws({
            topic: "/ws/quote",
            subscribers: 3,
            publish_count: 12,
            last_refresh_age_ms: 1_000,
          }),
        ],
      },
      NOW,
    );
    const mm = byId(rows, "websocket:/ws/market-map");
    expect(mm.stateLabel).toBe("STALE");
    expect(mm.lastErrorAgeMs).toBe(7_000);
    expect(mm.lastRefreshAgeMs).toBe(7_000);
    const quote = byId(rows, "websocket:/ws/quote");
    expect(quote.stateLabel).toBe("LIVE");
    expect(quote.publishes).toBe(12);
    expect(quote.lastErrorAgeMs).toBeNull();
  });

  it("leaves websocket rows out when the backend does not report endpoints", () => {
    const rows = buildDataHubRows([], { channels: [], websocket: undefined }, NOW);
    expect(rows).toEqual([]);
  });
});

describe("filterDataHubRows", () => {
  const rows = buildDataHubRows(
    [clientTopic({ topic: "quote:AAPL" })],
    {
      channels: [channel({ symbol: "BTCUSDT" })],
      websocket: [ws({ topic: "/ws/quote" })],
    },
    NOW,
  );

  it("matches a substring of the topic name case-insensitively across origins", () => {
    expect(filterDataHubRows(rows, "QUOTE").map((r) => r.topic)).toEqual([
      "quote:AAPL",
      "/ws/quote",
    ]);
    expect(filterDataHubRows(rows, "btc").map((r) => r.topic)).toEqual(["BTCUSDT"]);
  });

  it("keeps every row for an empty or blank query", () => {
    expect(filterDataHubRows(rows, "   ")).toHaveLength(3);
  });
});

describe("sortDataHubRows", () => {
  const rows = buildDataHubRows(
    [],
    {
      channels: [
        channel({ symbol: "A", publish_count: 5, last_tick_age_ms: 3_000, error_count: 1 }),
        channel({
          symbol: "B",
          publish_count: null,
          last_tick_age_ms: null,
          error_count: null,
        }),
        channel({ symbol: "C", publish_count: 9, last_tick_age_ms: 100, error_count: 0 }),
      ],
      websocket: undefined,
    },
    NOW,
  );

  it("sorts numerically, high first for descending", () => {
    expect(sortDataHubRows(rows, "publishes", "desc").map((r) => r.topic)).toEqual([
      "C",
      "A",
      "B",
    ]);
  });

  it("sorts ascending by age so the most recent publish comes first", () => {
    expect(sortDataHubRows(rows, "lastPublishAgeMs", "asc").map((r) => r.topic)).toEqual([
      "C",
      "A",
      "B",
    ]);
  });

  it("keeps null values last in both directions", () => {
    expect(sortDataHubRows(rows, "errors", "asc").map((r) => r.topic)).toEqual([
      "C",
      "A",
      "B",
    ]);
    expect(sortDataHubRows(rows, "errors", "desc").map((r) => r.topic)).toEqual([
      "A",
      "C",
      "B",
    ]);
  });
});

describe("backend poll time and recent-error window", () => {
  it("advances every backend age by the time elapsed since the poll that measured it", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [
          channel({
            symbol: "BTCUSDT",
            status: "live",
            last_tick_age_ms: 800,
            last_refresh_age_ms: 500,
          }),
        ],
        websocket: [ws({ topic: "/ws/quote", subscribers: 1, last_publish_age_ms: 2_000 })],
        fetchedAtMs: NOW - 10_000,
      },
      NOW,
    );
    const stream = byId(rows, "stream:BTCUSDT");
    expect(stream.lastPublishAgeMs).toBe(10_800);
    expect(stream.lastRefreshAgeMs).toBe(10_500);
    expect(byId(rows, "websocket:/ws/quote").lastPublishAgeMs).toBe(12_000);
  });

  it("keeps gaps as gaps when the poll time moves the other ages", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [channel({ symbol: "ETHUSDT", status: "live", last_tick_age_ms: null })],
        websocket: undefined,
        fetchedAtMs: NOW - 10_000,
      },
      NOW,
    );
    const row = byId(rows, "stream:ETHUSDT");
    expect(row.lastPublishAgeMs).toBeNull();
    expect(row.lastRefreshAgeMs).toBeNull();
    expect(row.stateLabel).toBe("DEGRADED");
  });

  it("uses the reported ages as they are when no poll time is given", () => {
    const rows = buildDataHubRows(
      [],
      { channels: [channel({ symbol: "SOLUSDT", status: "live", last_tick_age_ms: 800 })], websocket: undefined },
      NOW,
    );
    expect(byId(rows, "stream:SOLUSDT").lastPublishAgeMs).toBe(800);
  });

  it("keeps a live channel live when its only error is older than the recent window", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [
          channel({
            symbol: "XRPUSDT",
            status: "live",
            last_tick_age_ms: 800,
            last_error: "slow consumer",
            last_error_age_ms: 6 * 60 * 1000,
          }),
        ],
        websocket: undefined,
        fetchedAtMs: NOW,
      },
      NOW,
    );
    expect(byId(rows, "stream:XRPUSDT").stateLabel).toBe("LIVE");
    expect(byId(rows, "stream:XRPUSDT").lastErrorAgeMs).toBe(360_000);
  });

  it("marks a live channel degraded when its error happened inside the window at poll time", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [
          channel({
            symbol: "XRPUSDT",
            status: "live",
            last_tick_age_ms: 800,
            last_error: "slow consumer",
            last_error_age_ms: 60_000,
          }),
        ],
        websocket: undefined,
        fetchedAtMs: NOW - 30_000,
      },
      NOW,
    );
    expect(byId(rows, "stream:XRPUSDT").stateLabel).toBe("DEGRADED");
    expect(byId(rows, "stream:XRPUSDT").lastErrorAgeMs).toBe(90_000);
  });

  it("does not keep an unused websocket endpoint STALE after its error went quiet", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [],
        websocket: [
          ws({
            topic: "/ws/market-map",
            subscribers: 0,
            error_count: 2,
            last_error: "rejected",
            last_error_age_ms: 10 * 60 * 1000,
          }),
        ],
      },
      NOW,
    );
    expect(byId(rows, "websocket:/ws/market-map").stateLabel).toBe("IDLE");
  });

  it("moves a websocket error out of the recent window while the poll ages", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [],
        websocket: [
          ws({
            topic: "/ws/market-map",
            subscribers: 0,
            error_count: 1,
            last_error: "rejected",
            last_error_age_ms: 240_000,
          }),
        ],
        fetchedAtMs: NOW - 120_000,
      },
      NOW,
    );
    expect(byId(rows, "websocket:/ws/market-map").stateLabel).toBe("IDLE");
  });
  it("lists the order-state socket and the flowmap sidecar as websocket rows with gaps before traffic", () => {
    const rows = buildDataHubRows(
      [],
      {
        channels: [],
        websocket: [
          ws({
            topic: "/ws/trading/orders",
            subscribers: 1,
            publish_count: 4,
            last_publish_age_ms: 900,
            last_refresh_age_ms: 5_000,
          }),
          ws({ topic: "/ws/flowmap", subscribers: 0, publish_count: 0 }),
        ],
      },
      NOW,
    );
    const orders = byId(rows, "websocket:/ws/trading/orders");
    expect(orders.origin).toBe("websocket");
    expect(orders.stateLabel).toBe("LIVE");
    expect(orders.publishes).toBe(4);
    expect(orders.lastPublishAgeMs).toBe(900);
    const flowmap = byId(rows, "websocket:/ws/flowmap");
    expect(flowmap.stateLabel).toBe("IDLE");
    expect(flowmap.lastPublishAgeMs).toBeNull();
    expect(flowmap.lastRefreshAgeMs).toBeNull();
  });
});
