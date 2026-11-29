import { describe, expect, it } from "vitest";
import { formatCacheAge, freshnessClause, readFreshness } from "./freshness";

describe("screener freshness — reading the backend metadata", () => {
  it("reads as_of, newest, age and row count", () => {
    const f = readFreshness({
      as_of: "2026-11-29T14:02:11+00:00",
      as_of_newest: "2026-11-29T14:05:40+00:00",
      cache_age_s: 42.4,
      as_of_rows: 480,
    });
    expect(f).toEqual({
      asOf: "2026-11-29T14:02:11.000Z",
      asOfNewest: "2026-11-29T14:05:40.000Z",
      cacheAgeS: 42.4,
      rows: 480,
    });
  });

  it("reads null for every key the backend left null (modeled or provider down)", () => {
    expect(
      readFreshness({ as_of: null, as_of_newest: null, cache_age_s: null, as_of_rows: 0 }),
    ).toEqual({ asOf: null, asOfNewest: null, cacheAgeS: null, rows: 0 });
  });

  it("treats malformed values as absent rather than as a time", () => {
    const f = readFreshness({ as_of: "not a date", cache_age_s: "42", as_of_rows: "3" });
    expect(f.asOf).toBeNull();
    expect(f.cacheAgeS).toBeNull();
    expect(f.rows).toBe(0);
  });

  it("returns an empty reading when metadata is missing", () => {
    expect(readFreshness(null)).toEqual({
      asOf: null,
      asOfNewest: null,
      cacheAgeS: null,
      rows: 0,
    });
  });

  it("never reports a negative cache age", () => {
    expect(readFreshness({ cache_age_s: -5 }).cacheAgeS).toBe(0);
  });
});

describe("screener freshness — the line", () => {
  it("writes the provider as-of in UTC with the cache age", () => {
    const text = freshnessClause({
      asOf: "2026-11-29T14:02:11.000Z",
      asOfNewest: null,
      cacheAgeS: 42,
      rows: 3,
    });
    expect(text).toBe(" · provider as of 14:02:11 UTC · cache age 42s");
  });

  it("shows the range when the oldest and newest rows differ", () => {
    const text = freshnessClause({
      asOf: "2026-11-29T14:02:11.000Z",
      asOfNewest: "2026-11-29T14:05:40.000Z",
      cacheAgeS: 200,
      rows: 3,
    });
    expect(text).toContain("provider as of 14:02:11–14:05:40 UTC");
    expect(text).toContain("cache age 3m 20s");
  });

  it("is empty when nothing is known, so no time is invented", () => {
    expect(
      freshnessClause({ asOf: null, asOfNewest: null, cacheAgeS: null, rows: 0 }),
    ).toBe("");
  });

  it("formats the cache age in seconds, minutes and hours", () => {
    expect(formatCacheAge(9.4)).toBe("9s");
    expect(formatCacheAge(65)).toBe("1m 05s");
    expect(formatCacheAge(3720)).toBe("1h 02m");
  });
});
