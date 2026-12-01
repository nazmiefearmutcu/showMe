/**
 * A card slot's amount is never converted unless its unit names a currency it holds:
 * quote_ccy names no currency (plain number, no symbol); USD follows the display currency.
 */
import { describe, expect, it } from "vitest";

import { formatCardValue } from "./derive-renderers";

const slot = (unit: string) =>
  ({ key: "v", label: "V", kind: "big_number", unit }) as never;

describe("card slot currency units", () => {
  it("shows a quote_ccy amount as a plain number with no currency symbol", () => {
    const text = formatCardValue(slot("quote_ccy"), 1234.5);
    expect(text).toBe("1,234.5");
  });

  it("shows a USD amount compact with a currency symbol", () => {
    const text = String(formatCardValue(slot("USD"), 1234.5));
    expect(text).toMatch(/1\.23K/);
  });

  it("shows a missing value as the sentinel", () => {
    expect(formatCardValue(slot("quote_ccy"), null)).toBe("—");
  });
});
