/**
 * Layout persistence — milestone 4 additions: the new chart types, the
 * price-mark toggles and every drawing kind survive a save / load, and a
 * malformed stored drawing is dropped instead of half-restored.
 */
import { describe, expect, it } from "vitest";
import { LAYOUT_STORE_KEY, loadLayout, saveLayout, type ChartLayout } from "./chart-layout";
import { DRAW_TOOLS, createDrawing, type Drawing } from "./drawings";

function storage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

const anchors = [
  { index: 3, price: 30 },
  { index: 9, price: 45 },
  { index: 6, price: 60 },
];

const everyKind: Drawing[] = DRAW_TOOLS.map((tool, i) => {
  const d = createDrawing(tool.id, anchors, tool.needsText ? "label" : undefined, `d${i}`);
  if (!d) throw new Error(`could not build ${tool.id}`);
  return d;
});

const layout: ChartLayout = {
  interval: "1h",
  chartType: "hollow-up",
  priceMode: "linear",
  showVolume: true,
  indicators: [],
  drawings: everyKind,
  compareSymbols: [],
  showLastPrice: false,
  showHighLow: false,
};

describe("chart layout store — milestone 4", () => {
  it("round-trips every drawing kind, the hollow chart types and the mark toggles", () => {
    const s = storage();
    saveLayout("BTCUSDT", layout, s);
    const loaded = loadLayout("BTCUSDT", s);
    expect(loaded).toEqual(layout);
    expect(loaded?.drawings).toHaveLength(15);
  });

  it("restores layouts saved before the toggles existed (fields simply absent)", () => {
    const s = storage();
    s.setItem(
      LAYOUT_STORE_KEY,
      JSON.stringify({ BTCUSDT: { chartType: "hollow", showVolume: false } }),
    );
    const loaded = loadLayout("BTCUSDT", s);
    expect(loaded).toEqual({ chartType: "hollow", showVolume: false });
    expect(loaded?.showLastPrice).toBeUndefined();
  });

  it("drops stored drawings with an unknown kind or missing anchors", () => {
    const s = storage();
    s.setItem(
      LAYOUT_STORE_KEY,
      JSON.stringify({
        BTCUSDT: {
          drawings: [
            { id: "a", kind: "spiral", p1: { index: 1, price: 1 } },
            {
              id: "b",
              kind: "triangle",
              p1: { index: 1, price: 1 },
              p2: { index: 2, price: 2 },
            },
            {
              id: "c",
              kind: "ray",
              p1: { index: 1, price: 1 },
              p2: { index: 2, price: "x" },
            },
            { id: "d", kind: "vline", p1: { index: 4, price: 40 }, text: 12 },
            { id: "e", kind: "note", p1: { index: 4, price: 40 }, text: "  ok  " },
          ],
        },
      }),
    );
    expect(loadLayout("BTCUSDT", s)?.drawings).toEqual([
      { id: "d", kind: "vline", p1: { index: 4, price: 40 } },
      { id: "e", kind: "note", p1: { index: 4, price: 40 }, text: "ok" },
    ]);
  });
});

describe("chart layout store — time-anchored drawings", () => {
  it("round-trips the remembered time of each anchor and drops a junk one", () => {
    const s = storage();
    s.setItem(
      LAYOUT_STORE_KEY,
      JSON.stringify({
        BTCUSDT: {
          drawings: [
            {
              id: "a",
              kind: "trend",
              p1: { index: 10, price: 1, t: 1_700_000_600_000 },
              p2: { index: 20, price: 2, t: "soon" },
            },
            { id: "b", kind: "vline", p1: { index: 4, price: 40, t: Number.NaN } },
          ],
        },
      }),
    );
    expect(loadLayout("BTCUSDT", s)?.drawings).toEqual([
      {
        id: "a",
        kind: "trend",
        p1: { index: 10, price: 1, t: 1_700_000_600_000 },
        p2: { index: 20, price: 2 },
      },
      { id: "b", kind: "vline", p1: { index: 4, price: 40 } },
    ]);
  });
});
