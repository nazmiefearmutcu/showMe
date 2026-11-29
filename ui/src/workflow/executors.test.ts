import { describe, expect, it } from "vitest";
import { payloadFromEnvelope } from "./executors";

describe("payloadFromEnvelope", () => {
  it("returns the data of an ok envelope", () => {
    expect(payloadFromEnvelope({ status: "ok", data: [{ a: 1 }] })).toEqual([{ a: 1 }]);
  });

  it("returns null (a gap) for an envelope without data, never zero", () => {
    expect(payloadFromEnvelope({ status: "empty", data: null })).toBeNull();
    expect(payloadFromEnvelope({ status: "ok" })).toBeNull();
  });

  it("throws with the reason when the provider is unavailable", () => {
    expect(() =>
      payloadFromEnvelope({
        status: "provider_unavailable",
        reason: "no price history",
        data: null,
      }),
    ).toThrow("provider_unavailable: no price history");
  });

  it("throws for input and calculation errors even when data is present", () => {
    expect(() =>
      payloadFromEnvelope({ status: "input_error", reason: "symbol required", data: {} }),
    ).toThrow("input_error: symbol required");
    expect(() => payloadFromEnvelope({ status: "calc_error", data: null })).toThrow(
      "calc_error: calc error",
    );
  });

  it("passes a bare non-envelope value through unchanged", () => {
    expect(payloadFromEnvelope(42)).toBe(42);
    expect(payloadFromEnvelope(undefined)).toBeNull();
  });
});
