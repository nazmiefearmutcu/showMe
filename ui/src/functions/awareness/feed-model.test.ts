import { describe, expect, it } from "vitest";
import {
  CRITICAL_IMPORTANCE,
  buildFeedView,
  countNew,
  criticalRows,
  aggregateTags,
  entitySummary,
  heldMatches,
  nextLimit,
  newestPublished,
  priorityOf,
  refreshMs,
  rowMatchesEntity,
  sentimentShare,
  sortRows,
  withRows,
} from "./feed-model";
import type { NewsRow } from "./news-types";

function row(over: Partial<NewsRow> & { id: string }): NewsRow {
  return {
    title: `Story ${over.id}`,
    url: `https://news.example/${over.id}`,
    publisher: "Wire",
    publisher_tier: 2,
    published_at: "2026-11-29T10:00:00Z",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 50,
    quality_label: "standard",
    quality_score: 60,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
    publisher_id: null,
    publisher_domain: null,
    ...over,
  } as NewsRow;
}

describe("priorityOf", () => {
  it("labels by importance thresholds and treats a missing score as routine", () => {
    expect(priorityOf(CRITICAL_IMPORTANCE)).toBe("critical");
    expect(priorityOf(84.9)).toBe("high");
    expect(priorityOf(70)).toBe("high");
    expect(priorityOf(69.9)).toBe("routine");
    expect(priorityOf(null)).toBe("unscored");
    expect(priorityOf(Number.NaN)).toBe("unscored");
  });
});

describe("sortRows", () => {
  const rows = [
    row({
      id: "a",
      published_at: "2026-11-29T08:00:00Z",
      importance: 40,
      publisher_tier: 3,
    }),
    row({
      id: "b",
      published_at: "2026-11-29T10:00:00Z",
      importance: 90,
      publisher_tier: 1,
    }),
    row({
      id: "c",
      published_at: "2026-11-29T09:00:00Z",
      importance: 90,
      publisher_tier: 5,
    }),
    row({ id: "d", published_at: "not a date", importance: 10, publisher_tier: 9 }),
  ];

  it("sorts newest first and ranks unparseable times last", () => {
    expect(sortRows(rows, "newest").map((r) => r.id)).toEqual(["b", "c", "a", "d"]);
  });

  it("sorts by importance then recency, with missing importance last", () => {
    expect(sortRows(rows, "importance").map((r) => r.id)).toEqual(["b", "c", "a", "d"]);
  });

  it("sorts by publisher tier (1 is strongest) and leaves unknown tiers last", () => {
    expect(sortRows(rows, "tier").map((r) => r.id)).toEqual(["b", "a", "c", "d"]);
  });

  it("keeps the backend order for ties and never mutates the input", () => {
    const tied = [row({ id: "x" }), row({ id: "y" })];
    expect(sortRows(tied, "newest").map((r) => r.id)).toEqual(["x", "y"]);
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("criticalRows", () => {
  it("keeps stories at importance 85 and up, most important first", () => {
    const out = criticalRows([
      row({ id: "low", importance: 60 }),
      row({ id: "c1", importance: 88 }),
      row({ id: "c2", importance: 95 }),
    ]);
    expect(out.map((r) => r.id)).toEqual(["c2", "c1"]);
  });
});

describe("sentimentShare", () => {
  it("counts only rows with a label and a finite score, and averages those scores", () => {
    const share = sentimentShare([
      row({ id: "1", sentiment: "positive", sentiment_score: 0.5 }),
      row({ id: "2", sentiment: "negative", sentiment_score: -0.25 }),
      row({ id: "3", sentiment: "neutral", sentiment_score: 0 }),
      row({ id: "4", sentiment: "positive", sentiment_score: Number.NaN }),
    ]);
    expect(share.scored).toBe(3);
    expect(share.positive).toBe(1);
    expect(share.negative).toBe(1);
    expect(share.neutral).toBe(1);
    expect(share.mean).toBeCloseTo((0.5 - 0.25 + 0) / 3);
  });

  it("reports a null mean when nothing is scored instead of zero", () => {
    expect(sentimentShare([row({ id: "1", sentiment_score: Number.NaN })]).mean).toBeNull();
  });
});

describe("entitySummary", () => {
  it("counts rows per organisation, person and country and ignores other entity types", () => {
    const summary = entitySummary([
      row({
        id: "1",
        countries: ["US", "US"],
        entities: [
          { type: "org", id: "fed", name: "Federal Reserve" },
          { type: "person", id: "powell", name: "Jerome Powell" },
          { type: "equity", id: "AAPL" },
        ],
      }),
      row({
        id: "2",
        countries: ["DE"],
        entities: [{ type: "org", id: "fed", name: "Federal Reserve" }],
      }),
    ]);
    expect(summary.organisations).toEqual([
      { key: "fed", name: "Federal Reserve", count: 2, meanTone: 0 },
    ]);
    expect(summary.people).toEqual([
      { key: "powell", name: "Jerome Powell", count: 1, meanTone: 0 },
    ]);
    // Equal counts fall back to name order.
    expect(summary.countries).toEqual([
      { key: "DE", name: "DE", count: 1, meanTone: 0 },
      { key: "US", name: "US", count: 1, meanTone: 0 },
    ]);
  });

  it("ranks tickers from the symbols of the visible rows, with mean tone over scored rows", () => {
    const summary = entitySummary([
      row({ id: "1", symbols: ["AAPL", "MSFT"], sentiment: "positive", sentiment_score: 0.5 }),
      row({ id: "2", symbols: ["AAPL"], sentiment: "negative", sentiment_score: 0.1 }),
      row({ id: "3", symbols: ["AAPL", "AAPL"], sentiment: "positive", sentiment_score: Number.NaN }),
    ]);
    expect(summary.tickers[0]).toEqual({ key: "AAPL", name: "AAPL", count: 3, meanTone: 0.2 });
    expect(summary.tickers[1]).toEqual({ key: "MSFT", name: "MSFT", count: 1, meanTone: 0.5 });
  });

  it("gives a null mean tone when no tagged row is scored", () => {
    const [top] = aggregateTags(
      [row({ id: "1", sentiment_score: Number.NaN })],
      () => [{ key: "x", name: "X" }],
    );
    expect(top).toEqual({ key: "x", name: "X", count: 1, meanTone: null });
  });

  it("counts a row once per tag key", () => {
    const [top] = aggregateTags([row({ id: "1" })], () => [
      { key: "k", name: "K" },
      { key: "k", name: "K" },
    ]);
    expect(top.count).toBe(1);
  });

  it("matches a filter key against country codes and entity ids", () => {
    const r = row({ id: "1", countries: ["JP"], entities: [{ type: "org", id: "boj" }] });
    expect(rowMatchesEntity(r, "JP")).toBe(true);
    expect(rowMatchesEntity(r, "boj")).toBe(true);
    expect(rowMatchesEntity(r, "fed")).toBe(false);
  });

  it("matches a geo key: a placed country, or the coordinate cell of a located story", () => {
    const placed = row({ id: "1", entities: [{ type: "country", id: "x", name: "Germany" }] });
    expect(rowMatchesEntity(placed, "DE")).toBe(true);
    const located = row({ id: "2", lat: 41.02, lon: 28.96 });
    expect(rowMatchesEntity(located, "pt:41.0,29.0")).toBe(true);
    expect(rowMatchesEntity(located, "pt:10.0,10.0")).toBe(false);
  });

  it("filters the visible rows to a coordinate cell through buildFeedView", () => {
    const rows = [
      row({ id: "a", lat: 41.02, lon: 28.96 }),
      row({ id: "b", lat: 35.7, lon: 139.7 }),
      row({ id: "c" }),
    ];
    const view = buildFeedView(rows, {
      sort: "newest",
      heldSymbols: [],
      heldOn: false,
      entityKey: "pt:41.0,29.0",
    });
    expect(view.rows.map((r) => r.id)).toEqual(["a"]);
  });
});

describe("heldMatches", () => {
  it("returns rows that mention a held symbol and a count per held symbol", () => {
    const rows = [
      row({ id: "1", symbols: ["AAPL", "MSFT"] }),
      row({ id: "2", symbols: ["TSLA"] }),
      row({ id: "3", symbols: ["aapl"] }),
    ];
    const out = heldMatches(rows, ["AAPL", " msft ", "NVDA"]);
    expect(out.rows.map((r) => r.id)).toEqual(["1", "3"]);
    expect(out.counts).toEqual({ AAPL: 2, MSFT: 1 });
  });
});

describe("new-story counter helpers", () => {
  const rows = [
    row({ id: "new", published_at: "2026-11-29T12:00:00Z" }),
    row({ id: "old", published_at: "2026-11-29T09:00:00Z" }),
  ];

  it("finds the newest parseable timestamp", () => {
    expect(newestPublished(rows)).toBe("2026-11-29T12:00:00Z");
    expect(newestPublished([])).toBeNull();
  });

  it("counts only stories newer than the last seen time, and nothing when unseen", () => {
    expect(countNew(rows, "2026-11-29T10:00:00Z")).toBe(1);
    expect(countNew(rows, null)).toBe(0);
    expect(countNew(rows, "garbage")).toBe(0);
  });
});

describe("refresh and paging", () => {
  it("maps the refresh option to milliseconds and 0 for off", () => {
    expect(refreshMs("0")).toBe(0);
    expect(refreshMs("60")).toBe(60_000);
    expect(refreshMs("1800")).toBe(1_800_000);
    expect(refreshMs("nonsense")).toBe(0);
  });

  it("steps the limit by 50 and caps it at 200", () => {
    expect(nextLimit(50)).toBe(100);
    expect(nextLimit(180)).toBe(200);
    expect(nextLimit(200)).toBe(200);
  });
});

describe("buildFeedView and withRows", () => {
  const rows = [
    row({ id: "a", symbols: ["AAPL"], published_at: "2026-11-29T08:00:00Z" }),
    row({ id: "b", symbols: ["TSLA"], published_at: "2026-11-29T11:00:00Z" }),
    row({
      id: "c",
      symbols: ["AAPL"],
      countries: ["US"],
      published_at: "2026-11-29T10:00:00Z",
    }),
  ];

  it("applies the held filter, then the entity filter, then the sort", () => {
    const view = buildFeedView(rows, {
      sort: "newest",
      heldSymbols: ["AAPL"],
      heldOn: true,
      entityKey: "US",
    });
    expect(view.rows.map((r) => r.id)).toEqual(["c"]);
    expect(view.holdingCounts).toEqual({ AAPL: 2 });
  });

  it("keeps holding counts from all rows even when the held filter is off", () => {
    const view = buildFeedView(rows, {
      sort: "newest",
      heldSymbols: ["AAPL"],
      heldOn: false,
      entityKey: null,
    });
    expect(view.rows).toHaveLength(3);
    expect(view.holdingCounts).toEqual({ AAPL: 2 });
  });

  it("replaces only the rows of a function result", () => {
    const data = { status: "ok", data: { status: "ok", rows, count: 3 } } as never;
    const next = withRows(data, [rows[0]]) as unknown as {
      data: { rows: NewsRow[]; count: number };
    };
    expect(next.data.rows.map((r) => r.id)).toEqual(["a"]);
    expect(next.data.count).toBe(3);
    expect(withRows(undefined, rows)).toBeUndefined();
  });
});
