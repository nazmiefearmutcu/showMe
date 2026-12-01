/**
 * Chart shell — live edge and history paging (owner report 2026-11-13):
 *
 *   - dragging the chart toward the future leaves a right margin, and a
 *     poll must NOT snap the last candle back to the right edge;
 *   - when a new bar arrives the view advances with it (margin kept), but a
 *     view parked in history does not move;
 *   - scrolling back to the oldest loaded bar fetches the previous page and
 *     the view (and index-anchored drawings) stay on the same bars.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Bar, BarsResponse } from "./types";
import type { Drawing } from "./drawings";
import { LAYOUT_STORE_KEY } from "./chart-layout";

const T0 = 1_700_000_000_000;
const bar = (i: number): Bar => ({
  t: T0 + i * 60_000,
  o: 100 + i * 0.1,
  h: 100.5 + i * 0.1,
  l: 99.5 + i * 0.1,
  c: 100.2 + i * 0.1,
  v: 10 + i,
});

/** Index of the newest bar the mocked provider serves (grows = a new bar). */
let newest = 299;
const requests: string[] = [];

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async (path: string): Promise<BarsResponse> => {
    requests.push(path);
    const before = /[?&]before=(\d+)/.exec(path);
    const base = { symbol: "BTCUSDT", interval: "1m", source: "binance", asOf: "" };
    if (before) {
      /* 100 bars right before the requested boundary; history starts at -100 */
      const firstIndex = Math.round((Number(before[1]) - T0) / 60_000);
      const bars = [];
      for (let i = Math.max(-100, firstIndex - 100); i < firstIndex; i++) bars.push(bar(i));
      return { ...base, bars };
    }
    return { ...base, bars: Array.from({ length: 300 }, (_, k) => bar(newest - 299 + k)) };
  }),
}));

vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);

import { Chart } from "./Chart";

beforeEach(() => {
  cleanup();
  localStorage.clear();
  newest = 299;
  requests.length = 0;
});
afterEach(() => {
  cleanup();
});

async function mountChart() {
  const { container } = render(
    <Chart symbol="BTCUSDT" height={400} initialInterval="1m" />,
  );
  const canvas = container.querySelector("canvas.sm-chart__canvas") as HTMLCanvasElement;
  await waitFor(() => expect(canvas.dataset.viewFrom).toBeTruthy());
  return canvas;
}

const viewFrom = (c: HTMLCanvasElement) => Number(c.dataset.viewFrom);
const viewTo = (c: HTMLCanvasElement) => Number(c.dataset.viewTo);

function drag(canvas: HTMLCanvasElement, fromX: number, toX: number) {
  fireEvent.pointerDown(canvas, { clientX: fromX, clientY: 150, pointerId: 1, button: 0 });
  fireEvent.pointerMove(canvas, { clientX: toX, clientY: 150, pointerId: 1 });
  fireEvent.pointerUp(canvas, { clientX: toX, clientY: 150, pointerId: 1 });
}

/** Wait until at least `n` more plain (non-paging) polls have been answered. */
async function nextPolls(n: number) {
  const plain = () => requests.filter((r) => !r.includes("before=")).length;
  const target = plain() + n;
  await waitFor(() => expect(plain()).toBeGreaterThanOrEqual(target), { timeout: 4000 });
}

describe("live edge", () => {
  it("keeps the right margin the user dragged in — polls do not re-pin the last candle", async () => {
    const canvas = await mountChart();
    drag(canvas, 500, 380); // content moves left: empty future on the right
    await waitFor(() => expect(viewTo(canvas)).toBeGreaterThan(310));
    const parked = viewTo(canvas);
    await nextPolls(2);
    expect(viewTo(canvas)).toBeCloseTo(parked, 3);
  });

  it("advances with a new bar while the newest bar is on screen, margin intact", async () => {
    const canvas = await mountChart();
    drag(canvas, 500, 380);
    await waitFor(() => expect(viewTo(canvas)).toBeGreaterThan(310));
    const parked = viewTo(canvas);
    await nextPolls(1);
    newest = 300; // the provider now serves one more bar
    await waitFor(() => expect(viewTo(canvas)).toBeCloseTo(parked + 1, 3), {
      timeout: 4000,
    });
  });

  it("does not move a view parked in history when a new bar arrives", async () => {
    const canvas = await mountChart();
    drag(canvas, 300, 500); // content moves right: back in history
    await waitFor(() => expect(viewTo(canvas)).toBeLessThan(290));
    const parked = viewTo(canvas);
    await nextPolls(1);
    newest = 300;
    await nextPolls(2);
    expect(viewTo(canvas)).toBeCloseTo(parked, 3);
  });

  it("cannot be panned so far that the series leaves the screen", async () => {
    const canvas = await mountChart();
    for (let i = 0; i < 6; i++) drag(canvas, 700, 20);
    await waitFor(() => expect(viewFrom(canvas)).toBeGreaterThan(250));
    // the newest bar (index 299) is still inside the visible window
    expect(viewFrom(canvas)).toBeLessThan(299);
  });
});

describe("price auto-fit while scrolling", () => {
  it("re-fits the price scale to the bars in view on a sideways pan", async () => {
    const canvas = await mountChart();
    const before = Number(canvas.dataset.priceMin);
    // the series rises with time, so older bars sit lower: scrolling back
    // must pull the bottom of the scale down with them
    fireEvent.pointerDown(canvas, { clientX: 300, clientY: 150, pointerId: 1, button: 0 });
    fireEvent.pointerMove(canvas, { clientX: 600, clientY: 153, pointerId: 1 }); // 3 px of drift
    fireEvent.pointerUp(canvas, { clientX: 600, clientY: 153, pointerId: 1 });
    await waitFor(() => expect(Number(canvas.dataset.priceMin)).toBeLessThan(before - 2));
  });

  it("hands the price axis to the user after a deliberate vertical drag", async () => {
    const canvas = await mountChart();
    const before = Number(canvas.dataset.priceMin);
    fireEvent.pointerDown(canvas, { clientX: 300, clientY: 150, pointerId: 1, button: 0 });
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 230, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 300, clientY: 230, pointerId: 1 });
    await waitFor(() =>
      expect(Number(canvas.dataset.priceMin)).toBeGreaterThan(before + 1),
    );
    const held = Number(canvas.dataset.priceMin);
    drag(canvas, 300, 600); // a sideways pan no longer re-fits
    await waitFor(() => expect(viewTo(canvas)).toBeLessThan(290));
    expect(Number(canvas.dataset.priceMin)).toBeCloseTo(held, 6);
  });
});

describe("history paging", () => {
  it("loads the previous page at the oldest bar and keeps the view on the same bars", async () => {
    const canvas = await mountChart();
    // place a vertical line first, to prove index-anchored drawings follow
    fireEvent.contextMenu(canvas, { clientX: 300, clientY: 200 });
    fireEvent.click(await screen.findByTestId("sm-chart-context-vline"));
    const saved = () =>
      (JSON.parse(localStorage.getItem(LAYOUT_STORE_KEY) ?? "{}").BTCUSDT?.drawings ??
        []) as Drawing[];
    await waitFor(() => expect(saved()).toHaveLength(1));
    const lineIndex = saved()[0].p1?.index as number;

    drag(canvas, 100, 700); // far back: the view's left edge passes the oldest bar
    await waitFor(() =>
      expect(requests.some((r) => r.includes(`before=${T0}`))).toBe(true),
    );
    // 100 older bars were inserted in front: every index moved by +100
    await waitFor(() => expect(saved()[0].p1?.index).toBeCloseTo(lineIndex + 100, 6));
    await waitFor(() => expect(viewFrom(canvas)).toBeGreaterThan(60));
  });

  it("stops asking once the provider has nothing older", async () => {
    const canvas = await mountChart();
    drag(canvas, 100, 700);
    await waitFor(() =>
      expect(requests.some((r) => r.includes(`before=${T0}`))).toBe(true),
    );
    // second page: the mocked history ends at index -100
    drag(canvas, 100, 700);
    drag(canvas, 100, 700);
    const boundary = T0 - 100 * 60_000;
    await waitFor(() =>
      expect(
        requests.filter((r) => r.includes(`before=${boundary}`)).length,
      ).toBeGreaterThan(0),
    );
    const asked = requests.filter((r) => r.includes("before=")).length;
    drag(canvas, 100, 300);
    drag(canvas, 300, 100);
    await nextPolls(2);
    expect(requests.filter((r) => r.includes("before=")).length).toBe(asked);
  });
});

describe("drawings follow time, not bar position", () => {
  const savedDrawings = () =>
    (JSON.parse(localStorage.getItem(LAYOUT_STORE_KEY) ?? "{}").BTCUSDT?.drawings ??
      []) as Drawing[];

  it("a drawing is still on the same candle after the chart is reopened later", async () => {
    const canvas = await mountChart();
    fireEvent.contextMenu(canvas, { clientX: 300, clientY: 200 });
    fireEvent.click(await screen.findByTestId("sm-chart-context-vline"));
    await waitFor(() => expect(savedDrawings()).toHaveLength(1));
    const placed = savedDrawings()[0].p1 as { index: number; t?: number };
    // the anchor remembers the moment it sits on: minute `index` of the series
    expect(placed.t).toBeCloseTo(T0 + placed.index * 60_000, 3);

    // Close the chart; 50 new bars print; reopen. The provider now serves
    // minutes 50..349, so the same candle is 50 positions further left.
    cleanup();
    newest = 349;
    await mountChart();
    await waitFor(() =>
      expect(savedDrawings()[0].p1?.index).toBeCloseTo(placed.index - 50, 6),
    );
    expect(savedDrawings()[0].p1?.t).toBe(placed.t);
  });

  it("dragging a drawing moves the time it remembers", async () => {
    const canvas = await mountChart();
    fireEvent.contextMenu(canvas, { clientX: 300, clientY: 200 });
    fireEvent.click(await screen.findByTestId("sm-chart-context-vline"));
    await waitFor(() => expect(savedDrawings()).toHaveLength(1));
    const before = savedDrawings()[0].p1 as { index: number; t: number };
    // grab the line (x = 300) and drag it 82 px to the right
    fireEvent.pointerDown(canvas, { clientX: 300, clientY: 120, pointerId: 3, button: 0 });
    fireEvent.pointerMove(canvas, { clientX: 382, clientY: 120, pointerId: 3 });
    fireEvent.pointerUp(canvas, { clientX: 382, clientY: 120, pointerId: 3 });
    await waitFor(() =>
      expect(savedDrawings()[0].p1?.index).toBeGreaterThan(before.index + 5),
    );
    const after = savedDrawings()[0].p1 as { index: number; t: number };
    expect(after.t).toBeCloseTo(T0 + after.index * 60_000, 3);
    expect(after.t).toBeGreaterThan(before.t);
  });

  it("gives a time to a drawing saved before times existed, where it stands", async () => {
    localStorage.setItem(
      LAYOUT_STORE_KEY,
      JSON.stringify({
        BTCUSDT: {
          drawings: [
            {
              id: "old",
              kind: "trend",
              p1: { index: 150, price: 110 },
              p2: { index: 250, price: 120 },
            },
          ],
        },
      }),
    );
    await mountChart();
    await waitFor(() => expect(savedDrawings()[0]?.p1?.t).toBe(T0 + 150 * 60_000));
    expect(savedDrawings()[0].p1?.index).toBe(150);
    expect(savedDrawings()[0].p2?.t).toBe(T0 + 250 * 60_000);
  });
});
