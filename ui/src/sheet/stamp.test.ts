import { describe, expect, it } from "vitest";
import { envelopeAsOf } from "./stamp";

describe("envelopeAsOf", () => {
  it("reads the observation time from the envelope data", () => {
    expect(envelopeAsOf({ data: { as_of: "2026-11-28T16:00:00Z" } })).toBe(
      "2026-11-28T16:00:00Z",
    );
  });

  it("reads a top-level as_of when the data carries none", () => {
    expect(envelopeAsOf({ as_of: "2026-11-27", data: {} })).toBe("2026-11-27");
  });

  it("never stamps with the server answer time (fetched_at)", () => {
    expect(envelopeAsOf({ fetched_at: "2026-11-30T10:00:00Z", data: {} })).toBeUndefined();
  });

  it("returns undefined for a missing or non-object envelope", () => {
    expect(envelopeAsOf(undefined)).toBeUndefined();
    expect(envelopeAsOf(null)).toBeUndefined();
    expect(envelopeAsOf("text")).toBeUndefined();
  });
});
