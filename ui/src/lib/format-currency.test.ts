/**
 * formatCurrency honours the saved display currency: amounts are USD in the
 * data, converted with ECB rates for display, and fall back to USD (the source
 * currency) when the rates are missing, stale or do not cover the currency.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("./sidecar", () => ({
  sidecarFetch: (path: string) => fetchMock(path),
}));

import { formatCurrency } from "./format";
import {
  __resetFxForTests,
  loadFxRates,
  writeDisplayCurrency,
  type FxRatesResponse,
} from "./display-currency";

const NOW = new Date("2026-11-30T12:00:00Z");

const TABLE: FxRatesResponse = {
  source: "ECB",
  base: "EUR",
  state: "ok",
  error: null,
  as_of: "2026-11-27",
  fetched_at: "2026-11-30T11:00:00Z",
  rates: {
    USD: { rate: 1.1, as_of: "2026-11-27" },
    GBP: { rate: 0.88, as_of: "2026-11-27" },
  },
  missing: [],
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fetchMock.mockReset();
  localStorage.clear();
  __resetFxForTests();
});

afterEach(() => {
  vi.useRealTimers();
  __resetFxForTests();
});

describe("formatCurrency with a display currency", () => {
  it("keeps USD output when USD is the display currency", () => {
    expect(formatCurrency(1234)).toBe("$1,234");
  });

  it("converts and formats in the saved currency once rates are loaded", async () => {
    writeDisplayCurrency("GBP");
    fetchMock.mockResolvedValue(TABLE);
    await loadFxRates();
    // 110 USD = 100 EUR = 88 GBP
    expect(formatCurrency(110)).toBe("£88");
  });

  it("shows USD when the rates have not loaded", () => {
    writeDisplayCurrency("GBP");
    expect(formatCurrency(110)).toBe("$110");
  });

  it("shows USD when the rates are older than four days", async () => {
    writeDisplayCurrency("GBP");
    fetchMock.mockResolvedValue({ ...TABLE, as_of: "2026-11-10" });
    await loadFxRates();
    expect(formatCurrency(110)).toBe("$110");
  });

  it("shows USD for a currency the ECB did not publish", async () => {
    writeDisplayCurrency("TRY");
    fetchMock.mockResolvedValue(TABLE);
    await loadFxRates();
    expect(formatCurrency(110)).toBe("$110");
  });

  it("an explicit currency option ignores the display preference", async () => {
    writeDisplayCurrency("GBP");
    fetchMock.mockResolvedValue(TABLE);
    await loadFxRates();
    expect(formatCurrency(110, { currency: "USD" })).toBe("$110");
  });

  it("missing values stay the em-dash, never converted to zero", async () => {
    writeDisplayCurrency("GBP");
    fetchMock.mockResolvedValue(TABLE);
    await loadFxRates();
    expect(formatCurrency(null)).toBe("—");
  });
});
