import { describe, expect, it } from "vitest";
import { formatWorldClock, worldClocks } from "./world-clocks";

describe("world clocks", () => {
  // 2026-01-15 12:00:00 UTC: NY is 07:00 (EST, UTC-5), LON 12:00 (GMT), TOK 21:00 (UTC+9).
  const at = new Date(Date.UTC(2026, 0, 15, 12, 0, 0));

  it("formats each city in its own zone", () => {
    const clocks = worldClocks(at);
    expect(clocks.map((c) => c.label)).toEqual(["NY", "LON", "TOK"]);
    expect(clocks.find((c) => c.label === "NY")?.time).toBe("07:00:00");
    expect(clocks.find((c) => c.label === "LON")?.time).toBe("12:00:00");
    expect(clocks.find((c) => c.label === "TOK")?.time).toBe("21:00:00");
  });

  it("uses a 24-hour clock with no midnight 24:xx artefact", () => {
    const midnightUtc = new Date(Date.UTC(2026, 0, 15, 0, 0, 0));
    expect(formatWorldClock(midnightUtc, "Europe/London")).toBe("00:00:00");
  });

  it("returns an em dash for an unknown zone instead of a guessed time", () => {
    expect(formatWorldClock(at, "Not/AZone")).toBe("—");
  });

  it("returns an em dash for an invalid date", () => {
    expect(formatWorldClock(new Date("garbage"), "Asia/Tokyo")).toBe("—");
  });
});
