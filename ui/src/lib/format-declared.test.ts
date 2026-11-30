import { describe, expect, it } from "vitest";
import { formatDeclaredAmount, quoteCurrencyOf } from "./format";

describe("formatDeclaredAmount", () => {
  it("shows a declared non-USD code and never converts it", () => {
    expect(formatDeclaredAmount(1500, "EUR", { compact: true })).toBe("€1.5K");
    expect(formatDeclaredAmount(1500, "EUR", { compact: true })).not.toMatch(/\$/);
  });

  it("shows a non-ISO code after the number", () => {
    expect(formatDeclaredAmount(12, "USDT")).toBe("12 USDT");
    expect(formatDeclaredAmount(-12, "USDT")).toBe("-12 USDT");
  });

  it("shows an undeclared amount as a plain number, never as dollars", () => {
    expect(formatDeclaredAmount(1234.5, null, { compact: true })).not.toMatch(/\$/);
    expect(formatDeclaredAmount(1234.5, "  ")).toBe("1,235");
    expect(formatDeclaredAmount(-1234.5, undefined)).toBe("-1,235");
  });

  it("renders missing values as the em-dash sentinel", () => {
    expect(formatDeclaredAmount(null, "USD")).toBe("—");
    expect(formatDeclaredAmount(Number.NaN, "EUR")).toBe("—");
  });

  it("adds a plus sign only to positive amounts when signed", () => {
    expect(formatDeclaredAmount(5, "USDT", { signed: true })).toBe("+5 USDT");
    expect(formatDeclaredAmount(-5, "USDT", { signed: true })).toBe("-5 USDT");
    expect(formatDeclaredAmount(0, "USDT", { signed: true })).toBe("0 USDT");
  });
});

describe("quoteCurrencyOf", () => {
  it("reads the quote of a BASE/QUOTE symbol", () => {
    expect(quoteCurrencyOf("BTC/USDT")).toBe("USDT");
    expect(quoteCurrencyOf("eth/usd")).toBe("USD");
  });

  it("returns null when the symbol names no quote currency", () => {
    expect(quoteCurrencyOf("AAPL")).toBeNull();
    expect(quoteCurrencyOf("BTC/")).toBeNull();
    expect(quoteCurrencyOf(undefined)).toBeNull();
  });
});
