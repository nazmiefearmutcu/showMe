import { beforeEach, describe, expect, it } from "vitest";
import {
  deriveInspectorState,
  filterTopicRows,
  quoteTopic,
  recordTopicPublish,
  recordTopicTransport,
  resetDataHubInspector,
  setTopicSubscribers,
  snapshotDataHub,
  sortTopicRows,
  type TopicRow,
} from "./datahub-inspector";

beforeEach(() => {
  resetDataHubInspector();
});

function row(partial: Partial<TopicRow> & { topic: string }): TopicRow {
  return {
    subscribers: 0,
    publishes: 0,
    lastPublishAt: null,
    lastRefreshAt: null,
    transport: null,
    errors: 0,
    lastError: null,
    state: "idle",
    ...partial,
  };
}

describe("quoteTopic", () => {
  it("upper-cases and trims the symbol so every caller shares one row", () => {
    expect(quoteTopic(" msft ")).toBe("quote:MSFT");
    expect(quoteTopic("BTC-USD")).toBe("quote:BTC-USD");
  });
});

describe("registry counters", () => {
  it("counts publishes and keeps the last publish time", () => {
    const topic = quoteTopic("AAPL");
    recordTopicPublish(topic, 1_000);
    recordTopicPublish(topic, 2_500);
    const [r] = snapshotDataHub();
    expect(r?.topic).toBe("quote:AAPL");
    expect(r?.publishes).toBe(2);
    expect(r?.lastPublishAt).toBe(2_500);
  });

  it("counts transport errors and keeps the last message and its time", () => {
    const topic = quoteTopic("AAPL");
    recordTopicTransport(topic, "error", "protocol error: unparsable frame", 1_000);
    recordTopicTransport(topic, "reconnecting", undefined, 1_200);
    recordTopicTransport(topic, "error", "", 3_000);
    const [r] = snapshotDataHub();
    expect(r?.errors).toBe(2);
    expect(r?.lastError).toEqual({ message: "error", at: 3_000 });
    expect(r?.lastRefreshAt).toBe(3_000);
  });

  it("keeps subscriber counts absolute, never negative", () => {
    const topic = quoteTopic("AAPL");
    setTopicSubscribers(topic, 3);
    setTopicSubscribers(topic, -2);
    expect(snapshotDataHub()[0]?.subscribers).toBe(0);
  });

  it("does not invent a row for a topic nobody has touched", () => {
    expect(snapshotDataHub()).toEqual([]);
  });
});

describe("deriveInspectorState", () => {
  it("maps transport and subscribers to the four display states", () => {
    expect(deriveInspectorState({ subscribers: 1, transport: "live" })).toBe("push");
    expect(deriveInspectorState({ subscribers: 1, transport: "connecting" })).toBe(
      "in-flight",
    );
    expect(deriveInspectorState({ subscribers: 1, transport: "reconnecting" })).toBe(
      "in-flight",
    );
    expect(deriveInspectorState({ subscribers: 1, transport: "error" })).toBe("error");
    expect(deriveInspectorState({ subscribers: 0, transport: "live" })).toBe("idle");
    expect(deriveInspectorState({ subscribers: 1, transport: "stale" })).toBe("idle");
  });

  it("reports an error even with no subscribers left, so history is not hidden", () => {
    expect(deriveInspectorState({ subscribers: 0, transport: "error" })).toBe("error");
  });
});

describe("filterTopicRows", () => {
  const rows = [row({ topic: "quote:AAPL" }), row({ topic: "quote:MSFT" })];

  it("matches a substring case-insensitively and keeps everything for an empty query", () => {
    expect(filterTopicRows(rows, "msf").map((r) => r.topic)).toEqual(["quote:MSFT"]);
    expect(filterTopicRows(rows, "  ").length).toBe(2);
    expect(filterTopicRows(rows, "zzz")).toEqual([]);
  });
});

describe("sortTopicRows", () => {
  const rows = [
    row({ topic: "quote:A", publishes: 5, lastPublishAt: null }),
    row({ topic: "quote:B", publishes: 12, lastPublishAt: 900 }),
    row({ topic: "quote:C", publishes: 0, lastPublishAt: 100 }),
  ];

  it("sorts numerically in both directions", () => {
    expect(sortTopicRows(rows, "publishes", "desc").map((r) => r.topic)).toEqual([
      "quote:B",
      "quote:A",
      "quote:C",
    ]);
    expect(sortTopicRows(rows, "publishes", "asc").map((r) => r.topic)).toEqual([
      "quote:C",
      "quote:A",
      "quote:B",
    ]);
  });

  it("puts null values last in both directions, never as the lowest", () => {
    expect(sortTopicRows(rows, "lastPublishAt", "asc").map((r) => r.topic)).toEqual([
      "quote:C",
      "quote:B",
      "quote:A",
    ]);
    expect(sortTopicRows(rows, "lastPublishAt", "desc").map((r) => r.topic)).toEqual([
      "quote:B",
      "quote:C",
      "quote:A",
    ]);
  });
});
