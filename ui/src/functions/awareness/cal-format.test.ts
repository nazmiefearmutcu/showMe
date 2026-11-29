import { describe, expect, it } from "vitest";
import {
  capitalise,
  dateStatusOf,
  formatMaxTwo,
  formatUtcStamp,
  isHttpUrl,
  providerNames,
  timeLabel,
} from "./cal-format";
import { econIsReleased, econState } from "./EconStatusPill";

describe("cal-format helpers", () => {
  it("reads provider names from objects or strings and skips blanks", () => {
    expect(providerNames([{ provider: "zacks" }, "nasdaq", { provider: "  " }, null])).toEqual(["zacks", "nasdaq"]);
    expect(providerNames(undefined)).toEqual([]);
    expect(providerNames("zacks")).toEqual([]);
  });

  it("accepts only http(s) links", () => {
    expect(isHttpUrl("https://example.com/a")).toBe(true);
    expect(isHttpUrl("HTTP://example.com")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("")).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });

  it("capitalises provider names and keeps values at two decimals at most", () => {
    expect(capitalise("kalshi")).toBe("Kalshi");
    expect(formatMaxTwo(93.33333333333334)).toBe("93.33");
    expect(formatMaxTwo(1234.5)).toBe("1,234.5");
    expect(formatMaxTwo(null)).toBe("—");
    expect(formatMaxTwo(Number.NaN)).toBe("—");
  });

  it("formats an as_of stamp in UTC and passes an unparseable one through", () => {
    expect(formatUtcStamp("2026-11-29T01:50:00.602680+00:00")).toBe("2026-11-29 01:50 UTC");
    expect(formatUtcStamp("not a date")).toBe("not a date");
    expect(formatUtcStamp(null)).toBeNull();
  });

  it("returns null for an absent time_of_day and renders an unknown value raw", () => {
    expect(timeLabel(null)).toBeNull();
    expect(timeLabel(undefined)).toBeNull();
    expect(timeLabel("   ")).toBeNull();
    expect(timeLabel("pre-open-ish")).toBe("pre-open-ish");
  });

  it("maps time_of_day and date_status to labels, never inventing one", () => {
    expect(timeLabel("bmo")).toBe("before open");
    expect(timeLabel("amc")).toBe("after close");
    expect(timeLabel("time-not-supplied")).toBe("time not set");
    expect(timeLabel("unknown")).toBe("time not set");
    expect(dateStatusOf("conflict", { zacks: "2026-11-30" })?.title).toBe("zacks: 2026-11-30");
    expect(dateStatusOf("unstated", null)?.label).toBe("date not confirmed");
    expect(dateStatusOf(null, null)).toBeNull();
  });
});

describe("economic release state", () => {
  it("uses actual_state and ignores status when actual_state is present", () => {
    expect(econState({ actual_state: "awaiting", status: "released" })?.label).toBe("awaiting");
    expect(econIsReleased({ actual_state: "released" })).toBe(true);
    expect(econIsReleased({ actual_state: "unavailable" })).toBe(false);
  });

  it("falls back to status only when actual_state is absent", () => {
    expect(econState({ status: "revised" })?.label).toBe("released");
    expect(econState({ status: "scheduled" })?.label).toBe("awaiting");
    expect(econState({ status: "cancelled" })).toBeNull();
    expect(econState({})).toBeNull();
  });
});
