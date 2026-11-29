import { describe, expect, it } from "vitest";
import { buildNodeCatalog } from "./catalog";
import {
  addNode,
  canConnect,
  commitHistory,
  connect,
  copySubgraph,
  createHistory,
  duplicateSubgraph,
  emptyGraph,
  moveNode,
  pasteSubgraph,
  redoHistory,
  removeEdges,
  removeNodes,
  undoHistory,
  updateNode,
} from "./graph-ops";
import type { WorkflowGraph } from "./types";

const catalog = buildNodeCatalog([{ code: "ANR", name: "Analyst", category: "equity" }]);

function build(): WorkflowGraph {
  let g = emptyGraph("g1");
  let r = addNode(g, catalog, "fn:ANR", { x: 0, y: 0 });
  g = r.graph;
  r = addNode(r.graph, catalog, "transform.map", { x: 200, y: 0 });
  g = r.graph;
  r = addNode(r.graph, catalog, "transform.filter", { x: 400, y: 0 });
  g = r.graph;
  const c1 = connect(
    g,
    catalog,
    { node: "n1", port: "result" },
    { node: "n2", port: "table" },
  );
  if (!c1.ok) throw new Error(c1.reason);
  const c2 = connect(
    c1.graph,
    catalog,
    { node: "n2", port: "table" },
    { node: "n3", port: "table" },
  );
  if (!c2.ok) throw new Error(c2.reason);
  return c2.graph;
}

describe("addNode", () => {
  it("assigns the next free id and default params", () => {
    const { graph, nodeId } = addNode(emptyGraph("g"), catalog, "transform.filter", {
      x: 10,
      y: 20,
    });
    expect(nodeId).toBe("n1");
    expect(graph.nodes[0]).toMatchObject({
      kind: "transform.filter",
      x: 10,
      y: 20,
      disabled: false,
    });
    expect(graph.nodes[0]?.params).toMatchObject({ op: "gte", value: 0 });
  });

  it("refuses an unknown kind", () => {
    expect(() => addNode(emptyGraph("g"), catalog, "nope", { x: 0, y: 0 })).toThrow(
      /Unknown node type/,
    );
  });
});

describe("connect and canConnect", () => {
  it("connects compatible ports and records the edge", () => {
    const g = build();
    expect(g.edges.map((e) => e.id)).toEqual(["e1", "e2"]);
  });

  it("refuses a self connection", () => {
    const g = build();
    const check = canConnect(
      g,
      catalog,
      { node: "n1", port: "result" },
      { node: "n1", port: "result" },
    );
    expect(check.ok).toBe(false);
  });

  it("refuses a type mismatch", () => {
    let g = addNode(emptyGraph("g"), catalog, "alert.notify", { x: 0, y: 0 }).graph;
    g = addNode(g, catalog, "transform.filter", { x: 0, y: 0 }).graph;
    const check = canConnect(
      g,
      catalog,
      { node: "n1", port: "signal" },
      { node: "n2", port: "table" },
    );
    expect(check).toMatchObject({ ok: false });
  });

  it("refuses a second edge into a connected input", () => {
    const g = build();
    const check = canConnect(
      g,
      catalog,
      { node: "n1", port: "result" },
      { node: "n2", port: "table" },
    );
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toContain("already connected");
  });

  it("refuses an edge that would close a cycle", () => {
    let g = addNode(emptyGraph("c"), catalog, "transform.filter", { x: 0, y: 0 }).graph;
    g = addNode(g, catalog, "transform.map", { x: 0, y: 0 }).graph;
    const linked = connect(
      g,
      catalog,
      { node: "n1", port: "table" },
      { node: "n2", port: "table" },
    );
    if (!linked.ok) throw new Error(linked.reason);
    const check = canConnect(
      linked.graph,
      catalog,
      { node: "n2", port: "table" },
      { node: "n1", port: "table" },
    );
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toContain("cycle");
  });

  it("refuses a missing port", () => {
    const g = build();
    const check = canConnect(
      g,
      catalog,
      { node: "n1", port: "nope" },
      { node: "n3", port: "table" },
    );
    expect(check.ok).toBe(false);
  });
});

describe("delete, move and update", () => {
  it("removes nodes together with their incident edges", () => {
    const g = removeNodes(build(), ["n2"]);
    expect(g.nodes.map((n) => n.id)).toEqual(["n1", "n3"]);
    expect(g.edges).toEqual([]);
  });

  it("removes a single edge by id", () => {
    const g = removeEdges(build(), ["e1"]);
    expect(g.edges.map((e) => e.id)).toEqual(["e2"]);
  });

  it("moves and updates one node without touching others", () => {
    let g = moveNode(build(), "n2", 55, 66);
    g = updateNode(g, "n2", {
      disabled: true,
      continueOnFail: true,
      params: { field: "symbol" },
    });
    const node = g.nodes.find((n) => n.id === "n2");
    expect(node).toMatchObject({
      x: 55,
      y: 66,
      disabled: true,
      continueOnFail: true,
      params: { field: "symbol" },
    });
    expect(g.nodes.find((n) => n.id === "n1")?.x).toBe(0);
  });
});

describe("copy, paste and duplicate", () => {
  it("copies only the selection and keeps edges wholly inside it", () => {
    const clip = copySubgraph(build(), ["n1", "n2"]);
    expect(clip.nodes.map((n) => n.id)).toEqual(["n1", "n2"]);
    expect(clip.edges.map((e) => e.id)).toEqual(["e1"]);
  });

  it("pastes with fresh ids, offsets positions and remaps edges", () => {
    const clip = copySubgraph(build(), ["n1", "n2"]);
    const { graph, idMap } = pasteSubgraph(build(), clip, { dx: 5, dy: 7 });
    expect(idMap).toEqual({ n1: "n4", n2: "n5" });
    expect(graph.nodes.find((n) => n.id === "n4")).toMatchObject({
      x: 5,
      y: 7,
      kind: "fn:ANR",
    });
    expect(graph.edges.find((e) => e.from === "n4" && e.to === "n5")).toBeDefined();
    expect(new Set(graph.edges.map((e) => e.id)).size).toBe(graph.edges.length);
  });

  it("duplicates a selection and does not share param objects with the source", () => {
    const source = build();
    const { graph } = duplicateSubgraph(source, ["n2"]);
    const copy = graph.nodes.find((n) => n.id === "n4");
    expect(copy?.kind).toBe("transform.map");
    expect(copy?.params).not.toBe(source.nodes[1]?.params);
  });
});

describe("undo and redo history", () => {
  it("steps back and forward through distinct graphs", () => {
    const first = emptyGraph("h");
    const second = { ...first, name: "step one" };
    const third = addNode(second, catalog, "fn:ANR", { x: 0, y: 0 }).graph;
    let h = createHistory(first);
    h = commitHistory(h, second);
    h = commitHistory(h, third);
    expect(h.present).toBe(third);
    h = undoHistory(h);
    expect(h.present).toBe(second);
    h = redoHistory(h);
    expect(h.present).toBe(third);
  });

  it("ignores a commit that does not change the graph", () => {
    const g = emptyGraph("h");
    const h = createHistory(g);
    expect(commitHistory(h, { ...g })).toBe(h);
  });

  it("clears the redo stack on a new commit and respects the limit", () => {
    let h = createHistory(emptyGraph("h"), 2);
    for (let i = 0; i < 4; i += 1) {
      h = commitHistory(h, { ...emptyGraph("h"), name: `v${i}` });
    }
    expect(h.past).toHaveLength(2);
    h = undoHistory(h);
    h = commitHistory(h, { ...emptyGraph("h"), name: "new" });
    expect(h.future).toEqual([]);
  });

  it("does nothing when there is nothing to undo or redo", () => {
    const h = createHistory(emptyGraph("h"));
    expect(undoHistory(h)).toBe(h);
    expect(redoHistory(h)).toBe(h);
  });
});
