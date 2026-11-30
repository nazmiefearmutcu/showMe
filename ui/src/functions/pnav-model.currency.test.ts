import { describe, expect, it } from "vitest";
import { formatPnavAmount } from "./pnav-model";

describe("formatPnavAmount", () => {
  it("shows a missing NAV as the sentinel, never zero", () => {
    expect(formatPnavAmount(null, "USD")).toBe("—");
    expect(formatPnavAmount(undefined, null)).toBe("—");
    expect(formatPnavAmount(Number.NaN, "EUR")).toBe("—");
  });

  it("shows a single non-USD listing currency in that code, never converted", () => {
    expect(formatPnavAmount(1234.5, "EUR")).toContain("€");
    expect(formatPnavAmount(1234.5, "EUR")).toContain("1,235");
  });

  it("shows no symbol when the book has no single currency", () => {
    const text = formatPnavAmount(1234.5, null);
    expect(text).toBe("1,235");
    expect(text).not.toMatch(/[$€£¥]/);
  });

  it("keeps USD as the native currency so the display currency applies", () => {
    expect(formatPnavAmount(1000, "USD")).toContain("1,000");
  });
});
