import { describe, expect, it } from "vitest";
import {
  bboxProblem,
  formatAge,
  formatCount,
  formatKn,
  formatPct,
  speedBandLabel,
  splitIds,
  vesselKey,
  vesselMarkers,
  type VslVessel,
} from "./vsl-model";

function vessel(over: Partial<VslVessel> = {}): VslVessel {
  return {
    mmsi: 211000001,
    imo: 9321483,
    name: "EXAMPLE TANKER",
    lat: 51.9,
    lon: 4.1,
    sog: 12.4,
    cog: 90,
    heading: null,
    speed_band: "cruise",
    moving: true,
    destination: "ROTTERDAM",
    ship_type: 80,
    last_ais_utc: "2026-11-29T12:00:00Z",
    age_min: 3,
    ...over,
  };
}

describe("splitIds", () => {
  it("keeps valid tokens once and reports the rest", () => {
    expect(splitIds("9321483, 9321483 abc 12", 7)).toEqual({
      valid: ["9321483"],
      rejected: ["abc", "12"],
    });
    expect(splitIds("", 9)).toEqual({ valid: [], rejected: [] });
  });
});

describe("bboxProblem", () => {
  it("accepts a blank box (optional on fleet) and rejects malformed ones", () => {
    expect(bboxProblem("")).toBeNull();
    expect(bboxProblem("50,0,60,10")).toBeNull();
    expect(bboxProblem("50,0,60")).toMatch(/four numbers/);
    expect(bboxProblem("60,0,50,10")).toMatch(/lat_min/);
    expect(bboxProblem("95,0,96,10")).toMatch(/±90/);
  });
});

describe("formatters never turn a missing value into zero", () => {
  it("renders null as an em dash", () => {
    expect(formatKn(null)).toBe("—");
    expect(formatKn(undefined)).toBe("—");
    expect(formatCount(null)).toBe("—");
    expect(formatPct(null)).toBe("—");
    expect(formatAge(null)).toBe("—");
  });

  it("formats present values", () => {
    expect(formatKn(12.44)).toBe("12.4 kn");
    expect(formatCount(4)).toBe("4");
    expect(formatPct(0.25)).toBe("25%");
    expect(formatAge(0.4)).toBe("under 1 min ago");
    expect(formatAge(42)).toBe("42 min ago");
    expect(formatAge(180)).toBe("3 h ago");
  });
});

describe("vesselMarkers", () => {
  it("skips vessels without a position and never invents one", () => {
    const markers = vesselMarkers([vessel(), vessel({ mmsi: 2, lat: null, lon: null })]);
    expect(markers).toHaveLength(1);
    expect(markers[0].id).toBe(vesselKey(vessel()));
  });

  it("puts heading and speed in the detail, and says when heading is not reported", () => {
    const [m] = vesselMarkers([vessel({ heading: 95 })]);
    expect(m.detail).toContain("Speed: 12.4 kn");
    expect(m.detail).toContain("Heading: 95°");
    const [n] = vesselMarkers([vessel({ heading: null })]);
    expect(n.detail).toContain("Heading: not reported");
  });

  it("uses the speed band label as the category", () => {
    const [m] = vesselMarkers([vessel({ speed_band: "unknown" })]);
    expect(m.category).toBe(speedBandLabel("unknown"));
  });
});
