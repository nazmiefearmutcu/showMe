/**
 * Monitor mapping: which pane rows the server checks, the rules it receives, and
 * the grammar the form validates against. Pure functions; the sync client is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sidecarMock = vi.hoisted(() => vi.fn());
vi.mock("./sidecar", () => ({ sidecarFetch: sidecarMock }));

import type { AlertRow } from "./alerts";
import {
  monitorCondition,
  isPaneOnly,
  monitorRules,
  syncAlertMonitors,
} from "./alert-monitors";
import {
  DEFAULT_MONITOR_INTERVAL_SECONDS,
  monitorIntervalProblem,
  parseAlertCondition,
} from "./alert-condition";

const BASE: AlertRow = {
  id: "a-1",
  symbol: "AAPL",
  field: "price",
  direction: "above",
  threshold: 200,
  created_at: "2026-11-28T09:00:00.000Z",
  fired_count: 0,
  active: true,
};

beforeEach(() => sidecarMock.mockReset());
afterEach(() => vi.clearAllMocks());

describe("parseAlertCondition", () => {
  it("accepts the three forms and returns their parts", () => {
    expect(parseAlertCondition("AAPL.price > 200")).toMatchObject({
      ok: true,
      parsed: { kind: "quote", symbol: "AAPL", field: "price", op: ">", value: 200 },
    });
    expect(parseAlertCondition("NEWS(aapl).importance >= 70")).toMatchObject({
      ok: true,
      parsed: { kind: "news", symbol: "AAPL", value: 70 },
    });
    expect(parseAlertCondition("btc.RSI(1h, 21) < 30")).toMatchObject({
      ok: true,
      parsed: {
        kind: "rsi",
        symbol: "BTC",
        timeframe: "1h",
        period: 21,
        op: "<",
        value: 30,
      },
    });
  });

  it("defaults the RSI period to 14", () => {
    const res = parseAlertCondition("BTC.RSI(1h) < 30");
    expect(res.ok && res.parsed.kind === "rsi" && res.parsed.period).toBe(14);
  });

  it("explains each refusal", () => {
    expect(parseAlertCondition("")).toMatchObject({ ok: false });
    expect(parseAlertCondition("BTC.RSI(4h) < 30")).toEqual({
      ok: false,
      reason: "Unsupported timeframe 4h. Use 5m, 15m, 30m, 1h or 1d.",
    });
    expect(parseAlertCondition("BTC.RSI(1h, 1) < 30")).toEqual({
      ok: false,
      reason: "RSI period must be 2 to 100.",
    });
    expect(parseAlertCondition("AAPL.colour > 3")).toEqual({
      ok: false,
      reason: "Unknown field colour. Use price, bid, ask, volume or change_pct.",
    });
    expect(parseAlertCondition("BTC.MACD(1h) > 0")).toMatchObject({ ok: false });
  });

  it("refuses intervals below the 30 second minimum rather than raising them", () => {
    expect(monitorIntervalProblem(29)).toBe("Interval must be at least 30 seconds.");
    expect(monitorIntervalProblem(30)).toBeNull();
    expect(monitorIntervalProblem(30.5)).toMatch(/whole number/);
    expect(DEFAULT_MONITOR_INTERVAL_SECONDS).toBeGreaterThanOrEqual(30);
  });
});

describe("monitor mapping", () => {
  it("keeps price levels with the pane so a price alert never fires from both sides", () => {
    expect(monitorCondition(BASE)).toBeNull();
    expect(monitorCondition({ ...BASE, direction: "below", threshold: 150 })).toBeNull();
    expect(monitorCondition({ ...BASE, field: "change_pct", threshold: -2.5 })).toBeNull();
    expect(isPaneOnly(BASE)).toBe(true);
  });

  it("leaves cross alerts with the pane", () => {
    expect(monitorCondition({ ...BASE, direction: "cross_up" })).toBeNull();
    expect(isPaneOnly({ ...BASE, direction: "cross_down" })).toBe(true);
  });

  it("uses an indicator row's own condition", () => {
    const row: AlertRow = {
      ...BASE,
      symbol: "BTC",
      direction: "below",
      threshold: 30,
      condition: " BTC.RSI(1h) < 30 ",
    };
    expect(monitorCondition(row)).toBe("BTC.RSI(1h) < 30");
    expect(isPaneOnly(row)).toBe(false);
  });

  it("refuses to sync an indicator condition that does not parse", () => {
    const row: AlertRow = { ...BASE, condition: "BTC.RSI(9h) < 30" };
    expect(monitorCondition(row)).toBeNull();
  });

  it("builds the rule list with cooldown in seconds and keeps inactive rules disabled", () => {
    const indicator = { ...BASE, symbol: "AAPL", condition: "AAPL.RSI(1h) > 70" };
    const rules = monitorRules([
      { ...indicator, cooldown_minutes: 10, interval_seconds: 120 },
      { ...indicator, id: "b", active: false },
      { ...BASE, id: "c" },
      { ...BASE, id: "d", direction: "cross_up" },
    ]);
    expect(rules).toEqual([
      {
        id: "a-1",
        condition: "AAPL.RSI(1h) > 70",
        interval_seconds: 120,
        cooldown_seconds: 600,
        active: true,
        note: null,
      },
      {
        id: "b",
        condition: "AAPL.RSI(1h) > 70",
        interval_seconds: DEFAULT_MONITOR_INTERVAL_SECONDS,
        cooldown_seconds: 300,
        active: false,
        note: null,
      },
    ]);
  });
});

describe("syncAlertMonitors", () => {
  it("sends the rules as a PUT to the monitor route", async () => {
    sidecarMock.mockResolvedValueOnce({ synced: 1 });
    const rules = monitorRules([BASE]);
    await syncAlertMonitors(rules);
    expect(sidecarMock).toHaveBeenCalledWith("/api/alerts/monitors", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rules }),
    });
  });

  it("lets a transport failure reach the caller", async () => {
    sidecarMock.mockRejectedValueOnce(new Error("offline"));
    await expect(syncAlertMonitors([])).rejects.toThrow("offline");
  });
});
