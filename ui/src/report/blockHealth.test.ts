import { describe, expect, it } from "vitest";
import { PANE_STALE_AFTER_MS } from "@/lib/pane-contract-store";
import { blockHealth } from "./blockHealth";

const NOW = Date.parse("2026-11-29T10:00:00.000Z");

describe("blockHealth", () => {
  it("is LIVE for a successful source stamped inside the freshness window", () => {
    const h = blockHealth(new Date(NOW - 30_000).toISOString(), true, NOW);
    expect(h.tier).toBe("live");
    expect(h.stale).toBe(false);
    expect(h.age).toBe("30s");
    expect(h.summary).toBe("Data LIVE · as of 30s ago");
  });

  it("is STALE past the window and says the value is not current", () => {
    const h = blockHealth(
      new Date(NOW - PANE_STALE_AFTER_MS - 60_000).toISOString(),
      true,
      NOW,
    );
    expect(h.tier).toBe("stale");
    expect(h.stale).toBe(true);
    expect(h.summary).toContain("not current");
  });

  it("is DEGRADED when the latest request failed but an older value is kept", () => {
    const h = blockHealth(new Date(NOW - 10_000).toISOString(), false, NOW);
    expect(h.tier).toBe("degraded");
    expect(h.stale).toBe(false);
  });

  it("is DEGRADED with no age when the source gave no as-of time", () => {
    for (const asOf of [null, undefined, "not a date"]) {
      const h = blockHealth(asOf, true, NOW);
      expect(h.tier).toBe("degraded");
      expect(h.age).toBeNull();
      expect(h.stale).toBe(false);
    }
  });

  it("treats the freshness boundary as still fresh and one millisecond past as stale", () => {
    expect(
      blockHealth(new Date(NOW - PANE_STALE_AFTER_MS).toISOString(), true, NOW).stale,
    ).toBe(false);
    expect(
      blockHealth(new Date(NOW - PANE_STALE_AFTER_MS - 1000).toISOString(), true, NOW)
        .stale,
    ).toBe(true);
  });

  it("is DEGRADED, not STALE, for a date-only as-of that the freshness window cannot judge", () => {
    // A filing date is midnight UTC, far past the five-minute window: it must not read "not current".
    const h = blockHealth("2026-11-29", true, NOW);
    expect(h.tier).toBe("degraded");
    expect(h.stale).toBe(false);
    expect(h.age).toBeNull();
    expect(h.summary).toContain("is a date only");
  });

  it("never reports a future stamp as older than zero", () => {
    const h = blockHealth(new Date(NOW + 60_000).toISOString(), true, NOW);
    expect(h.age).toBe("<1s");
    expect(h.tier).toBe("live");
  });
});
