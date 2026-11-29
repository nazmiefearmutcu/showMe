import { describe, expect, it } from "vitest";
import {
  canRequestPreview,
  formatPreviewNumber,
  isAlpacaBrokerName,
} from "./equity-order-preview";

describe("equity-order-preview helpers", () => {
  it("recognises Alpaca credential broker names only", () => {
    expect(isAlpacaBrokerName("alpaca:abc")).toBe(true);
    expect(isAlpacaBrokerName("ALPACA")).toBe(true);
    expect(isAlpacaBrokerName("alpaca-paper")).toBe(false);
    expect(isAlpacaBrokerName("binance:abc")).toBe(false);
    expect(isAlpacaBrokerName("")).toBe(false);
  });

  it("formats null and non-finite numbers as an em dash, never zero", () => {
    expect(formatPreviewNumber(null)).toBe("—");
    expect(formatPreviewNumber(undefined)).toBe("—");
    expect(formatPreviewNumber(Number.NaN)).toBe("—");
    expect(formatPreviewNumber(0)).toBe("0.00");
    expect(formatPreviewNumber(1234.5)).toBe("1,234.50");
    expect(formatPreviewNumber(1, 4)).toBe("1.0000");
  });

  it("only requests a preview for a symbol and a positive quantity", () => {
    expect(canRequestPreview("AAPL", 1)).toBe(true);
    expect(canRequestPreview("  ", 1)).toBe(false);
    expect(canRequestPreview("AAPL", 0)).toBe(false);
    expect(canRequestPreview("AAPL", Number.NaN)).toBe(false);
  });
});
