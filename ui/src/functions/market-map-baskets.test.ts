import { describe, expect, it } from "vitest";
import {
  availableWeights,
  basketsToMapPayload,
  layoutMap,
  medianChange,
  normalizeMapRows,
} from "./market-map-model";

const ROWS = [
  {
    basket: "india",
    basket_label: "India NSE large caps",
    country: "IN",
    symbol: "RELIANCE.NS",
    name: "Reliance Industries",
    last: 2900.5,
    change_pct: 1.25,
    volume: 1000,
    currency: "INR",
    source: "yahoo_chart",
    fetched_at: "2026-11-29T10:00:00+00:00",
    error: null,
  },
  {
    basket: "india",
    basket_label: "India NSE large caps",
    country: "IN",
    symbol: "TCS.NS",
    name: "TCS",
    last: null,
    change_pct: null,
    volume: null,
    currency: null,
    source: null,
    fetched_at: null,
    error: "no live quote",
  },
  {
    basket: "china_adr",
    basket_label: "China ADRs (US listings)",
    country: "CN",
    symbol: "BABA",
    name: "Alibaba",
    last: 80,
    change_pct: -2,
    volume: 5,
    currency: "USD",
    source: "yahoo_chart",
    fetched_at: "2026-11-29T10:00:00+00:00",
    error: null,
  },
];

describe("basketsToMapPayload", () => {
  it("maps each basket name to a sector tile and keeps unpriced names as gaps", () => {
    const payload = basketsToMapPayload({
      status: "ok",
      rows: ROWS,
      summary: { listed: 3 },
      warnings: ["1 of 3 names returned no quote."],
    });
    const rows = normalizeMapRows(payload.rows);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.sector)).toEqual([
      "India NSE large caps",
      "India NSE large caps",
      "China ADRs (US listings)",
    ]);
    expect(rows[1].last).toBeNull();
    expect(rows[1].change_pct).toBeNull();
    expect(rows[1].quote_type).toBe("unavailable");
    expect(rows[0]).toMatchObject({
      symbol: "RELIANCE.NS",
      country: "IN",
      last: 2900.5,
      change_pct: 1.25,
      change_pct_period: "1D",
    });
    expect(payload.warnings).toEqual(["1 of 3 names returned no quote."]);
    expect(payload.coverage).toMatchObject({
      listed: 2,
      expected: 3,
      quoted: 2,
      complete: false,
    });
    expect(payload.view).toBe("baskets");
  });

  it("uses equal tiles only: basket rows carry no market cap, so weights are never invented", () => {
    const rows = normalizeMapRows(basketsToMapPayload({ status: "ok", rows: ROWS }).rows);
    expect(availableWeights(rows)).toEqual(["equal"]);
    const layout = layoutMap(rows, "equal", "none", 600, 400);
    expect(layout.tiles).toHaveLength(3);
  });

  it("reports an unavailable basket answer as a reason, with no rows invented", () => {
    const payload = basketsToMapPayload({
      status: "provider_unavailable",
      rows: [{ basket: "japan", symbol: "7203.T", last: null, change_pct: null }],
    });
    expect(payload.status).toBe("provider_unavailable");
    expect(payload.reason).toBe("No basket quote is available right now.");
    expect(normalizeMapRows(payload.rows)[0].last).toBeNull();
  });

  it("returns an empty, explained payload for a missing or malformed answer", () => {
    expect(basketsToMapPayload(undefined)).toMatchObject({
      rows: [],
      reason: "No basket names are listed.",
    });
    expect(basketsToMapPayload({ rows: [{ symbol: "" }, null] }).rows).toEqual([]);
  });
});

describe("medianChange", () => {
  const row = (change_pct: number | null) =>
    ({ id: String(change_pct), symbol: "X", name: "X", country: "", sector: "S", last: null, change_pct,
      change_pct_period: "1D", quote_type: "equity", market_cap: null, market_cap_currency: null,
      currency: null, volume: null, dollar_volume: null, as_of: null, source: "test" }) as Parameters<typeof layoutMap>[0][number];

  it("returns the middle change for an odd count and the mean of the two middle changes for an even count", () => {
    expect(medianChange([row(1), row(-2), row(5)])).toBe(1);
    expect(medianChange([row(1), row(-2), row(5), row(3)])).toBe(2);
  });

  it("ignores missing changes and returns null when no change is reported (never zero)", () => {
    expect(medianChange([row(null), row(2)])).toBe(2);
    expect(medianChange([row(null)])).toBeNull();
    expect(medianChange([])).toBeNull();
  });
});
