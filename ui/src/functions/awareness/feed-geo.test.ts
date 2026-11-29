import { describe, expect, it } from "vitest";
import {
  GEO_POINT_PREFIX,
  coveragePct,
  geoKeyLabel,
  geoSummary,
  pointKey,
  resolveCountry,
  rowMatchesGeo,
  rowPlacement,
} from "./feed-geo";
import type { NewsRow } from "./news-types";

function row(over: Partial<NewsRow> & { id: string }): NewsRow {
  return {
    title: `Headline ${over.id}`,
    url: `https://news.example/${over.id}`,
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-28T10:00:00Z",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 50,
    quality_label: "premium",
    quality_score: 90,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
    ...over,
  } as NewsRow;
}

describe("resolveCountry", () => {
  it("resolves ISO alpha-2, alpha-3 and names to the bundled country, and nothing else", () => {
    expect(resolveCountry("US")?.iso3).toBe("USA");
    expect(resolveCountry("usa")?.iso2).toBe("US");
    expect(resolveCountry("Germany")?.iso2).toBe("DE");
    expect(resolveCountry("Atlantis")).toBeNull();
    expect(resolveCountry("")).toBeNull();
    expect(resolveCountry(undefined)).toBeNull();
  });
});

describe("geoSummary", () => {
  it("counts each story once per country and reports the located share", () => {
    const rows = [
      row({ id: "a", countries: ["US", "US"], sentiment_score: 0.4 }),
      row({ id: "b", countries: ["US"], sentiment_score: -0.2 }),
      row({ id: "c", countries: ["DE"] }),
      row({ id: "d", countries: [] }),
    ];
    const geo = geoSummary(rows);
    expect(geo.total).toBe(4);
    expect(geo.located).toBe(3);
    expect(geo.coverage).toBeCloseTo(0.75);
    expect(coveragePct(geo)).toBe("75%");
    const us = geo.countries.find((c) => c.iso2 === "US");
    expect(us?.count).toBe(2);
    expect(us?.meanTone).toBeCloseTo(0.1);
    expect(us?.centroid).not.toBeNull();
    expect(geo.countries[0].iso2).toBe("US");
  });

  it("uses country and location entities, matched by code or name, and leaves unknown places out", () => {
    const rows = [
      row({
        id: "e",
        entities: [
          { type: "location", id: "Japan", name: "Japan" },
          { type: "org", id: "Mars Corp", name: "Mars Corp" },
        ],
      }),
      row({ id: "f", entities: [{ type: "gpe", id: "XX", name: "Nowhere" }] }),
    ];
    const geo = geoSummary(rows);
    expect(geo.countries.map((c) => c.iso2)).toEqual(["JP"]);
    expect(geo.located).toBe(1);
  });

  it("never places a location named like an ambiguous state or city as the country", () => {
    const geo = geoSummary([
      row({ id: "atl", entities: [{ type: "location", id: "Georgia", name: "Georgia" }] }),
      row({ id: "cty", entities: [{ type: "location", id: "loc-atl", name: "Georgia" }] }),
    ]);
    expect(geo.countries).toEqual([]);
    expect(geo.located).toBe(0);
  });

  it("still places Georgia when the entity is typed as a country or the ISO code is given", () => {
    const typed = geoSummary([
      row({ id: "c1", entities: [{ type: "country", id: "GE", name: "Georgia" }] }),
    ]);
    expect(typed.countries.map((c) => c.iso2)).toEqual(["GE"]);
    const code = geoSummary([row({ id: "c2", countries: ["GE"] })]);
    expect(code.countries.map((c) => c.iso2)).toEqual(["GE"]);
  });

  it("keys a coordinate cell the same on either side of zero", () => {
    expect(pointKey(-0.04, 10)).toBe(pointKey(0.04, 10));
    expect(pointKey(-0.04, 10)).toBe("0.0,10.0");
  });

  it("places coordinate-only stories as points and counts them as located", () => {
    const geo = geoSummary([
      row({ id: "p", lat: 51.5, lon: -0.12, sentiment_score: 0.5 }),
      row({ id: "q", lat: 51.5001, lon: -0.1201 }),
      row({ id: "r", lat: 999, lon: 10 }),
    ]);
    expect(geo.located).toBe(2);
    expect(geo.points).toHaveLength(1);
    expect(geo.points[0].count).toBe(2);
    // The second story carries the fixture default score 0, so the mean is (0.5 + 0) / 2.
    expect(geo.points[0].meanTone).toBeCloseTo(0.25);
  });

  it("keeps the tone null when no story in a country is scored, never zero", () => {
    const geo = geoSummary([
      row({ id: "a", countries: ["FR"], sentiment: "neutral", sentiment_score: NaN }),
    ]);
    expect(geo.countries[0].meanTone).toBeNull();
  });

  it("reports no coverage when there are no stories at all", () => {
    const geo = geoSummary([]);
    expect(geo.coverage).toBeNull();
    expect(coveragePct(geo)).toBe("—");
    expect(geo.countries).toEqual([]);
  });
});

describe("geo filter keys", () => {
  it("matches a coordinate cell at the map's one-decimal precision and nothing without coordinates", () => {
    const at = row({ id: "1", lat: 41.01, lon: 28.97 });
    expect(rowMatchesGeo(at, `${GEO_POINT_PREFIX}41.0,29.0`)).toBe(true);
    expect(rowMatchesGeo(at, `${GEO_POINT_PREFIX}40.0,29.0`)).toBe(false);
    expect(rowMatchesGeo(row({ id: "2", lat: null, lon: 28.9 }), `${GEO_POINT_PREFIX}41.0,29.0`)).toBe(false);
    expect(rowMatchesGeo(row({ id: "3", lat: 200, lon: 10 }), `${GEO_POINT_PREFIX}90.0,10.0`)).toBe(false);
  });

  it("matches a country key against the countries the row is placed in, by code or name", () => {
    const byEntityName = row({
      id: "1",
      entities: [{ type: "country", id: "x", name: "Germany" }],
    });
    expect(rowMatchesGeo(byEntityName, "DE")).toBe(true);
    expect(rowMatchesGeo(byEntityName, "FR")).toBe(false);
  });

  it("places the row's own coordinates and countries through rowPlacement, and labels geo keys", () => {
    const placed = row({ id: "1", countries: ["JP"], lat: 35.7, lon: 139.7 });
    expect(rowPlacement(placed)).toEqual({
      countries: [{ iso2: "JP", name: "Japan" }],
      point: { lat: 35.7, lon: 139.7 },
    });
    expect(rowPlacement(row({ id: "2" }))).toEqual({ countries: [], point: null });
    expect(geoKeyLabel(`${GEO_POINT_PREFIX}35.7,139.7`)).toBe("Stories at 35.7,139.7");
    expect(geoKeyLabel("JP")).toBe("JP");
  });
});
