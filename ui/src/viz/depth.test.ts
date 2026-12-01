import { describe, expect, it } from "vitest";
import {
  aggregateTrades,
  autoRangePct,
  bestAsk,
  bestBid,
  buildDepthScene,
  buildTape,
  clipToRange,
  cumulate,
  depthAtBps,
  distanceBps,
  formatPrice,
  formatTapeTime,
  imbalance,
  levelAt,
  midPrice,
  normalizeTrades,
  sanitizeBook,
  spread,
  spreadBps,
  stepLevelAt,
  tickRuleSides,
  tradeStats,
  type TapeTrade,
} from "./depth";

describe("sanitizeBook", () => {
  it("drops unusable levels, merges equal prices and sorts each side", () => {
    const book = sanitizeBook(
      [
        [99, 1],
        [100, 2],
        [100, 3],
        [Number.NaN, 4],
        [98, 0],
        [97, -1],
        [Number.POSITIVE_INFINITY, 1],
        [-5, 1],
        [96, Number.NaN],
      ],
      [
        [102, 1],
        [101, 2],
        [Number.NEGATIVE_INFINITY, 2],
      ],
    );
    expect(book.bids).toEqual([
      { price: 100, size: 5 },
      { price: 99, size: 1 },
    ]);
    expect(book.asks).toEqual([
      { price: 101, size: 2 },
      { price: 102, size: 1 },
    ]);
  });

  it("returns an empty book for empty input", () => {
    expect(sanitizeBook([], [])).toEqual({ bids: [], asks: [] });
  });
});

describe("cumulate", () => {
  it("runs cumulative size and notional from the best level", () => {
    const out = cumulate([
      { price: 10, size: 2 },
      { price: 9, size: 3 },
    ]);
    expect(out.map((l) => l.cumSize)).toEqual([2, 5]);
    expect(out.map((l) => l.cumNotional)).toEqual([20, 47]);
    expect(cumulate([])).toEqual([]);
  });
});

describe("mid, spread and best prices", () => {
  const book = sanitizeBook(
    [
      [99.5, 1],
      [99, 1],
    ],
    [
      [100.5, 1],
      [101, 1],
    ],
  );

  it("reads best levels, mid and spread", () => {
    expect(bestBid(book)).toBe(99.5);
    expect(bestAsk(book)).toBe(100.5);
    expect(midPrice(book)).toBe(100);
    expect(spread(book)).toBeCloseTo(1);
    expect(spreadBps(book)).toBeCloseTo(100);
  });

  it("returns null when a side is missing (never a fake zero)", () => {
    const oneSided = sanitizeBook([[99, 1]], []);
    expect(midPrice(oneSided)).toBeNull();
    expect(spread(oneSided)).toBeNull();
    expect(spreadBps(oneSided)).toBeNull();
    expect(bestAsk(oneSided)).toBeNull();
  });

  it("computes signed distance from mid in basis points", () => {
    expect(distanceBps(101, 100)).toBeCloseTo(100);
    expect(distanceBps(99, 100)).toBeCloseTo(-100);
  });
});

describe("clipToRange and range choice", () => {
  const levels = [
    { price: 100.2, size: 1 },
    { price: 101, size: 1 },
    { price: 103, size: 1 },
  ];

  it("keeps levels within ±pct of mid", () => {
    expect(clipToRange(levels, 100, 1).map((l) => l.price)).toEqual([100.2, 101]);
    expect(clipToRange(levels, 100, 0.5).map((l) => l.price)).toEqual([100.2]);
    expect(clipToRange(levels, 100, Number.POSITIVE_INFINITY)).toHaveLength(3);
    expect(clipToRange(levels, 0, 5)).toEqual([]);
  });

  it("auto picks the smallest preset with enough levels, else the whole book", () => {
    const many = Array.from({ length: 12 }, (_, i) => [100 + (i + 1) * 0.01, 1] as [number, number]);
    const book = sanitizeBook([], many);
    // fits the levels inside the first preset that holds enough of them
    const auto = autoRangePct(book, 100);
    expect(auto).toBeGreaterThan(0);
    expect(auto).toBeLessThanOrEqual(0.5);
    const tight = sanitizeBook(
      Array.from({ length: 20 }, (_, i) => [59_317 - 0.01 * (i + 1), 1] as [number, number]),
      Array.from({ length: 20 }, (_, i) => [59_317 + 0.01 * (i + 1), 1] as [number, number]),
    );
    // a 20-level BTC book spans ~0.0003%: the window hugs it instead of ±0.5%
    expect(autoRangePct(tight, 59_317)).toBeLessThan(0.001);
    const thin = sanitizeBook([], [[150, 1]]);
    expect(autoRangePct(thin, 100)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("buildDepthScene", () => {
  const book = sanitizeBook(
    [
      [99, 1],
      [98, 2],
      [50, 9],
    ],
    [
      [101, 3],
      [102, 1],
    ],
  );

  it("fixes the x domain to mid ± pct when the range is finite", () => {
    const scene = buildDepthScene(book, 100, 2);
    expect(scene.lo).toBeCloseTo(98);
    expect(scene.hi).toBeCloseTo(102);
    expect(scene.bids.map((l) => l.price)).toEqual([99, 98]);
    expect(scene.maxCumSize).toBe(4);
    // asks: 101*3 + 102*1 = 405 (larger than bids: 99*1 + 98*2 = 295)
    expect(scene.maxCumNotional).toBeCloseTo(405);
  });

  it("fits the domain to the data for All", () => {
    const scene = buildDepthScene(book, 100, Number.POSITIVE_INFINITY);
    expect(scene.lo).toBe(50);
    expect(scene.hi).toBe(102);
    expect(scene.bids).toHaveLength(3);
    expect(scene.maxCumSize).toBe(12);
  });

  it("reports the level nearest a price", () => {
    const within5 = buildDepthScene(book, 100, 5);
    expect(levelAt(within5.bids, 97.9)).toBe(1);
    expect(levelAt([], 100)).toBe(-1);
  });

  it("reads the step under a pointer, not the nearest level", () => {
    // bids 100 (cum 1), 99.8 (cum 3), 99.5 (cum 6): the area between 99.8 and
    // 99.5 is the cumulative value of 99.8, so 99.6 must read level 1.
    const bids = sanitizeBook(
      [
        [100, 1],
        [99.8, 2],
        [99.5, 3],
      ],
      [],
    ).bids;
    const cum = cumulate(bids);
    expect(stepLevelAt(cum, 99.6, "bid")).toBe(1);
    expect(cum[stepLevelAt(cum, 99.6, "bid")].cumSize).toBe(3);
    expect(stepLevelAt(cum, 99.7, "bid")).toBe(1);
    expect(stepLevelAt(cum, 99.4, "bid")).toBe(2);
    // left of the worst bid the step is the full depth
    expect(stepLevelAt(cum, 90, "bid")).toBe(2);
    // inside the spread (above the best bid) nothing qualifies
    expect(stepLevelAt(cum, 100.5, "bid")).toBe(-1);
    expect(stepLevelAt(cum, Number.NaN, "bid")).toBe(-1);
  });

  it("reads the ask step with prices at or below the pointer", () => {
    const asks = sanitizeBook(
      [],
      [
        [100.2, 1],
        [100.5, 4],
      ],
    ).asks;
    const cum = cumulate(asks);
    expect(stepLevelAt(cum, 100.3, "ask")).toBe(0);
    expect(stepLevelAt(cum, 100.6, "ask")).toBe(1);
    expect(stepLevelAt(cum, 100.1, "ask")).toBe(-1);
  });
});

describe("depthAtBps and imbalance", () => {
  const book = sanitizeBook(
    [
      [100, 4],
      [99.9, 1],
      [99.7, 2],
      [99.4, 8],
    ],
    [
      [100.1, 2],
      [100.3, 1],
      [100.6, 6],
    ],
  );

  it("sums sizes and notionals inside each band", () => {
    const bands = depthAtBps(book, 100, [10, 25, 50, 100]);
    // bids: 10bp reaches 99.9, 25bp stops above 99.75, 50bp reaches 99.5, 100bp reaches 99
    expect(bands.map((b) => b.bidSize)).toEqual([5, 5, 7, 15]);
    // asks: 10bp reaches 100.1, 25bp reaches 100.25, 50bp reaches 100.5, 100bp reaches 101
    expect(bands.map((b) => b.askSize)).toEqual([2, 2, 3, 9]);
    expect(bands[0].bidNotional).toBeCloseTo(400 + 99.9);
    expect(bands[3].askNotional).toBeCloseTo(200.2 + 100.3 + 603.6);
  });

  it("measures ±1% imbalance as (bid - ask) / (bid + ask)", () => {
    expect(imbalance(book, 100, 1)).toBeCloseTo((15 - 9) / 24);
    expect(imbalance(sanitizeBook([], []), 100, 1)).toBeNull();
    const onlyBids = sanitizeBook([[99, 1]], []);
    expect(imbalance(onlyBids, 100, 1)).toBe(1);
  });
});

describe("trade normalisation and tick rule", () => {
  const base: TapeTrade[] = [
    { t: 1_000, price: 10, size: 1, side: null },
    { t: 1_200, price: 10.5, size: 1, side: null },
    { t: 1_300, price: 10.5, size: 2, side: null },
    { t: 1_400, price: 10.2, size: 1, side: null },
    { t: 1_500, price: 10.2, size: 1, side: "buy" },
    { t: 1_600, price: 10.1, size: 1, side: null },
  ];

  it("drops invalid trades and sorts oldest first, converting seconds to ms", () => {
    const out = normalizeTrades([
      { t: 5, price: 1, size: 1, side: null },
      { t: Number.NaN, price: 1, size: 1, side: null },
      { t: 2, price: Number.NaN, size: 1, side: null },
      { t: 3, price: 1, size: 0, side: null },
      { t: 1_700_000_000, price: 2, size: 1, side: null },
      { t: 1_700_000_000_000, price: 3, size: 1, side: null },
    ]);
    expect(out.map((t) => t.price)).toEqual([1, 2, 3]);
    expect(out[0].t).toBe(5_000);
  });

  it("resolves unknown sides by the tick rule and keeps the previous side on unchanged prices", () => {
    expect(tickRuleSides(base)).toEqual([null, "buy", "buy", "sell", "buy", "sell"]);
  });

  it("leaves a leading unchanged print unclassified", () => {
    const sides = tickRuleSides([{ t: 1, price: 5, size: 1, side: null }]);
    expect(sides).toEqual([null]);
  });

  it("aggregates same-side same-price prints inside the window only", () => {
    const sides = tickRuleSides(base);
    const resolved = base.map((t, i) => ({ ...t, side: sides[i] ?? null }));
    const merged = aggregateTrades(resolved, 100);
    // 1200 and 1300 are exactly 100 ms apart (window is strict), so no merge.
    expect(merged.map((r) => r.count)).toEqual([1, 1, 1, 1, 1, 1]);

    const burst: TapeTrade[] = [
      { t: 1_000, price: 10, size: 1, side: "buy" },
      { t: 1_030, price: 10, size: 2, side: "buy" },
      { t: 1_080, price: 10, size: 3, side: "buy" },
      { t: 1_400, price: 10, size: 1, side: "buy" },
    ];
    const agg = aggregateTrades(burst, 100);
    expect(agg).toHaveLength(2);
    expect(agg[0]).toMatchObject({ size: 6, count: 3, t: 1_080 });
    expect(agg[1]).toMatchObject({ size: 1, count: 1 });
  });

  it("never merges unclassified prints", () => {
    const agg = aggregateTrades(
      [
        { t: 1, price: 1, size: 1, side: null },
        { t: 2, price: 1, size: 1, side: null },
      ],
      100,
    );
    expect(agg).toHaveLength(2);
  });

  it("computes VWAP, split and counts", () => {
    const stats = tradeStats([
      { t: 1, price: 10, size: 1, side: "buy" },
      { t: 2, price: 20, size: 3, side: "sell" },
      { t: 3, price: 30, size: 1, side: null },
    ]);
    expect(stats.count).toBe(3);
    expect(stats.buyVolume).toBe(1);
    expect(stats.sellVolume).toBe(3);
    expect(stats.unknownVolume).toBe(1);
    expect(stats.vwap).toBeCloseTo((10 + 60 + 30) / 5);
    expect(stats.buyShare).toBeCloseTo(0.25);
    expect(tradeStats([]).vwap).toBeNull();
    expect(tradeStats([{ t: 1, price: 5, size: 1, side: null }]).buyShare).toBeNull();
  });
});

describe("buildTape", () => {
  // epoch ms (well above the seconds threshold), so timestamps are read as ms
  const B = 1_764_374_400_000;
  const trades: TapeTrade[] = [
    { t: B + 1_000, price: 100, size: 1, side: "buy", id: "a" },
    { t: B + 2_000, price: 101, size: 1, side: null, id: "b" },
    { t: B + 3_000, price: 101, size: 1, side: null, id: "c" },
    { t: B + 4_000, price: 100.5, size: 20, side: "sell", id: "d" },
  ];

  it("shows newest first with arrows, notional and large-trade flags", () => {
    const model = buildTape(trades, { maxRows: 10, aggregate: false, largeTradeMultiple: 5 });
    expect(model.rows.map((r) => r.t)).toEqual([B + 4_000, B + 3_000, B + 2_000, B + 1_000]);
    const [d, c, b, a] = model.rows;
    expect(d.arrow).toBe("down");
    expect(c.arrow).toBe("flat");
    expect(b.arrow).toBe("up");
    expect(a.arrow).toBeNull();
    expect(d.large).toBe(true);
    expect(a.large).toBe(false);
    expect(d.notional).toBeCloseTo(2010);
    expect(model.valid).toBe(4);
    expect(model.maxRowSize).toBe(20);
  });

  it("resolves unknown sides with the tick rule before reporting stats", () => {
    const model = buildTape(trades, { maxRows: 10, aggregate: false, largeTradeMultiple: 0 });
    expect(model.stats.buyVolume).toBe(3);
    expect(model.stats.sellVolume).toBe(20);
    expect(model.rows.every((r) => !r.large)).toBe(true);
  });

  it("limits rows to the newest maxRows and can aggregate", () => {
    const burst: TapeTrade[] = [
      { t: B + 1_000, price: 5, size: 1, side: "buy" },
      { t: B + 1_010, price: 5, size: 1, side: "buy" },
      { t: B + 1_020, price: 5, size: 1, side: "buy" },
      { t: B + 9_000, price: 6, size: 1, side: "sell" },
    ];
    const model = buildTape(burst, { maxRows: 2, aggregate: true, largeTradeMultiple: 0 });
    expect(model.rows).toHaveLength(2);
    expect(model.rows[1]).toMatchObject({ size: 3, count: 3 });
    expect(model.rows[0]).toMatchObject({ price: 6, count: 1 });
  });

  it("treats a NaN maxRows as the default instead of an empty tape", () => {
    const model = buildTape(trades, { maxRows: Number.NaN, aggregate: false, largeTradeMultiple: 5 });
    expect(model.rows).toHaveLength(4);
    const all = buildTape(trades, {
      maxRows: Number.POSITIVE_INFINITY,
      aggregate: false,
      largeTradeMultiple: 5,
    });
    expect(all.rows).toHaveLength(4);
  });

  it("returns no rows for no valid trades", () => {
    const model = buildTape([{ t: Number.NaN, price: 1, size: 1, side: null }], {
      maxRows: 5,
      aggregate: false,
      largeTradeMultiple: 5,
    });
    expect(model.rows).toEqual([]);
    expect(model.valid).toBe(0);
  });
});

describe("formatting", () => {
  it("formats local time with milliseconds", () => {
    const t = new Date(2026, 10, 29, 14, 5, 7, 45).getTime();
    expect(formatTapeTime(t)).toBe("14:05:07.045");
  });

  it("formats prices and shows a dash for missing values", () => {
    expect(formatPrice(67_123.456)).toBe("67,123.46");
    expect(formatPrice(0.000123)).toBe("0.000123");
    expect(formatPrice(null)).toBe("—");
    expect(formatPrice(Number.NaN)).toBe("—");
  });
});
