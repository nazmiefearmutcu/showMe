import { describe, expect, it } from "vitest";
import {
  botModeLabel,
  compareDisplayNames,
  compareSeriesLabel,
  detailToPoints,
  drawdownPct,
  equityToPoints,
  finalReturnPct,
  finiteCount,
  maxDrawdownPct,
  rebaseCompare,
} from "./perf-equity-math";

const T0 = Date.parse("2026-05-01T00:00:00Z");
const day = (n: number) => T0 + n * 86_400_000;
const iso = (n: number) => new Date(day(n)).toISOString();

describe("botModeLabel", () => {
  it("labels shadow as paper, live as live, anything else as simulated", () => {
    expect(botModeLabel("shadow")).toBe("paper");
    expect(botModeLabel("live")).toBe("live");
    expect(botModeLabel("")).toBe("simulated");
    expect(botModeLabel(undefined)).toBe("simulated");
    expect(botModeLabel("backtest")).toBe("simulated");
  });
});

describe("equityToPoints", () => {
  it("places the literal 'start' point at the earliest trade entry", () => {
    const pts = equityToPoints(
      [
        { t: "start", equity: 10000 },
        { t: iso(3), equity: 10050 },
      ],
      [{ entry_time: iso(2) }, { entry_time: iso(1) }],
    );
    expect(pts).toEqual([
      { t: day(1), v: 10000 },
      { t: day(3), v: 10050 },
    ]);
  });

  it("drops the start point when no trade carries a usable time (never invents one)", () => {
    const pts = equityToPoints(
      [
        { t: "start", equity: 10000 },
        { t: iso(3), equity: 10050 },
      ],
      [],
    );
    expect(pts).toEqual([{ t: day(3), v: 10050 }]);
  });

  it("keeps a non-finite equity as a gap, not a zero", () => {
    const pts = equityToPoints(
      [
        { t: iso(1), equity: Number.NaN },
        { t: iso(2), equity: 5 },
      ],
      [],
    );
    expect(pts).toEqual([
      { t: day(1), v: null },
      { t: day(2), v: 5 },
    ]);
  });

  it("sorts points by time", () => {
    const pts = equityToPoints(
      [
        { t: iso(5), equity: 2 },
        { t: iso(1), equity: 1 },
      ],
      [],
    );
    expect(pts.map((p) => p.t)).toEqual([day(1), day(5)]);
  });

  it("builds points from a bot detail", () => {
    const pts = detailToPoints({
      equity_curve: [
        { t: "start", equity: 10000 },
        { t: iso(2), equity: 10100 },
      ],
      trades: [{ entry_time: iso(1) }],
    });
    expect(pts).toEqual([
      { t: day(1), v: 10000 },
      { t: day(2), v: 10100 },
    ]);
  });
});

describe("drawdownPct", () => {
  it("is value / running peak - 1, in percent, and never positive", () => {
    const dd = drawdownPct([
      { t: 1, v: 100 },
      { t: 2, v: 120 },
      { t: 3, v: 90 },
      { t: 4, v: 130 },
    ]);
    expect(dd[0].v).toBeCloseTo(0);
    expect(dd[1].v).toBeCloseTo(0);
    expect(dd[2].v).toBeCloseTo(-25);
    expect(dd[3].v).toBeCloseTo(0);
  });

  it("keeps gaps as gaps and a non-positive peak as a gap", () => {
    const dd = drawdownPct([
      { t: 1, v: null },
      { t: 2, v: -5 },
      { t: 3, v: 10 },
    ]);
    expect(dd.map((p) => p.v)).toEqual([null, null, 0]);
  });
});

describe("maxDrawdownPct", () => {
  it("returns the deepest drawdown, or null when there is no value", () => {
    expect(
      maxDrawdownPct([
        { t: 1, v: 100 },
        { t: 2, v: 80 },
        { t: 3, v: 120 },
      ]),
    ).toBeCloseTo(-20);
    expect(maxDrawdownPct([{ t: 1, v: 100 }])).toBe(0);
    expect(maxDrawdownPct([{ t: 1, v: null }])).toBeNull();
  });
});

describe("finalReturnPct", () => {
  it("measures the last finite value against the first finite value", () => {
    expect(
      finalReturnPct([
        { t: 1, v: null },
        { t: 2, v: 100 },
        { t: 3, v: 112 },
      ]),
    ).toBeCloseTo(12);
  });

  it("is null when the base is missing or not positive", () => {
    expect(finalReturnPct([{ t: 1, v: null }])).toBeNull();
    expect(
      finalReturnPct([
        { t: 1, v: 0 },
        { t: 2, v: 5 },
      ]),
    ).toBeNull();
  });
});

describe("finiteCount", () => {
  it("counts only finite values", () => {
    expect(
      finiteCount([
        { t: 1, v: 1 },
        { t: 2, v: null },
        { t: 3, v: Number.NaN },
      ]),
    ).toBe(1);
  });
});

describe("rebaseCompare", () => {
  it("rebases every series to 100 at the latest first bar all series share", () => {
    const a = [
      { t: day(0), v: 10000 },
      { t: day(2), v: 11000 },
      { t: day(5), v: 9900 },
    ];
    const b = [
      { t: day(1), v: 5000 },
      { t: day(3), v: 6000 },
    ];
    const res = rebaseCompare([
      { id: "a", label: "A", points: a },
      { id: "b", label: "B", points: b },
    ]);
    expect(res.window).toEqual({ from: day(1), to: day(5) });
    const sa = res.series.find((s) => s.id === "a")!;
    const sb = res.series.find((s) => s.id === "b")!;
    // A's value at day 1 is its step value 10000 (last point at or before day 1).
    expect(sa.points[0]).toEqual({ t: day(1), v: 100 });
    expect(sa.points.find((p) => p.t === day(2))?.v).toBeCloseTo(110);
    expect(sa.points.find((p) => p.t === day(5))?.v).toBeCloseTo(99);
    expect(sb.points[0]).toEqual({ t: day(1), v: 100 });
    expect(sb.points.find((p) => p.t === day(3))?.v).toBeCloseTo(120);
    expect(sb.finalReturnPct).toBeCloseTo(20);
    expect(sa.finalReturnPct).toBeCloseTo(-1);
  });

  it("never draws history before the common start", () => {
    const res = rebaseCompare([
      {
        id: "a",
        label: "A",
        points: [
          { t: day(0), v: 100 },
          { t: day(1), v: 110 },
          { t: day(4), v: 105 },
        ],
      },
      {
        id: "b",
        label: "B",
        points: [
          { t: day(2), v: 50 },
          { t: day(4), v: 60 },
        ],
      },
    ]);
    for (const s of res.series) {
      expect(Math.min(...s.points.map((p) => p.t))).toBe(day(2));
    }
  });

  it("carries the drawdown of the rebased curve", () => {
    const res = rebaseCompare([
      {
        id: "a",
        label: "A",
        points: [
          { t: day(0), v: 100 },
          { t: day(1), v: 200 },
          { t: day(2), v: 150 },
        ],
      },
      {
        id: "b",
        label: "B",
        points: [
          { t: day(0), v: 100 },
          { t: day(3), v: 101 },
        ],
      },
    ]);
    const sa = res.series.find((s) => s.id === "a")!;
    expect(sa.maxDrawdownPct).toBeCloseTo(-25);
  });

  it("excludes series with fewer than two finite points, with a reason", () => {
    const res = rebaseCompare([
      {
        id: "a",
        label: "A",
        points: [
          { t: day(0), v: 100 },
          { t: day(1), v: 110 },
        ],
      },
      { id: "b", label: "B", points: [{ t: day(0), v: 100 }] },
      {
        id: "c",
        label: "C",
        points: [
          { t: day(0), v: null },
          { t: day(1), v: null },
        ],
      },
    ]);
    expect(res.series.map((s) => s.id)).toEqual(["a"]);
    expect(res.excluded.map((x) => [x.id, x.reason])).toEqual([
      ["b", "fewer than 2 data points"],
      ["c", "fewer than 2 data points"],
    ]);
  });

  it("returns no window when nothing is drawable", () => {
    const res = rebaseCompare([{ id: "a", label: "A", points: [] }]);
    expect(res.series).toEqual([]);
    expect(res.window).toBeNull();
    expect(res.excluded).toHaveLength(1);
  });

  it("does not invent a window for a single series with no shared start beyond itself", () => {
    const res = rebaseCompare([
      {
        id: "a",
        label: "A",
        points: [
          { t: day(0), v: 100 },
          { t: day(1), v: 101 },
        ],
      },
    ]);
    expect(res.window).toEqual({ from: day(0), to: day(1) });
    expect(res.series[0].points).toEqual([
      { t: day(0), v: 100 },
      { t: day(1), v: 101 },
    ]);
  });

  it("gaps a rebased value when the source value is missing", () => {
    const res = rebaseCompare([
      {
        id: "a",
        label: "A",
        points: [
          { t: day(0), v: 100 },
          { t: day(1), v: null },
          { t: day(2), v: 105 },
        ],
      },
    ]);
    expect(res.series[0].points.map((p) => p.v)).toEqual([100, null, 105]);
  });

  it("excludes a series whose base is not positive", () => {
    const res = rebaseCompare([
      {
        id: "a",
        label: "A",
        points: [
          { t: day(0), v: 100 },
          { t: day(2), v: 105 },
        ],
      },
      {
        id: "b",
        label: "B",
        points: [
          { t: day(0), v: -5 },
          { t: day(2), v: 5 },
        ],
      },
    ]);
    expect(res.series.map((s) => s.id)).toEqual(["a"]);
    expect(res.excluded[0].reason).toBe("no positive value at the common start");
  });
});

describe("compareSeriesLabel", () => {
  it("states the mode, final return and max drawdown from the data", () => {
    const fmt = (n: number | null, signed: boolean) =>
      n == null ? "—" : `${signed && n > 0 ? "+" : ""}${n.toFixed(1)}%`;
    expect(compareSeriesLabel("BTC/USDT", "paper", 4.2, -3.1, fmt)).toBe(
      "BTC/USDT · paper · +4.2% · max DD -3.1%",
    );
    expect(compareSeriesLabel("ETH", "live", null, null, fmt)).toBe(
      "ETH · live · — · max DD —",
    );
  });
});

describe("compareDisplayNames", () => {
  it("keeps the symbol unless two selected bots share it, then appends the bot id", () => {
    const names = compareDisplayNames([
      { bot_id: "abcdef123", symbol: "BTC" },
      { bot_id: "zz9", symbol: "BTC" },
      { bot_id: "q1", symbol: "ETH" },
    ]);
    expect(names.get("q1")).toBe("ETH");
    expect(names.get("abcdef123")).toBe("BTC #abcdef");
    expect(names.get("zz9")).toBe("BTC #zz9");
  });
});
