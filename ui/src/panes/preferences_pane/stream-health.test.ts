import { describe, expect, it } from "vitest";
import {
  STREAM_RECENT_ERROR_MS,
  streamAgeText,
  streamTopicTier,
  webSocketTopicState,
} from "./stream-health";

describe("streamTopicTier (PaneHealth tiers)", () => {
  it("is live only for a live channel with a fresh tick and no recorded error", () => {
    expect(
      streamTopicTier({ status: "live", last_tick_age_ms: 800, last_error: null }),
    ).toBe("live");
  });

  it("is stale when the backend has marked the channel stale", () => {
    expect(streamTopicTier({ status: "stale", last_tick_age_ms: 60_000 })).toBe("stale");
  });

  it("is degraded when reconnecting, in error, or of unknown status", () => {
    expect(streamTopicTier({ status: "reconnecting", last_tick_age_ms: 90_000 })).toBe(
      "degraded",
    );
    expect(streamTopicTier({ status: "error" })).toBe("degraded");
    expect(streamTopicTier({ status: null })).toBe("degraded");
  });

  it("is degraded when live but the tick age is unknown, never assumed healthy", () => {
    expect(streamTopicTier({ status: "live", last_tick_age_ms: null })).toBe("degraded");
  });

  it("is degraded when live with a last error on record (for example dropped ticks)", () => {
    expect(
      streamTopicTier({
        status: "live",
        last_tick_age_ms: 100,
        last_error: "dropped_count=3",
        last_error_age_ms: 2_000,
      }),
    ).toBe("degraded");
  });

  it("returns to live once the last error is older than the recent-error window", () => {
    expect(
      streamTopicTier({
        status: "live",
        last_tick_age_ms: 100,
        last_error: "boom",
        last_error_age_ms: STREAM_RECENT_ERROR_MS + 1,
      }),
    ).toBe("live");
  });

  it("treats an error with an unknown age as recent rather than healthy", () => {
    expect(
      streamTopicTier({ status: "live", last_tick_age_ms: 100, last_error: "boom", last_error_age_ms: null }),
    ).toBe("degraded");
  });
});

describe("streamAgeText", () => {
  it("says never when the backend has no tick yet", () => {
    expect(streamAgeText(null)).toBe("never");
    expect(streamAgeText(undefined)).toBe("never");
  });

  it("formats seconds, minutes and hours", () => {
    expect(streamAgeText(400)).toBe("<1s ago");
    expect(streamAgeText(12_000)).toBe("12s ago");
    expect(streamAgeText(90_000)).toBe("1m ago");
    expect(streamAgeText(7_200_000)).toBe("2h ago");
  });
});

describe("webSocketTopicState", () => {
  it("is live with open connections and no recorded error", () => {
    expect(webSocketTopicState({ subscribers: 2, error_count: 0 })).toBe("live");
  });
  it("is idle for an unused endpoint with no error (not a failure)", () => {
    expect(webSocketTopicState({ subscribers: 0, error_count: 0 })).toBe("idle");
  });
  it("is stale when errors were recorded and nobody is connected", () => {
    expect(webSocketTopicState({ subscribers: 0, error_count: 3 })).toBe("stale");
  });
  it("is degraded when errors were recorded but connections are open", () => {
    expect(webSocketTopicState({ subscribers: 1, error_count: 1 })).toBe("degraded");
  });
  it("is degraded, never live, when the connection count is missing", () => {
    expect(webSocketTopicState({ subscribers: null })).toBe("degraded");
  });
});

describe("webSocketTopicState recent-error window", () => {
  it("is idle when the only error is older than the recent window and nobody is connected", () => {
    expect(
      webSocketTopicState({ subscribers: 0, error_count: 2, last_error_age_ms: 10 * 60 * 1000 }),
    ).toBe("idle");
  });
  it("is stale when the error is inside the window and nobody is connected", () => {
    expect(
      webSocketTopicState({ subscribers: 0, error_count: 2, last_error_age_ms: 60_000 }),
    ).toBe("stale");
  });
  it("is live with connections open when the error is older than the window", () => {
    expect(
      webSocketTopicState({ subscribers: 2, error_count: 2, last_error_age_ms: 10 * 60 * 1000 }),
    ).toBe("live");
  });
});
