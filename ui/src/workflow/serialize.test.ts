import { describe, expect, it } from "vitest";
import { buildNodeCatalog } from "./catalog";
import { exportWorkflow, importWorkflow, WORKFLOW_FORMAT } from "./serialize";
import { runGraph } from "./execute";
import { emptyGraph, addNode, connect } from "./graph-ops";

const catalog = buildNodeCatalog([{ code: "ANR", name: "Analyst", category: "equity" }]);

function sample() {
  let g = emptyGraph("wf-1", "Scan");
  g = { ...g, description: "daily scan" };
  g = addNode(g, catalog, "fn:ANR", { x: 1, y: 2 }).graph;
  g = addNode(g, catalog, "transform.map", { x: 3, y: 4 }).graph;
  const linked = connect(
    g,
    catalog,
    { node: "n1", port: "result" },
    { node: "n2", port: "table" },
  );
  if (!linked.ok) throw new Error(linked.reason);
  return linked.graph;
}

describe("exportWorkflow and importWorkflow", () => {
  it("round-trips a graph without loss", () => {
    const original = sample();
    const text = exportWorkflow(original);
    expect(JSON.parse(text).format).toBe(WORKFLOW_FORMAT);
    const result = importWorkflow(text, catalog);
    expect(result.error).toBeNull();
    expect(result.graph).toEqual(original);
    expect(result.startMode).toBe("paper");
    expect(result.skippedNodes).toEqual({});
    expect(result.warnings).toEqual([]);
  });

  it("drops unknown node types with a count and drops their edges", () => {
    const text = JSON.stringify({
      schemaVersion: 1,
      name: "mixed",
      nodes: [
        { id: "a", kind: "fn:ANR" },
        { id: "x", kind: "future.magic" },
        { id: "y", kind: "future.magic" },
        { id: "b", kind: "transform.map", params: { field: "symbol" } },
      ],
      edges: [
        { id: "e1", from: "a", fromPort: "result", to: "b", toPort: "table" },
        { id: "e2", from: "x", fromPort: "result", to: "b", toPort: "table" },
      ],
    });
    const result = importWorkflow(text, catalog);
    expect(result.graph?.nodes.map((n) => n.id)).toEqual(["a", "b"]);
    expect(result.skippedNodes).toEqual({ "future.magic": 2 });
    expect(result.graph?.edges.map((e) => e.id)).toEqual(["e1"]);
    expect(result.skippedEdgeCount).toBe(1);
    expect(result.warnings.join(" ")).toContain("2 nodes of unknown type");
  });

  it("skips edges that point at unknown ports or mismatched types", () => {
    const text = JSON.stringify({
      nodes: [
        { id: "a", kind: "alert.notify" },
        { id: "b", kind: "transform.map", params: { field: "x" } },
      ],
      edges: [
        { id: "e1", from: "a", fromPort: "signal", to: "b", toPort: "table" },
        { id: "e2", from: "a", fromPort: "ghost", to: "b", toPort: "table" },
        { from: "a" },
      ],
    });
    const result = importWorkflow(text, catalog);
    expect(result.graph?.edges).toEqual([]);
    expect(result.skippedEdgeCount).toBe(3);
  });

  it("keeps the first of two edges into the same input", () => {
    const text = JSON.stringify({
      nodes: [
        { id: "a", kind: "fn:ANR" },
        { id: "c", kind: "fn:ANR" },
        { id: "b", kind: "transform.map", params: { field: "x" } },
      ],
      edges: [
        { id: "e1", from: "a", fromPort: "result", to: "b", toPort: "table" },
        { id: "e2", from: "c", fromPort: "result", to: "b", toPort: "table" },
      ],
    });
    const result = importWorkflow(text, catalog);
    expect(result.graph?.edges.map((e) => e.from)).toEqual(["a"]);
    expect(result.skippedEdgeCount).toBe(1);
  });

  it("reports invalid JSON and a missing node list as errors", () => {
    expect(importWorkflow("{not json", catalog).error).toMatch(/not valid JSON/);
    expect(importWorkflow("[]", catalog).error).toMatch(
      /does not contain a workflow object/,
    );
    expect(importWorkflow('{"name":"x"}', catalog).error).toMatch(/no "nodes" list/);
  });

  it("warns about a newer schema and still imports what it understands", () => {
    const text = JSON.stringify({
      schemaVersion: 9,
      nodes: [{ id: "a", kind: "fn:ANR", extra: true }],
      edges: [],
    });
    const result = importWorkflow(text, catalog);
    expect(result.graph?.nodes).toHaveLength(1);
    expect(result.warnings.join(" ")).toContain("newer schema");
  });

  it("always imports in PAPER: an imported order node simulates on run", async () => {
    const orderCatalog = buildNodeCatalog([
      { code: "BETA", name: "Beta", category: "equity" },
    ]);
    const text = JSON.stringify({
      nodes: [
        { id: "f", kind: "fn:BETA" },
        {
          id: "t",
          kind: "logic.condition",
          params: { field: "beta", op: "gt", threshold: 0 },
        },
        {
          id: "o",
          kind: "trade.order",
          params: { symbol: "AAA", side: "buy", quantity: 1, orderType: "market" },
        },
      ],
      edges: [
        { id: "e0", from: "f", fromPort: "result", to: "t", toPort: "value" },
        { id: "e1", from: "t", fromPort: "true", to: "o", toPort: "trigger" },
      ],
      mode: "live",
    });
    const result = importWorkflow(text, orderCatalog);
    expect(result.startMode).toBe("paper");
    expect(result.graph).not.toBeNull();
    const run = await runGraph(result.graph!, orderCatalog, {
      runFunction: async () => ({ data: { beta: 5 } }),
      placeOrder: async () => ({ status: "submitted" }),
    });
    expect(run.mode).toBe("paper");
    expect(run.orders).toHaveLength(1);
    expect(run.orders.every((o) => o.mode === "paper")).toBe(true);
  });

  it("uses safe defaults for missing optional fields", () => {
    const result = importWorkflow(
      JSON.stringify({ nodes: [{ id: "a", kind: "fn:ANR" }] }),
      catalog,
    );
    expect(result.graph).toMatchObject({
      name: "Imported workflow",
      description: "",
      edges: [],
    });
    expect(result.graph?.nodes[0]).toMatchObject({
      x: 0,
      y: 0,
      params: {},
      continueOnFail: false,
      disabled: false,
    });
  });
});
