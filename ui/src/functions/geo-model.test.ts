/**
 * GEO pure model: filters, marker placement, shading honesty, CSV rows and notices.
 */
import { describe, expect, it } from "vitest";
import {
  safeHttpUrl,
  DEFAULT_FILTERS,
  buildCentroids,
  buildMapMarkers,
  countryOptions,
  countryValues,
  eventsCsvRows,
  formatAsOf,
  formatShare,
  formatWhen,
  markerId,
  normalizeFilters,
  parseMarkerId,
  rankHotspots,
  sourceNotice,
  type GeoEvent,
  type GeoHotspot,
  type GeoLocation,
} from "./geo-model";

function event(over: Partial<GeoEvent> = {}): GeoEvent {
  return {
    id: "e1",
    title: "Talks in Ankara",
    category: "diplomacy",
    summary: null,
    countries: ["TR"],
    country_names: ["Turkey"],
    when_utc: "2026-11-20T10:00:00+00:00",
    undated: false,
    lat: null,
    lon: null,
    precision: "country",
    impact: null,
    fatalities: null,
    url: "https://news.example/a",
    publisher: "news.example",
    source: "gdelt",
    ...over,
  };
}

function hotspot(over: Partial<GeoHotspot> = {}): GeoHotspot {
  return {
    iso2: "TR",
    name: "Turkey",
    count: 3,
    undated: 0,
    bucket: "day",
    sparkline: [
      { t: "2026-11-19", count: 1 },
      { t: "2026-11-20", count: 2 },
    ],
    ...over,
  };
}

function location(over: Partial<GeoLocation> = {}): GeoLocation {
  return {
    id: "L1",
    name: "Istanbul",
    lat: 41.01,
    lon: 28.97,
    count: 9,
    url: "https://news.example/geo",
    precision: "point",
    source: "gdelt_geo",
    ...over,
  };
}

describe("normalizeFilters", () => {
  it("trims text and keeps known window and category values", () => {
    expect(
      normalizeFilters({
        window: "30d",
        category: "conflict",
        country: " TR ",
        city: "",
        keyword: " gas ",
      }),
    ).toEqual({
      window: "30d",
      category: "conflict",
      country: "TR",
      city: "",
      keyword: "gas",
    });
  });

  it("falls back to the defaults for unknown options instead of sending them", () => {
    const out = normalizeFilters({ window: "90d" as never, category: "weather" as never });
    expect(out.window).toBe(DEFAULT_FILTERS.window);
    expect(out.category).toBe(DEFAULT_FILTERS.category);
  });
});

describe("marker ids", () => {
  it("round-trips kind and key, keeping colons inside the key", () => {
    expect(parseMarkerId(markerId("loc", "a:b"))).toEqual({ kind: "loc", key: "a:b" });
    expect(parseMarkerId(markerId("country", "TR"))).toEqual({
      kind: "country",
      key: "TR",
    });
  });

  it("rejects unknown kinds and ids without a separator", () => {
    expect(parseMarkerId("nope:1")).toBeNull();
    expect(parseMarkerId("plain")).toBeNull();
  });
});

describe("countryValues", () => {
  it("shades only countries with a real count and upper-cases the key", () => {
    const values = countryValues([
      hotspot({ iso2: "tr", count: 3 }),
      hotspot({ iso2: "UA", name: "Ukraine", count: 0 }),
    ]);
    expect(values).toEqual({ TR: 3, UA: 0 });
  });

  it("returns no shading for an empty ranking", () => {
    expect(countryValues([])).toEqual({});
  });
});

describe("buildCentroids", () => {
  it("places known ISO2 codes and leaves unknown codes absent", () => {
    const centroids = buildCentroids(["TR", "ZZ"]);
    expect(centroids.has("TR")).toBe(true);
    expect(centroids.has("ZZ")).toBe(false);
    const [lon, lat] = centroids.get("TR")!;
    expect(lon).toBeGreaterThan(20);
    expect(lon).toBeLessThan(50);
    expect(lat).toBeGreaterThan(30);
    expect(lat).toBeLessThan(45);
  });
});

describe("buildMapMarkers", () => {
  it("places geocoded locations and events at their own coordinates", () => {
    const markers = buildMapMarkers(
      [event({ id: "x", lat: 39.9, lon: 32.8, precision: "point", category: "conflict" })],
      [location()],
      [],
      new Map(),
    );
    const loc = markers.find((m) => m.id === "loc:L1");
    const evt = markers.find((m) => m.id === "evt:x");
    expect(loc).toMatchObject({ lat: 41.01, lon: 28.97, value: 9, category: "location" });
    expect(evt).toMatchObject({ lat: 39.9, lon: 32.8, category: "conflict" });
  });

  it("never places a country-level event at a made-up coordinate", () => {
    const markers = buildMapMarkers(
      [event({ lat: null, lon: null })],
      [],
      [hotspot()],
      new Map(),
    );
    expect(markers.some((m) => m.id.startsWith("evt:"))).toBe(false);
  });

  it("places country-level evidence at the centroid and labels it as such", () => {
    const centroids = new Map([["TR", [35, 39] as [number, number]]]);
    const markers = buildMapMarkers([], [], [hotspot({ count: 4 })], centroids);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      id: "country:TR",
      lon: 35,
      lat: 39,
      value: 4,
      category: "country",
    });
    expect(markers[0].detail?.join(" ")).toMatch(/centroid/);
  });

  it("drops locations with non-finite coordinates", () => {
    const markers = buildMapMarkers([], [location({ lat: Number.NaN })], [], new Map());
    expect(markers).toEqual([]);
  });

  it("states an undated event rather than inventing a time", () => {
    const markers = buildMapMarkers(
      [event({ lat: 1, lon: 2, when_utc: null })],
      [],
      [],
      new Map(),
    );
    expect(markers[0].detail?.[0]).toBe("Undated");
  });
});

describe("formatting", () => {
  it("shows a null geocoded share as an em dash, never as zero", () => {
    expect(formatShare(null)).toBe("—");
    expect(formatShare(undefined)).toBe("—");
    expect(formatShare(0)).toBe("0%");
    expect(formatShare(0.25)).toBe("25%");
  });

  it("formats as-of and event times in UTC and rejects invalid dates", () => {
    expect(formatAsOf("2026-11-20T10:05:00.000Z")).toBe("2026-11-20 10:05 UTC");
    expect(formatAsOf("not a date")).toBe("—");
    expect(formatAsOf(null)).toBe("—");
    expect(formatWhen(null)).toBe("undated");
  });
});

describe("sourceNotice", () => {
  it("names the missing key and the failed upstream with their reasons", () => {
    expect(
      sourceNotice({ id: "acled", status: "key_missing", count: null, reason: null }),
    ).toBe("ACLED coded events: key missing");
    expect(
      sourceNotice({
        id: "gdelt_geo",
        status: "error",
        count: null,
        reason: "rate limited",
      }),
    ).toBe("GDELT event places: unavailable (rate limited)");
    expect(sourceNotice({ id: "gdelt_doc", status: "ok", count: 12, reason: null })).toBe(
      "GDELT DOC headlines: 12 rows",
    );
  });
});

describe("eventsCsvRows", () => {
  it("writes the fixed column order with country names and nulls kept empty", () => {
    const rows = eventsCsvRows([event({ lat: null, lon: null, summary: null })]);
    expect(rows[0]).toEqual([
      "Talks in Ankara",
      "diplomacy",
      "Turkey",
      "2026-11-20T10:00:00+00:00",
      "country",
      null,
      null,
      "gdelt",
      "news.example",
      "https://news.example/a",
    ]);
  });
});

describe("rankHotspots and countryOptions", () => {
  it("ranks by count then name", () => {
    const ranked = rankHotspots([
      hotspot({ iso2: "UA", name: "Ukraine", count: 2 }),
      hotspot({ iso2: "TR", name: "Turkey", count: 5 }),
      hotspot({ iso2: "FR", name: "France", count: 2 }),
    ]);
    expect(ranked.map((h) => h.iso2)).toEqual(["TR", "FR", "UA"]);
  });

  it("offers real country names with ISO2 codes, sorted by name, without duplicates", () => {
    const options = countryOptions();
    expect(options.length).toBeGreaterThan(150);
    const names = options.map((o) => o.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(new Set(options.map((o) => o.iso2)).size).toBe(options.length);
  });
});

describe("countryValues with payload counts", () => {
  it("uses the full per-country counts when the payload carries them", () => {
    expect(countryValues([], { tr: 4, FR: 1, XX: 0 })).toEqual({ TR: 4, FR: 1 });
  });
});

describe("safeHttpUrl", () => {
  it("keeps plain http and https links", () => {
    expect(safeHttpUrl(" https://news.example/a ")).toBe("https://news.example/a");
    expect(safeHttpUrl("http://news.example/b")).toBe("http://news.example/b");
  });
  it("drops script, data and malformed links and empty values", () => {
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,hi")).toBeNull();
    expect(safeHttpUrl("not a url")).toBeNull();
    expect(safeHttpUrl("")).toBeNull();
    expect(safeHttpUrl(null)).toBeNull();
  });
});
