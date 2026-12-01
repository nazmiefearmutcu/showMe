/**
 * Parity with the NSIG trending board: the feed summary's ticker counts and mean tone must match
 * the backend's numbers for the same stories. Both sides read the golden fixture
 * backend/tests/fixtures/news_tone_parity.json (also checked by backend/tests/test_news_tone_parity.py).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { aggregateTags, entitySummary, signedTone } from "./feed-model";
import type { NewsRow } from "./news-types";

interface FixtureRow {
  id: string;
  symbols: string[];
  sentiment: string;
  sentiment_score: number | null;
}
interface Fixture {
  rows: FixtureRow[];
  expected_tickers: Record<string, { mentions: number; mean_tone: number | null }>;
}

// Vitest runs from the ui/ folder (see the repo test commands), so the repo root is one level up.
const fixture: Fixture = JSON.parse(
  readFileSync(
    resolve(process.cwd(), "../backend/tests/fixtures/news_tone_parity.json"),
    "utf8",
  ),
) as Fixture;

function toRow(r: FixtureRow): NewsRow {
  return {
    id: r.id,
    title: r.id,
    url: null,
    publisher: "Wire",
    publisher_tier: 2,
    published_at: "2026-11-29T10:00:00Z",
    symbols: r.symbols,
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: r.sentiment,
    sentiment_score: r.sentiment_score,
    importance: 50,
    quality_label: "standard",
    quality_score: 60,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
    publisher_id: null,
    publisher_domain: null,
  } as unknown as NewsRow;
}

describe("news tone parity with the NSIG trending board", () => {
  const rows = fixture.rows.map(toRow);
  const tickers = entitySummary(rows, 50).tickers;

  it("reproduces the shared mentions and mean tone for every fixture ticker", () => {
    for (const [symbol, expected] of Object.entries(fixture.expected_tickers)) {
      const hit = tickers.find((t) => t.key === symbol);
      expect(hit, symbol).toBeDefined();
      expect(hit?.count, symbol).toBe(expected.mentions);
      if (expected.mean_tone === null) {
        expect(hit?.meanTone, symbol).toBeNull();
      } else {
        expect(hit?.meanTone, symbol).toBeCloseTo(expected.mean_tone, 3);
      }
    }
  });

  it("uses the same tone for each row as the backend rule", () => {
    expect(signedTone(toRow(fixture.rows[2]))).toBe(0);
    expect(signedTone(toRow(fixture.rows[3]))).toBeNull();
    expect(signedTone(toRow(fixture.rows[4]))).toBeNull();
  });

  it("gives a neutral-labelled story zero tone even when its score is non-zero", () => {
    const [top] = aggregateTags([toRow(fixture.rows[2])], () => [{ key: "x", name: "X" }]);
    expect(top.meanTone).toBe(0);
  });
});
