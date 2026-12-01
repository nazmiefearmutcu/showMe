import { describe, expect, it } from "vitest";
import {
  exchangeTimeZone,
  formatCrosshairTime,
  formatOffset,
  isCryptoPair,
  loadTimeZone,
  resolveTimeZone,
  saveTimeZone,
  zoneOffsetMinutes,
  zonedParts,
} from "./timezone";

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => (m.has(k) ? (m.get(k) as string) : null),
    key: (i) => Array.from(m.keys())[i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

// 2026-07-01T13:30:00Z — New York is on EDT (UTC-4), Istanbul UTC+3.
const T = Date.UTC(2026, 6, 1, 13, 30, 0);

describe("exchange time zone", () => {
  it("maps listing suffixes, futures, indices and crypto", () => {
    expect(exchangeTimeZone("THYAO.IS")).toBe("Europe/Istanbul");
    expect(exchangeTimeZone("7203.T")).toBe("Asia/Tokyo");
    expect(exchangeTimeZone("VOD.L")).toBe("Europe/London");
    expect(exchangeTimeZone("AAPL")).toBe("America/New_York");
    expect(exchangeTimeZone("^GSPC")).toBe("America/New_York");
    expect(exchangeTimeZone("CL=F")).toBe("America/New_York");
    expect(exchangeTimeZone("EURUSD=X")).toBe("UTC");
    expect(exchangeTimeZone("BTCUSDT")).toBe("UTC");
    expect(exchangeTimeZone("BTC-USD")).toBe("UTC");
  });

  it("recognises crypto pairs without catching plain tickers", () => {
    expect(isCryptoPair("ETHBTC")).toBe(true);
    expect(isCryptoPair("SOL/USDT")).toBe(true);
    expect(isCryptoPair("AAPL")).toBe(false);
    expect(isCryptoPair("BRK.B")).toBe(false);
  });
});

describe("zoned formatting", () => {
  it("reads calendar parts in the requested zone", () => {
    expect(zonedParts(T, "UTC")).toMatchObject({ year: 2026, month: 6, day: 1, hour: 13, minute: 30 });
    expect(zonedParts(T, "America/New_York").hour).toBe(9);
    expect(zonedParts(T, "Europe/Istanbul").hour).toBe(16);
  });

  it("computes offsets including DST and half hours", () => {
    expect(zoneOffsetMinutes(T, "America/New_York")).toBe(-240);
    expect(zoneOffsetMinutes(Date.UTC(2026, 0, 15), "America/New_York")).toBe(-300);
    expect(zoneOffsetMinutes(T, "Asia/Kolkata")).toBe(330);
    expect(formatOffset(0)).toBe("UTC");
    expect(formatOffset(180)).toBe("UTC+3");
    expect(formatOffset(-240)).toBe("UTC-4");
    expect(formatOffset(330)).toBe("UTC+5:30");
  });

  it("formats the crosshair tag by bar spacing", () => {
    expect(formatCrosshairTime(T, 86_400_000, "UTC")).toBe("Wed 1 Jul '26");
    expect(formatCrosshairTime(T, 3_600_000, "America/New_York")).toBe("Wed 1 Jul '26 09:30");
    expect(formatCrosshairTime(T + 7_000, 1_000, "UTC")).toBe("Wed 1 Jul '26 13:30:07");
  });
});

describe("choice resolution and persistence", () => {
  it("resolves local, exchange, UTC and rejects junk zones", () => {
    expect(resolveTimeZone("local", "AAPL")).toBeUndefined();
    expect(resolveTimeZone("local", "AAPL", "Europe/Istanbul")).toBe("Europe/Istanbul");
    expect(resolveTimeZone("local", "AAPL", "Not/AZone")).toBeUndefined();
    expect(resolveTimeZone("exchange", "THYAO.IS")).toBe("Europe/Istanbul");
    expect(resolveTimeZone("UTC", "AAPL")).toBe("UTC");
    expect(resolveTimeZone("Not/AZone", "AAPL")).toBeUndefined();
  });

  it("round-trips the preference and falls back to local", () => {
    const s = memoryStorage();
    expect(loadTimeZone(s)).toBe("local");
    saveTimeZone("Asia/Tokyo", s);
    expect(loadTimeZone(s)).toBe("Asia/Tokyo");
    s.setItem("showme.chart.timezone.v1", "garbage zone");
    expect(loadTimeZone(s)).toBe("local");
    expect(loadTimeZone(null)).toBe("local");
  });
});
