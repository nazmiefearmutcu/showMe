/**
 * formatRowCurrency: a row's own non-USD amount is shown in its code and never converted.
 * USD or no code is a USD amount and follows the display currency (default USD here).
 */
import { describe, expect, it } from "vitest";
import { formatRowCurrency } from "./format";

describe("formatRowCurrency", () => {
  it("shows a GBP amount in pounds and does not convert it", () => {
    expect(formatRowCurrency(1000, "GBP", { compact: true })).toBe("£1K");
  });

  it("shows an EUR listing market cap in euros", () => {
    expect(
      formatRowCurrency(2_500_000_000, "EUR", { compact: true, fractionDigits: 2 }),
    ).toBe("€2.5B");
  });

  it("accepts a lowercase ISO code as that currency", () => {
    expect(formatRowCurrency(1000, "gbp", { compact: true })).toBe("£1K");
  });

  it("treats USD as a USD amount that follows the display currency (USD by default)", () => {
    expect(formatRowCurrency(1000, "USD", { compact: true })).toBe("$1K");
  });

  it("treats a missing code as USD", () => {
    expect(formatRowCurrency(1000, undefined, { compact: true })).toBe("$1K");
    expect(formatRowCurrency(1000, null, { compact: true })).toBe("$1K");
  });

  it("never relabels the pence quote GBp as pounds", () => {
    // 1000 pence is 10 pounds: it must not show as £1K, and must not be converted.
    expect(formatRowCurrency(1000, "GBp", { compact: true })).toBe("1K GBp");
  });

  it("shows a stablecoin code after the number without converting it", () => {
    expect(formatRowCurrency(1000, "USDT", { compact: true })).toBe("1K USDT");
  });

  it("returns the missing sentinel for a missing amount", () => {
    expect(formatRowCurrency(null, "GBP")).toBe("—");
  });
});
