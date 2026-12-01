/**
 * Amounts held in a native currency are never converted as if they were USD.
 * Only amounts that are USD (no currency given) follow the display currency.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("./sidecar", () => ({
  sidecarFetch: (path: string) => fetchMock(path),
}));

import { formatCurrency } from "./format";
import { fmtMoney, rowCurrency } from "../functions/portfolio/shared";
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
    TRY: { rate: 37.5, as_of: "2026-11-27" },
  },
  missing: [],
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fetchMock.mockReset();
  localStorage.clear();
  __resetFxForTests();
  writeDisplayCurrency("GBP");
  fetchMock.mockResolvedValue(TABLE);
  await loadFxRates();
});

afterEach(() => {
  vi.useRealTimers();
  __resetFxForTests();
});

describe("native-currency amounts are not converted", () => {
  it("formatCurrency with an explicit currency keeps that currency under a non-USD display", () => {
    // 1000 EUR stays 1000 EUR; it is not treated as USD and converted to GBP.
    expect(formatCurrency(1000, { currency: "EUR" })).toBe("€1,000");
  });

  it("formatCurrency without a currency still converts a USD amount for display", () => {
    // 1100 USD = 880 GBP at the loaded rates.
    expect(formatCurrency(1100)).toBe("£880");
  });

  it("fmtMoney with the native currency shows the amount unconverted", () => {
    // 25000 TRY is shown as 25,000 in TRY, not converted (25000 / 1.1 * 0.88 would be GBP 20,000).
    const shown = fmtMoney(25000, false, "TRY");
    expect(shown).toContain("25,000");
    expect(shown).not.toContain("£");
  });

  it("fmtMoney without a currency treats the amount as USD and converts it", () => {
    expect(fmtMoney(1100)).toBe("£880");
  });
});

describe("non-ISO currency codes", () => {
  it("formatCurrency shows a stablecoin code after the number instead of throwing", () => {
    expect(formatCurrency(1500, { currency: "USDT", fractionDigits: 0 })).toBe(
      "1,500 USDT",
    );
    expect(formatCurrency(-250, { currency: "USDT", fractionDigits: 0 })).toBe("-250 USDT");
  });
});

describe("rowCurrency", () => {
  it("returns a valid ISO 4217 code from the row", () => {
    expect(rowCurrency({ currency: "EUR" })).toBe("EUR");
  });

  it("never guesses: lower-case, malformed or missing codes return undefined", () => {
    expect(rowCurrency({ currency: "eur" })).toBeUndefined();
    expect(rowCurrency({ currency: "EURO" })).toBeUndefined();
    expect(rowCurrency({ currency: 840 })).toBeUndefined();
    expect(rowCurrency({})).toBeUndefined();
  });
});
