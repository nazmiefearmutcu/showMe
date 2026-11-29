import { describe, expect, it } from "vitest";
import { auctionCountdown } from "./TAUC";

const NOON_2026_11_29 = Date.parse("2026-11-29T12:00:00Z");

describe("auctionCountdown", () => {
  it("says today, tomorrow and whole days from the auction date", () => {
    expect(auctionCountdown("2026-11-29", NOON_2026_11_29)).toBe("today");
    expect(auctionCountdown("2026-11-30", NOON_2026_11_29)).toBe("tomorrow");
    expect(auctionCountdown("2026-12-04", NOON_2026_11_29)).toBe("in 5 days");
  });

  it("returns null for a past or unreadable date instead of guessing", () => {
    expect(auctionCountdown("2026-11-28", NOON_2026_11_29)).toBeNull();
    expect(auctionCountdown("", NOON_2026_11_29)).toBeNull();
    expect(auctionCountdown("not a date", NOON_2026_11_29)).toBeNull();
  });

  it("reads only the calendar date when a timestamp is given", () => {
    expect(auctionCountdown("2026-12-01T13:00:00-05:00", NOON_2026_11_29)).toBe("in 2 days");
  });
});
