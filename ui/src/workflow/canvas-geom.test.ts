import { describe, expect, it } from "vitest";
import {
  DEFAULT_VIEWPORT,
  NODE_WIDTH,
  PORT_START_Y,
  ZOOM_MAX,
  ZOOM_MIN,
  clampZoom,
  downstreamIds,
  edgePath,
  fitViewport,
  graphBounds,
  groupPalette,
  nearestInputPort,
  nodeHeight,
  portPosition,
  previewOutput,
  screenToWorld,
  stateStyle,
  zoomAt,
} from "./canvas-geom";
import { buildNodeCatalog } from "./catalog";
import type { NodeDef, WorkflowGraph } from "./types";

const catalog = buildNodeCatalog([
  { code: "ANR", name: "Analyst", category: "equity" },
  { code: "BETA", name: "Beta", category: "risk" },
]);
const defs = new Map(catalog);

function graph(partial: Partial<WorkflowGraph>): WorkflowGraph {
  return {
    schemaVersion: 1,
    id: "g",
    name: "g",
    description: "",
    nodes: [],
    edges: [],
    ...partial,
  };
}

describe("port geometry", () => {
  const filter = defs.get("transform.filter") as NodeDef;

  it("places input dots on the left edge and output dots on the right edge", () => {
    const node = { x: 100, y: 50 };
    expect(portPosition(node, filter, "in", "table")).toEqual({
      x: 100,
      y: 50 + PORT_START_Y,
    });
    expect(portPosition(node, filter, "out", "table")).toEqual({
      x: 100 + NODE_WIDTH,
      y: 50 + PORT_START_Y,
    });
  });

  it("returns null for a port the node does not have", () => {
    expect(portPosition({ x: 0, y: 0 }, filter, "in", "nope")).toBeNull();
    expect(portPosition({ x: 0, y: 0 }, undefined, "out", "table")).toBeNull();
  });

  it("grows node height with the number of ports and never drops below the minimum", () => {
    expect(nodeHeight(undefined)).toBe(56);
    const many = {
      ...filter,
      inputs: Array.from({ length: 6 }, (_, i) => ({
        id: `i${i}`,
        label: `i${i}`,
        type: "any" as const,
        required: false,
      })),
    };
    expect(nodeHeight(many)).toBeGreaterThan(nodeHeight(filter));
  });

  it("builds a cubic bezier between two dots", () => {
    const d = edgePath({ x: 0, y: 0 }, { x: 200, y: 40 });
    expect(d.startsWith("M 0 0 C ")).toBe(true);
    expect(d.endsWith("200 40")).toBe(true);
  });

  it("finds the nearest input port within the radius and ignores farther ones", () => {
    const g = graph({
      nodes: [
        {
          id: "a",
          kind: "transform.filter",
          x: 0,
          y: 0,
          params: {},
          continueOnFail: false,
          disabled: false,
        },
      ],
    });
    const hit = nearestInputPort(g, defs, { x: 2, y: PORT_START_Y + 1 }, 10);
    expect(hit).toEqual({ node: "a", port: "table" });
    expect(nearestInputPort(g, defs, { x: 500, y: 500 }, 10)).toBeNull();
  });
});

describe("viewport", () => {
  it("maps screen to world with the viewport transform", () => {
    expect(screenToWorld({ tx: 100, ty: 50, k: 2 }, 300, 150)).toEqual({ x: 100, y: 50 });
  });

  it("keeps the world point under the cursor fixed while zooming", () => {
    const view = { tx: 30, ty: -20, k: 1.5 };
    const before = screenToWorld(view, 240, 180);
    const zoomed = zoomAt(view, 240, 180, 1.7);
    const after = screenToWorld(zoomed, 240, 180);
    expect(after.x).toBeCloseTo(before.x, 9);
    expect(after.y).toBeCloseTo(before.y, 9);
  });

  it("clamps zoom and rejects non-finite values", () => {
    expect(clampZoom(100)).toBe(ZOOM_MAX);
    expect(clampZoom(0.001)).toBe(ZOOM_MIN);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(zoomAt(DEFAULT_VIEWPORT, 0, 0, 1000).k).toBe(ZOOM_MAX);
  });

  it("fits the graph bounds inside the screen", () => {
    const g = graph({
      nodes: [
        {
          id: "a",
          kind: "transform.filter",
          x: 0,
          y: 0,
          params: {},
          continueOnFail: false,
          disabled: false,
        },
        {
          id: "b",
          kind: "transform.filter",
          x: 800,
          y: 600,
          params: {},
          continueOnFail: false,
          disabled: false,
        },
      ],
    });
    const bounds = graphBounds(g, defs);
    expect(bounds).not.toBeNull();
    const view = fitViewport(bounds, 800, 600);
    const topLeft = {
      x: bounds!.minX * view.k + view.tx,
      y: bounds!.minY * view.k + view.ty,
    };
    const bottomRight = {
      x: bounds!.maxX * view.k + view.tx,
      y: bounds!.maxY * view.k + view.ty,
    };
    expect(topLeft.x).toBeGreaterThanOrEqual(0);
    expect(topLeft.y).toBeGreaterThanOrEqual(0);
    expect(bottomRight.x).toBeLessThanOrEqual(800);
    expect(bottomRight.y).toBeLessThanOrEqual(600);
  });

  it("falls back to the default view for an empty graph or zero-size screen", () => {
    expect(graphBounds(graph({}), defs)).toBeNull();
    expect(fitViewport(null, 800, 600)).toEqual(DEFAULT_VIEWPORT);
    expect(fitViewport({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, 0, 600)).toEqual(
      DEFAULT_VIEWPORT,
    );
  });
});

describe("palette grouping", () => {
  it("orders built-in logic groups first and filters by label, kind, group or description", () => {
    const groups = groupPalette(catalog.values(), "");
    const names = groups.map((g) => g.group);
    expect(names.indexOf("Transform")).toBeLessThan(names.indexOf("Alerts"));
    expect(names).toContain("equity");

    const byKind = groupPalette(catalog.values(), "fn:anr");
    expect(byKind.flatMap((g) => g.defs.map((d) => d.kind))).toEqual(["fn:ANR"]);

    const none = groupPalette(catalog.values(), "zzz-not-a-node");
    expect(none).toEqual([]);
  });

  it("keeps the function's own group label for data functions", () => {
    const risk = groupPalette(catalog.values(), "beta").find((g) => g.group === "risk");
    expect(risk?.defs[0]?.kind).toBe("fn:BETA");
  });
});

describe("output preview", () => {
  it("shows a null output as a gap, never as zero", () => {
    expect(previewOutput(null)).toBe("null (gap, no data)");
    expect(previewOutput(undefined)).toBe("no output yet");
  });

  it("counts table rows and bounds the preview", () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ i }));
    const text = previewOutput(rows);
    expect(text.startsWith("8 rows")).toBe(true);
    expect(text).toContain("3 more rows");
  });

  it("truncates long records", () => {
    const text = previewOutput({ blob: "x".repeat(5000) }, 100);
    expect(text.endsWith("... truncated")).toBe(true);
    expect(text.length).toBeLessThan(130);
  });
});

describe("state style and downstream", () => {
  it("maps run states to labels and tones; unknown states read as idle", () => {
    expect(stateStyle("ok").tone).toBe("positive");
    expect(stateStyle("error").tone).toBe("negative");
    expect(stateStyle("skipped").label).toBe("skipped");
    expect(stateStyle(undefined)).toEqual({ label: "idle", tone: "muted" });
  });

  it("returns the node and everything downstream of it", () => {
    const g = graph({
      nodes: ["a", "b", "c", "d"].map((id) => ({
        id,
        kind: "transform.filter",
        x: 0,
        y: 0,
        params: {},
        continueOnFail: false,
        disabled: false,
      })),
      edges: [
        { id: "e1", from: "a", fromPort: "table", to: "b", toPort: "table" },
        { id: "e2", from: "b", fromPort: "table", to: "c", toPort: "table" },
      ],
    });
    expect([...downstreamIds(g, "b")].sort()).toEqual(["b", "c"]);
    expect([...downstreamIds(g, "d")]).toEqual(["d"]);
  });
});
