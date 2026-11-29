import { describe, expect, it } from "vitest";
import { parseRiskCap } from "./bot-store";

describe("parseRiskCap", () => {
  it("treats empty input as no cap", () => {
    expect(parseRiskCap("")).toEqual({ ok: true, value: null });
    expect(parseRiskCap("   ")).toEqual({ ok: true, value: null });
  });

  it("accepts positive finite numbers, trimmed", () => {
    expect(parseRiskCap("250")).toEqual({ ok: true, value: 250 });
    expect(parseRiskCap(" 12.5 ")).toEqual({ ok: true, value: 12.5 });
  });

  it("rejects zero, negatives, and non-numeric text", () => {
    expect(parseRiskCap("0")).toEqual({ ok: false });
    expect(parseRiskCap("-1")).toEqual({ ok: false });
    expect(parseRiskCap("abc")).toEqual({ ok: false });
    expect(parseRiskCap("Infinity")).toEqual({ ok: false });
  });
});
