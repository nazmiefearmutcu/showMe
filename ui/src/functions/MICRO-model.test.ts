import { describe, expect, it } from "vitest";
import {
  appendImbalanceSample,
  classifyImbalance,
  flowWindow,
  imbalanceStats,
  mergeTapeTrades,
  parseTapeTrades,
  printsPerBucket,
  signalChanges,
  IMB_WINDOW_MS,
  TAPE_MAX_TRADES,
} from "./MICRO-model";

describe("imbalance history", () => {
  it("classifies against a symmetric threshold with a neutral band", () => {
    expect(classifyImbalance(0.31, 0.3)).toBe("bid-heavy");
    expect(classifyImbalance(-0.31, 0.3)).toBe("ask-heavy");
    expect(classifyImbalance(0.1, 0.3)).toBe("neutral");
  });

  it("drops samples older than the 30 min window and dedupes by time", () => {
    const t0 = 1_000_000;
    let h = appendImbalanceSample([], { t: t0, v: 0.1 });
    h = appendImbalanceSample(h, { t: t0, v: 0.2 }); // duplicate time ignored
    expect(h).toHaveLength(1);
    h = appendImbalanceSample(h, { t: t0 + IMB_WINDOW_MS + 1, v: -0.4 });
    expect(h.map((s) => s.v)).toEqual([-0.4]);
  });

  it("rejects non-finite samples instead of storing zeros", () => {
    const h = appendImbalanceSample([], { t: Number.NaN, v: 0.1 });
    expect(h).toEqual([]);
    expect(appendImbalanceSample([], { t: 1, v: Number.NaN })).toEqual([]);
  });

  it("reports one signal event per state change, newest history first is caller's job", () => {
    const hist = [
      { t: 1, v: 0.0 },
      { t: 2, v: 0.4 },
      { t: 3, v: 0.5 },
      { t: 4, v: -0.5 },
      { t: 5, v: 0.1 },
    ];
    const events = signalChanges(hist, 0.3);
    expect(events.map((e) => e.signal)).toEqual([
      "neutral",
      "bid-heavy",
      "ask-heavy",
      "neutral",
    ]);
    expect(events.map((e) => e.t)).toEqual([1, 2, 4, 5]);
  });

  it("computes stats with null when there is no history", () => {
    expect(imbalanceStats([], 0.3)).toMatchObject({ count: 0, current: null, mean: null });
    const s = imbalanceStats(
      [
        { t: 0, v: 0.5 },
        { t: 10_000, v: -0.5 },
        { t: 20_000, v: 0 },
        { t: 30_000, v: 0.4 },
      ],
      0.3,
    );
    expect(s.count).toBe(4);
    expect(s.current).toBe(0.4);
    expect(s.mean).toBeCloseTo(0.1);
    expect(s.bidHeavyShare).toBeCloseTo(0.5);
    expect(s.askHeavyShare).toBeCloseTo(0.25);
    expect(s.spanMs).toBe(30_000);
  });
});

describe("time and sales buffer", () => {
  it("parses only finite, positive prints with a valid side", () => {
    const trades = parseTapeTrades([
      { id: "2", t: 2_000, price: 10, size: 1, side: "sell" },
      { id: "1", t: 1_000, price: 10, size: 0.5, side: "buy" },
      { id: "3", t: 3_000, price: 0, size: 1, side: "buy" },
      { id: "4", t: "x", price: 10, size: 1, side: "buy" },
      { id: "5", t: 5_000, price: 10, size: 2, side: "maybe" },
      null,
    ]);
    expect(trades.map((t) => t.id)).toEqual(["1", "2", "5"]);
    expect(trades[2].side).toBeNull();
    expect(parseTapeTrades("nope")).toEqual([]);
  });

  it("merges polls by id, keeps newest max, and stays sorted", () => {
    const a = parseTapeTrades([{ id: "1", t: 1_000, price: 1, size: 1, side: "buy" }]);
    const b = parseTapeTrades([
      { id: "1", t: 1_000, price: 1, size: 1, side: "buy" },
      { id: "2", t: 2_000, price: 1, size: 1, side: "sell" },
    ]);
    expect(mergeTapeTrades(a, b).map((t) => t.id)).toEqual(["1", "2"]);

    const many = Array.from({ length: TAPE_MAX_TRADES + 5 }, (_, i) => ({
      id: String(i + 1),
      t: 1_000 + i,
      price: 1,
      size: 1,
      side: "buy" as const,
    }));
    const merged = mergeTapeTrades([], parseTapeTrades(many));
    expect(merged).toHaveLength(TAPE_MAX_TRADES);
    expect(merged[0].id).toBe("6");
  });

  it("reports buy and sell volume with coverage and marks partial windows", () => {
    const now = 600_000;
    const trades = parseTapeTrades([
      { id: "1", t: now - 90_000, price: 1, size: 9, side: "sell" },
      { id: "2", t: now - 30_000, price: 1, size: 3, side: "buy" },
      { id: "3", t: now - 10_000, price: 1, size: 1, side: "sell" },
    ]);
    const w1 = flowWindow(trades, now, 60_000);
    expect(w1.buyVolume).toBe(3);
    expect(w1.sellVolume).toBe(1);
    expect(w1.buyShare).toBeCloseTo(0.75);
    expect(w1.prints).toBe(2);
    // Buffer reaches back past the window start, so the 1m window is complete.
    expect(w1.complete).toBe(true);
    expect(w1.coveredMs).toBe(60_000);

    // A buffer that starts inside the window is partial and says how much it covers.
    const short = flowWindow(trades.slice(1), now, 60_000);
    expect(short.complete).toBe(false);
    expect(short.coveredMs).toBe(30_000);

    const w5 = flowWindow(trades, now, 300_000);
    // Only 90 s of prints are buffered, so the 5m window is partial.
    expect(w5.complete).toBe(false);
    expect(w5.coveredMs).toBe(90_000);
    expect(w5.sellVolume).toBe(10);
  });

  it("returns a null buy share when nothing is classified", () => {
    const w = flowWindow([], 1_000, 60_000);
    expect(w.buyShare).toBeNull();
    expect(w.coveredMs).toBe(0);
    expect(w.complete).toBe(false);
  });

  it("buckets prints per interval and leaves uncovered buckets as gaps", () => {
    const now = 100_000;
    const trades = parseTapeTrades([
      { id: "1", t: 85_000, price: 1, size: 1, side: "buy" },
      { id: "2", t: 86_000, price: 1, size: 1, side: "buy" },
      { id: "3", t: 95_000, price: 1, size: 1, side: "sell" },
    ]);
    const buckets = printsPerBucket(trades, now, 10_000, 40_000);
    expect(buckets[0]).toEqual({ t: 60_000, v: null });
    const at80 = buckets.find((b) => b.t === 80_000);
    expect(at80).toEqual({ t: 80_000, v: 2 });
    const at90 = buckets.find((b) => b.t === 90_000);
    expect(at90).toEqual({ t: 90_000, v: 1 });
    const at70 = buckets.find((b) => b.t === 70_000);
    // Before the buffer's oldest print's bucket: a gap, never a zero.
    expect(at70?.v).toBeNull();
  });
});
