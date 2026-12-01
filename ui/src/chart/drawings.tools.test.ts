/**
 * Drawing tools (milestone 4) — catalog, construction, shared pixel geometry,
 * hit testing, the in-progress preview and move / reshape helpers.
 *
 * The mapper stubs are the `(index) => x` / `(price) => y` functions the
 * renderer passes, so every geometric expectation below is in the same
 * pixel space the user sees.
 */
import { describe, expect, it } from "vitest";
import {
  DRAWING_TEXT_MAX,
  DRAW_TOOLS,
  addDrawing,
  clipLine,
  createDrawing,
  drawToolById,
  drawToolGroups,
  drawingHandles,
  drawingShapes,
  hitTestDrawing,
  hitTestHandle,
  isDrawingKind,
  mapDrawingPoints,
  previewDrawing,
  setDrawingPoint,
  type Drawing,
  type DrawingShape,
  type PixelBounds,
} from "./drawings";

/** 1 bar index = 10 px; 1 price unit = 1 px (inverted y as on a chart). */
const toX = (index: number): number => index * 10;
const toY = (price: number): number => 200 - price;
const BOUNDS: PixelBounds = { left: 0, right: 400, top: 0, bottom: 200 };

const segments = (shapes: DrawingShape[]) =>
  shapes.filter(
    (s): s is Extract<DrawingShape, { type: "segment" }> => s.type === "segment",
  );

function make(kind: Drawing["kind"], pts: [number, number][], text?: string): Drawing {
  const d = createDrawing(
    kind,
    pts.map(([index, price]) => ({ index, price })),
    text,
  );
  if (!d) throw new Error(`could not build ${kind}`);
  return d;
}

describe("tool catalog", () => {
  it("lists 15 unique tools, each resolvable and grouped", () => {
    expect(DRAW_TOOLS).toHaveLength(15);
    expect(new Set(DRAW_TOOLS.map((t) => t.id)).size).toBe(15);
    for (const tool of DRAW_TOOLS) {
      expect(drawToolById(tool.id)).toBe(tool);
      expect(isDrawingKind(tool.id)).toBe(true);
      expect([1, 2, 3]).toContain(tool.points);
    }
    expect(isDrawingKind("nope")).toBe(false);
    expect(drawToolGroups().map((g) => g.group)).toEqual([
      "Lines",
      "Channels",
      "Fibonacci",
      "Shapes",
      "Annotations",
    ]);
    expect(drawToolGroups().reduce((n, g) => n + g.tools.length, 0)).toBe(15);
  });
});

describe("createDrawing / addDrawing", () => {
  it("needs every anchor of the tool and rejects non-finite ones", () => {
    expect(
      createDrawing("triangle", [
        { index: 1, price: 1 },
        { index: 2, price: 2 },
      ]),
    ).toBeNull();
    expect(
      createDrawing("ray", [
        { index: 1, price: 1 },
        { index: Number.NaN, price: 2 },
      ]),
    ).toBeNull();
    expect(createDrawing("vline", [{ index: 3, price: 50 }])?.p1).toEqual({
      index: 3,
      price: 50,
    });
    const list = addDrawing([], "rect", [{ index: 1, price: 1 }]);
    expect(list).toHaveLength(0);
  });

  it("copies anchors, pins a horizontal segment to its first price and cleans text", () => {
    const p1 = { index: 1, price: 10 };
    const d = make("hsegment", [
      [1, 10],
      [9, 99],
    ]);
    expect(d.p2).toEqual({ index: 9, price: 10 });
    const t = createDrawing("trend", [p1, { index: 2, price: 20 }]);
    expect(t?.p1).not.toBe(p1);
    const note = make("note", [[4, 40]], `  hello   world ${"x".repeat(200)}`);
    expect(note.text?.startsWith("hello world x")).toBe(true);
    expect(note.text?.length).toBe(DRAWING_TEXT_MAX);
    expect(
      make("trend", [
        [1, 1],
        [2, 2],
      ]).text,
    ).toBeUndefined();
  });
});

describe("clipLine", () => {
  it("clips an infinite line to the bounds and keeps only the forward half for rays", () => {
    const full = clipLine(100, 100, 200, 100, BOUNDS);
    expect(full).toEqual({ x1: 0, y1: 100, x2: 400, y2: 100 });
    const ray = clipLine(100, 100, 200, 100, BOUNDS, true);
    expect(ray).toEqual({ x1: 100, y1: 100, x2: 400, y2: 100 });
    const diagonal = clipLine(0, 0, 10, 10, BOUNDS);
    expect(diagonal?.x2).toBeCloseTo(200, 10);
    expect(diagonal?.y2).toBeCloseTo(200, 10);
  });

  it("returns null for coincident points and for lines that miss the bounds", () => {
    expect(clipLine(5, 5, 5, 5, BOUNDS)).toBeNull();
    expect(clipLine(0, 300, 400, 300, BOUNDS)).toBeNull();
    // a ray pointing away from the rectangle
    expect(clipLine(500, 100, 600, 100, BOUNDS, true)).toBeNull();
  });
});

describe("drawingShapes", () => {
  it("vertical line spans the pane; horizontal ray runs to the right edge", () => {
    const v = segments(drawingShapes(make("vline", [[12, 50]]), toX, toY, BOUNDS));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ x1: 120, y1: 0, x2: 120, y2: 200, dashed: true });
    const r = segments(drawingShapes(make("hray", [[12, 50]]), toX, toY, BOUNDS));
    expect(r[0]).toMatchObject({ x1: 120, y1: 150, x2: 400, y2: 150 });
  });

  it("ray starts at its origin; the extended line crosses the whole pane", () => {
    const pts: [number, number][] = [
      [10, 100],
      [20, 100],
    ];
    const ray = segments(drawingShapes(make("ray", pts), toX, toY, BOUNDS))[0];
    expect(ray.x1).toBe(100);
    expect(ray.x2).toBe(400);
    const line = segments(drawingShapes(make("line", pts), toX, toY, BOUNDS))[0];
    expect(line.x1).toBe(0);
    expect(line.x2).toBe(400);
  });

  it("parallel lines share a slope; the channel adds a dashed midline", () => {
    // base through (10,100)-(20,110): slope 1 price/bar; p3 at (10,140) -> offset +40
    const pts: [number, number][] = [
      [10, 100],
      [20, 110],
      [10, 140],
    ];
    const par = segments(drawingShapes(make("parallel", pts), toX, toY, BOUNDS));
    expect(par).toHaveLength(2);
    const slope = (s: { x1: number; y1: number; x2: number; y2: number }) =>
      (s.y2 - s.y1) / (s.x2 - s.x1);
    expect(slope(par[0])).toBeCloseTo(slope(par[1]), 10);
    const ch = segments(drawingShapes(make("channel", pts), toX, toY, BOUNDS));
    expect(ch).toHaveLength(3);
    expect(ch[2]).toMatchObject({ dashed: true, weight: "minor" });
    // the second line passes through p3's pixel (100, 60)
    expect(hitTestDrawing(make("parallel", pts), 100, 60, toX, toY, 1, BOUNDS)).toBe(true);
    // the midline passes halfway: (100, 80)
    expect(hitTestDrawing(make("channel", pts), 100, 80, toX, toY, 1, BOUNDS)).toBe(true);
    expect(hitTestDrawing(make("parallel", pts), 100, 80, toX, toY, 1, BOUNDS)).toBe(false);
  });

  it("a vertical channel base shifts along time instead of dividing by zero", () => {
    const shapes = segments(
      drawingShapes(
        make("parallel", [
          [10, 50],
          [10, 150],
          [14, 80],
        ]),
        toX,
        toY,
        BOUNDS,
      ),
    );
    expect(shapes).toHaveLength(2);
    expect(shapes[1].x1).toBeCloseTo(140, 10);
    expect(shapes[1].x2).toBeCloseTo(140, 10);
  });

  it("rectangle, triangle and circle produce closed outlines", () => {
    const rect = drawingShapes(
      make("rect", [
        [5, 150],
        [15, 100],
      ]),
      toX,
      toY,
      BOUNDS,
    );
    expect(rect).toEqual([
      {
        type: "polygon",
        points: [
          [50, 50],
          [150, 50],
          [150, 100],
          [50, 100],
        ],
      },
    ]);
    const tri = drawingShapes(
      make("triangle", [
        [1, 10],
        [5, 50],
        [9, 10],
      ]),
      toX,
      toY,
      BOUNDS,
    );
    expect(tri[0]).toMatchObject({ type: "polygon" });
    const circle = drawingShapes(
      make("circle", [
        [10, 100],
        [13, 60],
      ]),
      toX,
      toY,
      BOUNDS,
    );
    expect(circle).toEqual([{ type: "circle", cx: 100, cy: 100, r: 50 }]);
  });

  it("note and tag carry their text; an unmappable anchor paints nothing", () => {
    const note = drawingShapes(make("note", [[10, 100]], "earnings"), toX, toY, BOUNDS);
    expect(note.find((s) => s.type === "label")).toMatchObject({
      text: "earnings",
      boxed: true,
    });
    const tag = drawingShapes(make("tag", [[10, 100]], "stop"), toX, toY, BOUNDS);
    expect(tag.find((s) => s.type === "label")).toMatchObject({ text: "stop" });
    expect(segments(tag)[0]).toMatchObject({ x1: 100, x2: 400, dashed: true });
    // log mode maps a non-positive price to NaN — the drawing is skipped
    const nanY = (v: number) => (v <= 0 ? Number.NaN : 200 - v);
    expect(
      drawingShapes(
        make("trend", [
          [1, -5],
          [9, 50],
        ]),
        toX,
        nanY,
        BOUNDS,
      ),
    ).toEqual([]);
  });
});

describe("hit testing the new tools", () => {
  it("tests outlines only: inside a rectangle or circle is not a hit", () => {
    const rect = make("rect", [
      [5, 150],
      [15, 100],
    ]);
    expect(hitTestDrawing(rect, 50, 75, toX, toY, 3, BOUNDS)).toBe(true); // left edge
    expect(hitTestDrawing(rect, 100, 75, toX, toY, 3, BOUNDS)).toBe(false); // interior
    const circle = make("circle", [
      [10, 100],
      [13, 60],
    ]);
    expect(hitTestDrawing(circle, 150, 100, toX, toY, 3, BOUNDS)).toBe(true); // on the ring
    expect(hitTestDrawing(circle, 100, 100, toX, toY, 3, BOUNDS)).toBe(false); // center
  });

  it("a ray is not hit behind its origin; an extended line is", () => {
    const pts: [number, number][] = [
      [10, 100],
      [20, 100],
    ];
    expect(hitTestDrawing(make("ray", pts), 50, 100, toX, toY, 3, BOUNDS)).toBe(false);
    expect(hitTestDrawing(make("ray", pts), 350, 100, toX, toY, 3, BOUNDS)).toBe(true);
    expect(hitTestDrawing(make("line", pts), 50, 100, toX, toY, 3, BOUNDS)).toBe(true);
  });

  it("finds the anchor handle under the pointer (1-based)", () => {
    const tri = make("triangle", [
      [1, 10],
      [5, 50],
      [9, 10],
    ]);
    expect(drawingHandles(tri, toX, toY)).toEqual([
      [10, 190],
      [50, 150],
      [90, 190],
    ]);
    expect(hitTestHandle(tri, 51, 151, toX, toY, 5)).toBe(2);
    expect(hitTestHandle(tri, 90, 190, toX, toY, 5)).toBe(3);
    expect(hitTestHandle(tri, 300, 20, toX, toY, 5)).toBe(0);
    expect(drawingHandles(make("hline", [[0, 42]]), toX, toY)).toEqual([]);
  });
});

describe("previewDrawing", () => {
  it("shows a one-point tool at the cursor and the base segment of a three-point tool", () => {
    const cursor = { index: 5, price: 50 };
    expect(previewDrawing("hline", [], cursor)).toMatchObject({
      id: "preview",
      kind: "hline",
      price: 50,
    });
    expect(previewDrawing("trend", [], cursor)).toBeNull();
    const base = previewDrawing("channel", [{ index: 1, price: 10 }], cursor);
    expect(base).toMatchObject({ id: "preview", kind: "trend" });
    const full = previewDrawing(
      "channel",
      [
        { index: 1, price: 10 },
        { index: 3, price: 30 },
      ],
      cursor,
    );
    expect(full).toMatchObject({ id: "preview", kind: "channel", p3: cursor });
    expect(previewDrawing("trend", [{ index: 1, price: 10 }], null)).toBeNull();
  });
});

describe("moving and reshaping", () => {
  it("mapDrawingPoints moves every anchor and the hline price", () => {
    const shift = (p: { index: number; price: number }) => ({
      index: p.index + 2,
      price: p.price + 5,
    });
    const tri = mapDrawingPoints(
      make("triangle", [
        [1, 10],
        [5, 50],
        [9, 10],
      ]),
      shift,
    );
    expect(tri.p1).toEqual({ index: 3, price: 15 });
    expect(tri.p3).toEqual({ index: 11, price: 15 });
    const h = mapDrawingPoints(make("hline", [[0, 42]]), shift);
    expect(h.price).toBe(47);
    // a non-finite mapping leaves the anchor in place
    const stuck = mapDrawingPoints(make("vline", [[4, 40]]), () => ({
      index: Number.NaN,
      price: 1,
    }));
    expect(stuck.p1).toEqual({ index: 4, price: 40 });
  });

  it("setDrawingPoint reshapes one anchor and keeps a horizontal segment level", () => {
    const t = setDrawingPoint(
      make("trend", [
        [1, 10],
        [5, 50],
      ]),
      2,
      { index: 8, price: 80 },
    );
    expect(t.p1).toEqual({ index: 1, price: 10 });
    expect(t.p2).toEqual({ index: 8, price: 80 });
    const seg = setDrawingPoint(
      make("hsegment", [
        [1, 10],
        [5, 10],
      ]),
      2,
      { index: 7, price: 30 },
    );
    expect(seg.p1).toEqual({ index: 1, price: 30 });
    expect(seg.p2).toEqual({ index: 7, price: 30 });
    const same = make("trend", [
      [1, 10],
      [5, 50],
    ]);
    expect(setDrawingPoint(same, 1, { index: Number.NaN, price: 1 })).toBe(same);
  });
});
