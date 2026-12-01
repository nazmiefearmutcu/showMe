import { describe, expect, it } from "vitest";
import {
  BREADTH_STRONG_MOVE_PCT,
  MAX_BREADTH_SYMBOLS,
  isPlaceholderQuoteSource,
  sessionRows,
  breadth,
  distanceFromSpotPct,
  latestAndChange,
  equalWeightMean,
  finiteOrNull,
  formatChangePct,
  macroPoints,
  normalizeSymbolList,
  optionsSnapshot,
  parseDateMs,
  parseSymbolInput,
  rankMovers,
  strikeWindow,
  ytdReturnPct,
} from "./widget-math";

describe("normalizeSymbolList", () => {
  it("uppercases, trims, drops invalid and duplicates, caps the list", () => {
    expect(
      normalizeSymbolList([" aapl ", "AAPL", "btc-usd", "bad symbol!", 7, ""]),
    ).toEqual(["AAPL", "BTC-USD"]);
    const many = Array.from({ length: 30 }, (_, i) => `S${i}`);
    expect(normalizeSymbolList(many)).toHaveLength(20);
  });

  it("returns an empty list for non-array input", () => {
    expect(normalizeSymbolList("AAPL")).toEqual([]);
    expect(normalizeSymbolList(undefined)).toEqual([]);
  });
});

describe("parseSymbolInput", () => {
  it("accepts a plausible ticker and rejects the rest", () => {
    expect(parseSymbolInput(" spy ")).toBe("SPY");
    expect(parseSymbolInput("^GSPC")).toBe("^GSPC");
    expect(parseSymbolInput("")).toBeNull();
    expect(parseSymbolInput("two words")).toBeNull();
  });
});

describe("finiteOrNull", () => {
  it("never turns a missing or non-finite value into zero", () => {
    expect(finiteOrNull(null)).toBeNull();
    expect(finiteOrNull(undefined)).toBeNull();
    expect(finiteOrNull("")).toBeNull();
    expect(finiteOrNull(Number.NaN)).toBeNull();
    expect(finiteOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(finiteOrNull("1.5")).toBe(1.5);
    expect(finiteOrNull(0)).toBe(0);
  });
});

describe("rankMovers", () => {
  it("ranks gainers and losers and never ranks unpriced symbols", () => {
    const r = rankMovers(
      [
        { symbol: "A", changePct: 1.5 },
        { symbol: "B", changePct: -2 },
        { symbol: "C", changePct: null },
        { symbol: "D", changePct: 0 },
        { symbol: "E", changePct: 3 },
      ],
      5,
    );
    expect(r.universe).toBe(5);
    expect(r.priced).toBe(4);
    expect(r.unpriced).toEqual(["C"]);
    expect(r.gainers.map((g) => g.symbol)).toEqual(["E", "A"]);
    expect(r.losers.map((l) => l.symbol)).toEqual(["B"]);
  });

  it("caps each list at topN", () => {
    const members = Array.from({ length: 8 }, (_, i) => ({
      symbol: `S${i}`,
      changePct: i + 1,
    }));
    expect(rankMovers(members, 3).gainers).toHaveLength(3);
  });

  it("reports nothing ranked when every member is unpriced", () => {
    const r = rankMovers([{ symbol: "X", changePct: null }]);
    expect(r.priced).toBe(0);
    expect(r.gainers).toEqual([]);
    expect(r.losers).toEqual([]);
  });
});

describe("breadth", () => {
  it("counts advancers, decliners and unchanged over the priced members only", () => {
    const b = breadth([
      { symbol: "A", changePct: 1 },
      { symbol: "B", changePct: -1 },
      { symbol: "C", changePct: 0 },
      { symbol: "D", changePct: null },
    ]);
    expect(b).toMatchObject({
      basket: 4,
      priced: 3,
      advancers: 1,
      decliners: 1,
      unchanged: 1,
    });
    expect(b.advanceShare).toBeCloseTo(1 / 3);
    expect(b.meanChangePct).toBeCloseTo(0);
  });

  it("returns a null share and mean when nothing is priced", () => {
    const b = breadth([{ symbol: "A", changePct: null }]);
    expect(b.advanceShare).toBeNull();
    expect(b.meanChangePct).toBeNull();
  });

  it("counts strong moves only beyond plus or minus 0.3 percent", () => {
    const b = breadth([
      { symbol: "A", changePct: 0.31 },
      { symbol: "B", changePct: 0.3 },
      { symbol: "C", changePct: 0.1 },
      { symbol: "D", changePct: -0.3 },
      { symbol: "E", changePct: -0.5 },
      { symbol: "F", changePct: null },
    ]);
    expect(BREADTH_STRONG_MOVE_PCT).toBe(0.3);
    expect(b.strongAdvancers).toBe(1);
    expect(b.strongDecliners).toBe(1);
    expect(b.advancers).toBe(3);
    expect(b.decliners).toBe(2);
  });

  it("reports zero strong moves when nothing is priced, never a gap as a move", () => {
    const b = breadth([{ symbol: "A", changePct: null }]);
    expect(b.strongAdvancers).toBe(0);
    expect(b.strongDecliners).toBe(0);
  });
});

describe("isPlaceholderQuoteSource", () => {
  it("flags offline template sources and leaves real or missing sources alone", () => {
    expect(isPlaceholderQuoteSource("showme_quote_template")).toBe(true);
    expect(isPlaceholderQuoteSource("Placeholder feed")).toBe(true);
    expect(isPlaceholderQuoteSource("showme_quotes")).toBe(false);
    expect(isPlaceholderQuoteSource("live quotes")).toBe(false);
    expect(isPlaceholderQuoteSource(null)).toBe(false);
  });
});

describe("ytdReturnPct", () => {
  const jan1 = (year: number) => Date.UTC(year, 0, 1) / 1000;

  it("uses the last close before 1 January as the base", () => {
    const bars = [
      { time: jan1(2026) - 86_400 * 2, close: 100 },
      { time: jan1(2026) - 86_400, close: 110 },
      { time: jan1(2026) + 86_400 * 10, close: 121 },
    ];
    expect(ytdReturnPct(bars, 2026)).toBeCloseTo(10);
  });

  it("is null without a bar from the previous year (no invented base)", () => {
    const bars = [{ time: jan1(2026) + 86_400, close: 50 }];
    expect(ytdReturnPct(bars, 2026)).toBeNull();
  });

  it("is null when there are no bars or the base is not positive", () => {
    expect(ytdReturnPct([], 2026)).toBeNull();
    expect(
      ytdReturnPct(
        [
          { time: jan1(2026) - 10, close: 0 },
          { time: jan1(2026) + 10, close: 5 },
        ],
        2026,
      ),
    ).toBeNull();
  });
});

describe("equalWeightMean", () => {
  it("averages only the reported values and says how many", () => {
    expect(equalWeightMean([1, null, 3])).toEqual({ mean: 2, reported: 2, total: 3 });
    expect(equalWeightMean([null])).toEqual({ mean: null, reported: 0, total: 1 });
  });
});

describe("parseDateMs and macroPoints", () => {
  it("parses plain dates as UTC midnight and rejects junk", () => {
    expect(parseDateMs("2026-01-02")).toBe(Date.UTC(2026, 0, 2));
    expect(parseDateMs("not a date")).toBeNull();
    expect(parseDateMs(undefined)).toBeNull();
  });

  it("keeps gaps as null, sorts by time and drops unparseable rows", () => {
    const pts = macroPoints([
      { date: "2026-03-01", value: "3.5" },
      { date: "2026-01-01", value: null },
      { date: "bad", value: 9 },
      { date: "2026-02-01", value: "." },
    ]);
    expect(pts.map((p) => p.v)).toEqual([null, null, 3.5]);
    expect(pts[0].t).toBe(Date.UTC(2026, 0, 1));
    expect(pts[2].t).toBe(Date.UTC(2026, 2, 1));
  });

  it("returns no points for missing rows", () => {
    expect(macroPoints(undefined)).toEqual([]);
  });
});

describe("optionsSnapshot", () => {
  it("reads the OMON payload and leaves missing fields null", () => {
    const s = optionsSnapshot({
      underlier: "SPY",
      expiry: "2026-12-18",
      spot: 500,
      pcr: { pcr_oi: 0.9 },
      max_pain: { max_pain_strike: 495 },
      summary: { atm_iv: 0.18, total_call_oi: 100 },
      atm_strike: 500,
    });
    expect(s).toMatchObject({
      underlier: "SPY",
      spot: 500,
      pcrOi: 0.9,
      maxPain: 495,
      atmIv: 0.18,
      callOi: 100,
      putOi: null,
    });
  });

  it("returns all nulls for a non-object payload", () => {
    const s = optionsSnapshot(null);
    expect(s.pcrOi).toBeNull();
    expect(s.maxPain).toBeNull();
    expect(s.atmIv).toBeNull();
  });
});

describe("strikeWindow", () => {
  const rows = Array.from({ length: 41 }, (_, i) => ({ strike: 400 + i * 5 }));

  it("keeps the strikes around ATM and excludes the wings", () => {
    const w = strikeWindow(rows, 500, 3);
    expect(w.map((r) => r.strike)).toEqual([485, 490, 495, 500, 505, 510, 515]);
  });

  it("returns every sorted strike when ATM is unknown", () => {
    const shuffled = [{ strike: 20 }, { strike: 10 }];
    expect(strikeWindow(shuffled, null, 3).map((r) => r.strike)).toEqual([10, 20]);
  });

  it("clamps at the ends of the chain", () => {
    expect(strikeWindow(rows, 400, 2).map((r) => r.strike)).toEqual([400, 405, 410]);
  });
});

describe("formatChangePct", () => {
  it("signs positive moves and shows a dash for missing values", () => {
    expect(formatChangePct(1.234)).toBe("+1.23%");
    expect(formatChangePct(-0.5)).toBe("-0.50%");
    expect(formatChangePct(0)).toBe("0.00%");
    expect(formatChangePct(null)).toBe("—");
    expect(formatChangePct(Number.NaN)).toBe("—");
  });
});

describe("latestAndChange", () => {
  it("reports the latest value and its change, skipping gaps", () => {
    const r = latestAndChange([
      { t: 1, v: 10 },
      { t: 2, v: 12 },
      { t: 3, v: null },
    ]);
    expect(r.latest).toEqual({ t: 2, v: 12 });
    expect(r.change).toBe(2);
  });

  it("has no change with a single observation and nothing with no data", () => {
    expect(latestAndChange([{ t: 1, v: 5 }]).change).toBeNull();
    expect(latestAndChange([{ t: 1, v: null }])).toEqual({ latest: null, change: null });
  });
});

describe("distanceFromSpotPct", () => {
  it("is signed and null when a side is missing", () => {
    expect(distanceFromSpotPct(495, 500)).toBeCloseTo(-1);
    expect(distanceFromSpotPct(505, 500)).toBeCloseTo(1);
    expect(distanceFromSpotPct(null, 500)).toBeNull();
    expect(distanceFromSpotPct(495, 0)).toBeNull();
  });
});

describe("market pulse session rows", () => {
  const REQ = [
    { mic: "XLON", label: "LSE" },
    { mic: "XNSE", label: "NSE" },
  ];

  it("marks an open venue and names its next close", () => {
    const rows = sessionRows(
      REQ,
      [{ mic: "XLON", is_open_now: true, next_close_utc: "2026-11-30T16:30:00Z" }],
      "ok",
    );
    expect(rows[0]).toEqual({
      mic: "XLON",
      label: "LSE",
      state: "open",
      nextChangeUtc: "2026-11-30T16:30:00Z",
      nextChangeKind: "closes",
    });
  });

  it("marks a closed venue and names its next open", () => {
    const rows = sessionRows(
      REQ,
      [{ mic: "XLON", is_open_now: false, next_open_utc: "2026-12-01T08:00:00Z" }],
      "ok",
    );
    expect(rows[0]).toMatchObject({ state: "closed", nextChangeKind: "opens" });
  });

  it("never guesses a venue the calendar did not return", () => {
    const rows = sessionRows(REQ, [], "ok");
    expect(rows[1]).toMatchObject({ state: "not-calendared", nextChangeUtc: null });
  });

  it("reports loading and unavailable rather than open or closed", () => {
    expect(sessionRows(REQ, null, "loading").map((r) => r.state)).toEqual([
      "loading",
      "loading",
    ]);
    expect(sessionRows(REQ, null, "unavailable").map((r) => r.state)).toEqual([
      "unavailable",
      "unavailable",
    ]);
    expect(sessionRows(REQ, [{ mic: "XLON", is_open_now: true }], "unavailable")[0].state).toBe(
      "unavailable",
    );
  });

  it("leaves the boundary null when the calendar gives no instant", () => {
    const rows = sessionRows(REQ, [{ mic: "XLON", is_open_now: true }], "ok");
    expect(rows[0]).toMatchObject({ state: "open", nextChangeUtc: null, nextChangeKind: null });
  });
});

describe("breadth basket cap", () => {
  it("allows the 50-name breadth basket plus room to edit", () => {
    expect(MAX_BREADTH_SYMBOLS).toBeGreaterThanOrEqual(50);
    const names = Array.from({ length: 55 }, (_, i) => `N${i}`);
    expect(normalizeSymbolList(names, MAX_BREADTH_SYMBOLS)).toHaveLength(55);
  });
});
