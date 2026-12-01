/**
 * NSIG trending board model. The board is aggregated from the window stories with the shared
 * feed aggregator, so it must reproduce the golden fixture that the backend nsig._trending is
 * also checked against (backend/tests/fixtures/news_tone_parity.json).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { trendingBoard, type NSIGWindowStory } from "./nsig-board";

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

// Vitest runs from the ui/ folder, so the repo root is one level up.
const fixture: Fixture = JSON.parse(
  readFileSync(
    resolve(process.cwd(), "../backend/tests/fixtures/news_tone_parity.json"),
    "utf8",
  ),
) as Fixture;

function story(overrides: Partial<NSIGWindowStory> & { id: string }): NSIGWindowStory {
  return {
    title: overrides.id,
    url: `https://news.example/${overrides.id}`,
    publisher: "Wire",
    published_at: "2026-11-29T10:00:00+00:00",
    symbols: [],
    sentiment: "neutral",
    sentiment_score: 0,
    ...overrides,
  };
}

describe("trendingBoard", () => {
  it("reproduces the shared golden fixture for mentions and mean tone", () => {
    const stories: NSIGWindowStory[] = fixture.rows.map((r) =>
      story({
        id: r.id,
        symbols: r.symbols,
        sentiment: r.sentiment,
        sentiment_score: r.sentiment_score,
      }),
    );
    const board = new Map(trendingBoard(stories, null).map((row) => [row.symbol, row]));
    for (const [symbol, expected] of Object.entries(fixture.expected_tickers)) {
      const row = board.get(symbol);
      expect(row, symbol).toBeDefined();
      expect(row?.mentions, symbol).toBe(expected.mentions);
      if (expected.mean_tone === null) {
        expect(row?.mean_tone, symbol).toBeNull();
      } else {
        expect(row?.mean_tone ?? Number.NaN, symbol).toBeCloseTo(expected.mean_tone, 3);
      }
    }
  });

  it("scores each ticker as mentions times (1 + |unrounded mean tone|), as the backend does", () => {
    // AAPL on the fixture: 4 mentions, scored tones +0.5, -0.3, 0 -> mean 0.2 / 3.
    // Backend score: 4 * (1 + 0.066666...) = 4.266666... -> 4.267. Using the rounded tone
    // (0.067) would give 4.268, which disagrees with nsig._trending.
    const stories: NSIGWindowStory[] = fixture.rows.map((r) =>
      story({
        id: r.id,
        symbols: r.symbols,
        sentiment: r.sentiment,
        sentiment_score: r.sentiment_score,
      }),
    );
    const aapl = trendingBoard(stories, null).find((row) => row.symbol === "AAPL");
    expect(aapl?.score).toBe(4.267);
  });

  it("counts each ticker once per story and ranks the most-mentioned first", () => {
    const board = trendingBoard(
      [
        story({ id: "a", symbols: ["NVDA", "AMD"] }),
        story({ id: "b", symbols: ["NVDA", "NVDA"] }),
        story({ id: "c", symbols: ["AMD"] }),
        story({ id: "d", symbols: ["NVDA"] }),
      ],
      null,
    );
    expect(board.map((r) => [r.symbol, r.mentions])).toEqual([
      ["NVDA", 3],
      ["AMD", 2],
    ]);
  });

  it("reports bullish and bearish counts from the story labels, never from the tone", () => {
    const board = trendingBoard(
      [
        story({ id: "a", symbols: ["TSLA"], sentiment: "positive", sentiment_score: 0.9 }),
        story({ id: "b", symbols: ["TSLA"], sentiment: "negative", sentiment_score: 0.2 }),
        story({ id: "c", symbols: ["TSLA"], sentiment: "neutral", sentiment_score: 0.4 }),
      ],
      null,
    );
    expect(board[0]).toMatchObject({ symbol: "TSLA", bullish: 1, bearish: 1, mentions: 3 });
    expect(board[0].mean_tone).toBeCloseTo((0.9 - 0.2 + 0) / 3, 3);
  });

  it("keeps a missing score as a gap: a ticker with only unscored stories has a null tone", () => {
    const board = trendingBoard(
      [story({ id: "a", symbols: ["IBM"], sentiment: "positive", sentiment_score: null })],
      null,
    );
    expect(board[0]).toMatchObject({ symbol: "IBM", mentions: 1, mean_tone: null });
  });

  it("computes the change from the previous-window counts for every ticker", () => {
    const board = trendingBoard(
      [story({ id: "a", symbols: ["NVDA"] }), story({ id: "b", symbols: ["NVDA"] })],
      { NVDA: 1 },
    );
    expect(board[0]).toMatchObject({ previous_mentions: 1, change: 1 });
  });

  it("treats a ticker absent from the previous window as zero previous mentions", () => {
    const board = trendingBoard([story({ id: "a", symbols: ["ARM"] })], { NVDA: 4 });
    expect(board[0]).toMatchObject({ previous_mentions: 0, change: 1 });
  });

  it("reports the change as null, not zero, when previous counts are not reported", () => {
    const board = trendingBoard([story({ id: "a", symbols: ["ARM"] })], null);
    expect(board[0]).toMatchObject({ previous_mentions: null, change: null });
  });

  it("uses the newest story with a valid timestamp as the latest headline", () => {
    const board = trendingBoard(
      [
        story({ id: "old", symbols: ["META"], published_at: "2026-11-28T10:00:00+00:00" }),
        story({ id: "new", symbols: ["META"], published_at: "2026-11-29T12:00:00+00:00" }),
        story({ id: "bad", symbols: ["META"], published_at: "not a date" }),
      ],
      null,
    );
    expect(board[0].latest_headline?.id).toBe("new");
    expect(board[0].latest_headline?.url).toBe("https://news.example/new");
  });

  it("caps the board at the limit", () => {
    const stories = ["A", "B", "C", "D"].map((sym, i) =>
      story({ id: `s${i}`, symbols: [sym] }),
    );
    expect(trendingBoard(stories, null, 2)).toHaveLength(2);
  });

  it("returns an empty board for an empty window instead of inventing rows", () => {
    expect(trendingBoard([], {})).toEqual([]);
  });
});
