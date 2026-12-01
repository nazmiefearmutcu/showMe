import { describe, expect, it } from "vitest";
import {
  TRAIL_CATEGORY,
  bboxProblem,
  capNotice,
  formatAge,
  formatCount,
  formatKn,
  formatPct,
  sourceHealthLine,
  speedBandLabel,
  splitIds,
  trailMarkers,
  vesselKey,
  vesselMarkers,
  type VslPayload,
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

describe("trailMarkers", () => {
  const fix = (ts: string, lat: number | null, lon: number | null, heading: number | null = null) => ({
    ts,
    lat: lat as number,
    lon: lon as number,
    sog: 10,
    cog: null,
    heading,
    speed_band: "cruise" as const,
  });

  it("draws one marker per recorded fix, in the tracked-vessel category, with the fix time as label", () => {
    const markers = trailMarkers(
      [fix("2026-11-29T10:00:00Z", 51.4, 3.1), fix("2026-11-29T10:05:00Z", 51.5, 3.2, 90)],
      211000001,
    );
    expect(markers).toHaveLength(2);
    expect(markers.every((m) => m.category === TRAIL_CATEGORY)).toBe(true);
    expect(markers[1].label).toContain("Fix");
    expect(markers[1].detail).toContain("Heading: 90°");
    expect(markers[0].detail).toContain("Heading: not reported");
  });


  it("skips a fix without coordinates instead of placing it at zero", () => {
    const markers = trailMarkers([fix("2026-11-29T10:00:00Z", null, null), fix("2026-11-29T10:05:00Z", 51.5, 3.2)], 1);
    expect(markers).toHaveLength(1);
    expect(markers[0].lat).toBe(51.5);
  });

  it("gives each fix an id unique to the vessel and the fix time", () => {
    const [a, b] = trailMarkers([fix("2026-11-29T10:00:00Z", 1, 2), fix("2026-11-29T10:05:00Z", 1, 2)], 7);
    expect(a.id).not.toBe(b.id);
    expect(a.id).toContain("7");
  });
});

describe("sourceHealthLine", () => {
  const base: VslPayload = { status: "ok", sources: [], records: null };

  it("says the feed is not queried when there is no payload yet", () => {
    const line = sourceHealthLine(undefined);
    expect(line.feed).toBe("AISStream not queried");
    expect(line.lastPosition).toBe("no position yet");
    expect(line.records).toBe("—");
  });

  it("falls back to the newest stored fix, labelled as stored, when this read received none", () => {
    const line = sourceHealthLine({
      ...base,
      sources: [{ id: "aisstream", status: "ok", last_position_utc: null, position_age_min: null }],
      records: {
        positions_stored: 3,
        vessels_stored: 1,
        shown: 1,
        window_hours: 2,
        newest_position_utc: "2026-11-29T10:05:00Z",
        newest_position_age_min: 4,
      },
    });
    expect(line.lastPosition).toContain("4 min ago");
    expect(line.lastPosition).toContain("stored");
  });

  it("names a missing key and never shows a position time for it", () => {
    const line = sourceHealthLine({
      ...base,
      sources: [{ id: "aisstream", status: "key_missing", last_position_utc: null, position_age_min: null }],
    });
    expect(line.feed).toBe("AISStream key missing");
    expect(line.lastPosition).toBe("no position yet");
  });

  it("shows the last position stamp with its age and the stored counts", () => {
    const line = sourceHealthLine({
      ...base,
      sources: [
        {
          id: "aisstream",
          status: "ok",
          last_position_utc: "2026-11-29T10:05:00Z",
          position_age_min: 3,
          credits: "not_metered",
        },
      ],
      records: { positions_stored: 1204, vessels_stored: 88, shown: 40, window_hours: 2 },
    });
    expect(line.feed).toBe("AISStream live");
    expect(line.lastPosition).toContain("3 min ago");
    expect(line.records).toBe("1,204 positions · 88 vessels with static data stored");
    expect(line.credits).toBe("not metered (free key)");
  });

  it("renders null store counts as an em dash, never zero", () => {
    const line = sourceHealthLine({
      ...base,
      records: { positions_stored: null, vessels_stored: null, shown: null, window_hours: 2 },
    });
    expect(line.records).toBe("— positions · — vessels with static data stored");
  });
});

describe("vessel and trail heading", () => {
  it("carries the reported heading on the pin so the map can draw an arrow", () => {
    const [m] = vesselMarkers([vessel({ heading: 95 })]);
    expect(m.heading).toBe(95);
    const [n] = vesselMarkers([vessel({ heading: null })]);
    expect(n.heading).toBeNull();
  });

  it("keeps each recorded fix's own heading and never invents one", () => {
    const fixes = [
      { ts: "2026-11-30T10:00:00Z", lat: 1, lon: 2, sog: 5, heading: 40, speed_band: "slow" },
      { ts: "2026-11-30T10:05:00Z", lat: 1.1, lon: 2.1, sog: 5, heading: null, speed_band: "slow" },
    ] as unknown as Parameters<typeof trailMarkers>[0];
    const markers = trailMarkers(fixes, 123456789);
    expect(markers.map((m) => m.heading)).toEqual([40, null]);
  });
});

describe("capNotice", () => {
  it("names the cap when the store held more vessels", () => {
    expect(capNotice({ status: "ok", truncated: true, cap: 2000 })).toBe(
      "The local store holds more than 2000 vessels. Counts and listings cover only the newest 2000.",
    );
  });

  it("is null when the result is complete or the payload does not say", () => {
    expect(capNotice({ status: "ok", truncated: false, cap: 2000 })).toBeNull();
    expect(capNotice({ status: "ok" })).toBeNull();
    expect(capNotice(undefined)).toBeNull();
  });

  it("falls back to a generic line when the cap is not reported", () => {
    expect(capNotice({ status: "ok", truncated: true })).toContain("newest vessels");
  });
});
