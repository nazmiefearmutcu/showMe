/**
 * Renderer — milestone 4 paint paths against a recording 2D-context stub:
 * hollow candle styles, the last-price tag, high / low marks, overlay
 * reference levels, CSS-variable color resolution, sign-colored histograms,
 * position lines and the selected / in-progress drawing states.
 */
import { describe, expect, it } from "vitest";
import { createPriceScale, createTimeScale } from "./scales";
import { drawChart } from "./renderer";
import { createDrawing } from "./drawings";
import { indicatorById } from "./indicators";
import type { Drawing } from "./drawings";
import type { Bar, RenderInput, ThemePalette, Viewport } from "./types";

const VIEWPORT: Viewport = {
  width: 800,
  height: 600,
  priceAxisWidth: 66,
  timeAxisHeight: 22,
};
const PLOT_W = VIEWPORT.width - VIEWPORT.priceAxisWidth; // 734

const PALETTE: ThemePalette = {
  background: "#0b0e14",
  grid: "#1c2230",
  axisText: "#7a8699",
  textPrimary: "#e6edf7",
  textSecondary: "#9aa7bd",
  positive: "#26a69a",
  negative: "#ef5350",
  wick: "#7a8699",
  bodyUp: "#26a69a",
  bodyDown: "#ef5350",
  line: "#4c8dff",
  areaTop: "#4c8dff",
  areaBottom: "#4c8dff",
  crosshair: "#7a8699",
  accent: "#d4a24e",
};

interface Recorded {
  labels: string[];
  /** fillStyle in effect for each fillText call (same order as labels). */
  labelColors: string[];
  fills: { x: number; y: number; w: number; h: number; color: string }[];
  strokeRects: number;
  strokeColors: string[];
  arcs: { r: number; fill?: string }[];
  dashes: number[][];
}

function makeCtx(rec: Recorded): CanvasRenderingContext2D {
  const noop = (): void => undefined;
  const state = { fillStyle: "", strokeStyle: "" };
  const ctx = {
    setTransform: noop,
    clearRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    rect: noop,
    clip: noop,
    stroke: () => {
      rec.strokeColors.push(state.strokeStyle);
    },
    fill: noop,
    save: noop,
    restore: noop,
    strokeRect: () => {
      rec.strokeRects += 1;
    },
    fillText: (text: string) => {
      rec.labels.push(String(text));
      rec.labelColors.push(state.fillStyle);
    },
    setLineDash: (d: number[]) => {
      rec.dashes.push([...d]);
    },
    fillRect: (x: number, y: number, w: number, h: number) => {
      rec.fills.push({ x, y, w, h, color: state.fillStyle });
    },
    arc: (_x: number, _y: number, r: number) => {
      rec.arcs.push({ r });
    },
    createLinearGradient: () => ({ addColorStop: noop }),
    measureText: () => ({ width: 24 }),
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "middle",
    globalAlpha: 1,
  };
  Object.defineProperty(ctx, "fillStyle", {
    get: () => state.fillStyle,
    set: (v: string) => {
      state.fillStyle = v;
    },
  });
  Object.defineProperty(ctx, "strokeStyle", {
    get: () => state.strokeStyle,
    set: (v: string) => {
      state.strokeStyle = v;
    },
  });
  return ctx as unknown as CanvasRenderingContext2D;
}

/** 60 rising bars: close 100..159, each bar closes above its open. */
function makeBars(n = 60): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = 100 + i;
    return {
      t: 1_700_000_000_000 + i * 60_000,
      o: c - 0.4,
      h: c + 0.6,
      l: c - 0.8,
      c,
      v: 10 + i,
    };
  });
}

function run(extra: Partial<RenderInput> & { bars?: Bar[] } = {}): Recorded {
  const bars = extra.bars ?? makeBars();
  const time = createTimeScale();
  const price = createPriceScale();
  time.setViewport(VIEWPORT);
  price.setViewport(VIEWPORT);
  time.setRange(0, bars.length - 1);
  price.fit(95, 165, 0);
  const rec: Recorded = {
    labels: [],
    labelColors: [],
    fills: [],
    strokeRects: 0,
    strokeColors: [],
    arcs: [],
    dashes: [],
  };
  drawChart({
    ctx: makeCtx(rec),
    dpr: 1,
    viewport: VIEWPORT,
    palette: PALETTE,
    chartType: "candles",
    time,
    price,
    indicators: [],
    crosshair: null,
    symbol: "BTCUSDT",
    ...extra,
    bars,
  });
  return rec;
}

function withIndicator(
  id: string,
  bars: Bar[],
  pane: "overlay" | "separate",
): RenderInput["indicators"] {
  const def = indicatorById(id);
  if (!def) throw new Error(`missing ${id}`);
  const params = Object.fromEntries(def.params.map((p) => [p.key, p.default]));
  return [
    {
      instance: { id: "i1", indicator: id, params, visible: true, pane },
      def,
      result: def.compute(bars, params),
    },
  ];
}

describe("hollow candle styles", () => {
  it("strokes every body in hollow mode and none in solid mode", () => {
    expect(run({ chartType: "candles" }).strokeRects).toBe(0);
    expect(run({ chartType: "hollow" }).strokeRects).toBe(60);
  });

  it("hollow-up strokes rising bodies and fills falling ones", () => {
    const bars = makeBars().map((b, i) => (i % 2 === 0 ? b : { ...b, o: b.c + 0.4 }));
    expect(run({ chartType: "hollow-up", bars }).strokeRects).toBe(30);
  });
});

describe("last price line and high / low marks", () => {
  it("tags the last close on the axis in the bar's direction color", () => {
    const rec = run({ showLastPrice: true });
    const tag = rec.fills.find((f) => f.x === PLOT_W + 1 && f.color === PALETTE.positive);
    expect(tag).toBeDefined();
    expect(tag?.h).toBe(16);
    expect(rec.labels).toContain("159");
    expect(run({ showLastPrice: false }).fills.some((f) => f.x === PLOT_W + 1)).toBe(false);
  });

  it("follows the replay cursor instead of the newest bar", () => {
    const rec = run({ showLastPrice: true, replayIndex: 20 });
    expect(rec.labels).toContain("120");
    expect(rec.labels).not.toContain("159");
  });

  it("marks the visible high and low with their prices", () => {
    const rec = run({ showHighLow: true });
    expect(rec.labels).toContain("H 159.6");
    expect(rec.labels).toContain("L 99.2");
    const off = run({ showHighLow: false });
    expect(off.labels.some((l) => l.startsWith("H "))).toBe(false);
  });
});

describe("indicator colors", () => {
  it("resolves var(--token) plot colors before stroking (canvas ignores var())", () => {
    const bars = makeBars();
    const resolveColor = (c: string) => (c === "var(--accent)" ? "#abcdef" : c);
    const rec = run({
      bars,
      indicators: withIndicator("sma", bars, "overlay"),
      resolveColor,
    });
    expect(rec.strokeColors).toContain("#abcdef");
    expect(rec.strokeColors).not.toContain("var(--accent)");
  });

  it("colors MACD histogram bars by sign", () => {
    // rising then falling closes make the histogram change sign
    const closes = [
      ...Array.from({ length: 60 }, (_, i) => 100 + i),
      ...Array.from({ length: 60 }, (_, i) => 160 - i * 2),
    ];
    const bars: Bar[] = closes.map((c, i) => ({
      t: 1_700_000_000_000 + i * 60_000,
      o: c,
      h: c + 1,
      l: c - 1,
      c,
      v: 1,
    }));
    const resolveColor = (c: string) =>
      c === "var(--positive)" ? "#00ff00" : c === "var(--negative)" ? "#ff0000" : c;
    const rec = run({
      bars,
      indicators: withIndicator("macd", bars, "separate"),
      resolveColor,
    });
    expect(rec.fills.some((f) => f.color === "#00ff00")).toBe(true);
    expect(rec.fills.some((f) => f.color === "#ff0000")).toBe(true);
  });

  it("prints every plot value next to the pane label", () => {
    const bars = makeBars();
    const rec = run({ bars, indicators: withIndicator("rsi", bars, "separate") });
    expect(rec.labels).toContain("RSI");
    expect(rec.labels.some((l) => /^RSI \d/.test(l))).toBe(true);
  });
});

describe("overlay reference levels", () => {
  it("draws labelled pivot levels on the price pane", () => {
    // prior bar H150 L110 C130 -> P = 130, R1 = 2P - L = 150, S1 = 2P - H = 110
    const bars = makeBars().map((b, i) => (i === 58 ? { ...b, h: 150, l: 110, c: 130 } : b));
    const rec = run({ bars, indicators: withIndicator("pivot", bars, "overlay") });
    expect(rec.labels).toContain("P 130");
    expect(rec.labels).toContain("R1 150");
    expect(rec.labels).toContain("S1 110");
  });

  it("keeps the line but drops the text of a level whose label would collide", () => {
    // prior bar H158.6 L157.2 C158: all seven levels sit within a few pixels
    const bars = makeBars();
    const rec = run({ bars, indicators: withIndicator("pivot", bars, "overlay") });
    const named = rec.labels.filter((l) => /^(S[123]|P|R[123]) /.test(l));
    expect(named.length).toBeGreaterThan(0);
    expect(named.length).toBeLessThan(7);
  });
});

describe("position lines", () => {
  it("labels a locked entry line inside the plot", () => {
    const rec = run({ positionLines: [{ price: 130, label: "LONG 2", color: "#123456" }] });
    expect(rec.labels).toContain("LONG 2 130");
    expect(rec.fills.some((f) => f.color === "#123456")).toBe(true);
    // off-scale and non-finite lines are skipped
    const none = run({
      positionLines: [
        { price: 9999, label: "X" },
        { price: Number.NaN, label: "Y" },
      ],
    });
    expect(none.labels.some((l) => l.startsWith("X ") || l.startsWith("Y "))).toBe(false);
  });
});

describe("drawing states", () => {
  const trend = createDrawing("trend", [
    { index: 10, price: 110 },
    { index: 40, price: 150 },
  ]) as Drawing;

  it("draws larger, filled handles on the selected drawing", () => {
    const plain = run({ drawings: [trend] });
    expect(plain.arcs.map((a) => a.r)).toEqual([3.5, 3.5]);
    const selected = run({ drawings: [trend], selectedDrawingId: trend.id });
    expect(selected.arcs.map((a) => a.r)).toEqual([4.5, 4.5]);
  });

  it("paints the in-progress preview without handles", () => {
    const pending = { ...trend, id: "preview" };
    const rec = run({ pendingDrawing: pending });
    expect(rec.arcs).toHaveLength(0);
    expect(rec.strokeColors.some((c) => c.startsWith("rgba(212, 162, 78, 0.55"))).toBe(
      true,
    );
  });

  it("paints the new shapes: rectangle fill, circle arc, note label, tag axis price", () => {
    const rect = createDrawing("rect", [
      { index: 5, price: 110 },
      { index: 20, price: 130 },
    ]) as Drawing;
    const circle = createDrawing("circle", [
      { index: 30, price: 120 },
      { index: 36, price: 120 },
    ]) as Drawing;
    const note = createDrawing("note", [{ index: 15, price: 125 }], "CPI print") as Drawing;
    const tag = createDrawing("tag", [{ index: 25, price: 140 }], "target") as Drawing;
    const rec = run({ drawings: [rect, circle, note, tag] });
    expect(rec.labels).toContain("CPI print");
    expect(rec.labels).toContain("target");
    expect(rec.labels).toContain("140");
    // circle outline + note marker + tag marker + 2 rect handles + 2 circle handles + note + tag handles
    expect(rec.arcs.length).toBeGreaterThanOrEqual(7);
  });
});
