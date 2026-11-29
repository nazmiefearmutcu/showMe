import { describe, expect, it } from "vitest";
import {
  alertCooldownMs,
  DEFAULT_ALERT_COOLDOWN_MINUTES,
  isValidCooldownMinutes,
  type AlertRow,
} from "@/lib/alerts";
import { isInFireCooldown } from "./ALRT";

const MINUTE = 60_000;

function row(extra: Partial<AlertRow> = {}): AlertRow {
  return {
    id: "a-1",
    symbol: "AAPL",
    field: "price",
    direction: "above",
    threshold: 200,
    created_at: "2026-11-28T10:00:00.000Z",
    fired_count: 0,
    active: true,
    ...extra,
  };
}

describe("alert cooldown setting", () => {
  it("keeps the 5 minute default for rows saved before the setting existed", () => {
    expect(DEFAULT_ALERT_COOLDOWN_MINUTES).toBe(5);
    expect(alertCooldownMs(row())).toBe(5 * MINUTE);
  });

  it("uses the per-row minutes when they are valid", () => {
    expect(alertCooldownMs(row({ cooldown_minutes: 15 }))).toBe(15 * MINUTE);
    expect(alertCooldownMs(row({ cooldown_minutes: 1 }))).toBe(MINUTE);
    expect(alertCooldownMs(row({ cooldown_minutes: 1440 }))).toBe(1440 * MINUTE);
  });

  it("falls back to the default instead of disabling the gate for bad values", () => {
    expect(alertCooldownMs(row({ cooldown_minutes: 0 }))).toBe(5 * MINUTE);
    expect(alertCooldownMs(row({ cooldown_minutes: -3 }))).toBe(5 * MINUTE);
    expect(alertCooldownMs(row({ cooldown_minutes: 2.5 }))).toBe(5 * MINUTE);
    expect(alertCooldownMs(row({ cooldown_minutes: 1441 }))).toBe(5 * MINUTE);
    expect(alertCooldownMs(row({ cooldown_minutes: Number.NaN }))).toBe(5 * MINUTE);
  });

  it("accepts only whole minutes from 1 to 1440", () => {
    expect(isValidCooldownMinutes(1)).toBe(true);
    expect(isValidCooldownMinutes(1440)).toBe(true);
    expect(isValidCooldownMinutes(0)).toBe(false);
    expect(isValidCooldownMinutes(1441)).toBe(false);
    expect(isValidCooldownMinutes(10.5)).toBe(false);
  });
});

describe("isInFireCooldown with a configurable window", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");

  it("honours a longer window than the default", () => {
    const fired = new Date(now - 10 * MINUTE).toISOString();
    expect(isInFireCooldown(fired, undefined, now)).toBe(false);
    expect(isInFireCooldown(fired, undefined, now, 15 * MINUTE)).toBe(true);
  });

  it("releases exactly when the configured window has elapsed", () => {
    const fired = new Date(now - 15 * MINUTE).toISOString();
    expect(isInFireCooldown(fired, undefined, now, 15 * MINUTE)).toBe(false);
    expect(isInFireCooldown(fired, undefined, now, 16 * MINUTE)).toBe(true);
  });

  it("still gates on an in-flight fire under a custom window", () => {
    expect(isInFireCooldown(null, now - 2 * MINUTE, now, 3 * MINUTE)).toBe(true);
    expect(isInFireCooldown(null, now - 4 * MINUTE, now, 3 * MINUTE)).toBe(false);
  });
});
