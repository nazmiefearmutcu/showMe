/**
 * A payload's own currency code is only used when it is a real ISO 4217 code. Anything else
 * (empty, lowercase, a stablecoin ticker) falls back to the USD-and-display-currency default.
 */
import { describe, expect, it } from "vitest";
import { isoCurrency } from "./format";

describe("isoCurrency", () => {
  it("passes a three-letter upper-case ISO code through", () => {
    expect(isoCurrency("EUR")).toBe("EUR");
    expect(isoCurrency("TRY")).toBe("TRY");
  });

  it("rejects missing, lowercase, and non-ISO codes so the amount is never mislabelled", () => {
    expect(isoCurrency(undefined)).toBeUndefined();
    expect(isoCurrency(null)).toBeUndefined();
    expect(isoCurrency("")).toBeUndefined();
    expect(isoCurrency("eur")).toBeUndefined();
    expect(isoCurrency("USDT")).toBeUndefined();
    expect(isoCurrency(840)).toBeUndefined();
  });
});
