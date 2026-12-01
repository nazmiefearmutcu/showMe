import { describe, expect, it } from "vitest";
import { buildNodeCatalog } from "./catalog";
import { isPortCompatible, topologicalOrder, validateGraph } from "./validate";
import type { NodeInstance, WorkflowGraph } from "./types";

const catalog = buildNodeCatalog([{ code: "ANR", name: "Analyst", category: "equity" }]);

function node(id: string, kind: string, extra: Partial<NodeInstance> = {}): NodeInstance {
  return {
    id,
    kind,
    x: 0,
    y: 0,
    params: {},
    continueOnFail: false,
    disabled: false,
    ...extra,
  };
}

function graph(nodes: NodeInstance[], edges: WorkflowGraph["edges"] = []): WorkflowGraph {
  return { schemaVersion: 1, id: "g", name: "g", description: "", nodes, edges };
}

describe("isPortCompatible", () => {
  it("treats any as a wildcard and otherwise requires equal types", () => {
    expect(isPortCompatible("any", "table")).toBe(true);
    expect(isPortCompatible("table", "any")).toBe(true);
    expect(isPortCompatible("table", "table")).toBe(true);
    expect(isPortCompatible("signal", "table")).toBe(false);
  });
});

describe("validateGraph", () => {
  it("accepts a connected chain and orders it upstream first", () => {
    const g = graph(
      [
        node("a", "fn:ANR"),
        node("b", "transform.filter", { params: { field: "x", op: "gt", value: 1 } }),
        node("c", "transform.map", { params: { field: "x" } }),
      ],
      [
        { id: "e1", from: "a", fromPort: "result", to: "b", toPort: "table" },
        { id: "e2", from: "b", fromPort: "table", to: "c", toPort: "table" },
      ],
    );
    const result = validateGraph(g, catalog);
    expect(result.ok).toBe(true);
    expect(result.order).toEqual(["a", "b", "c"]);
    expect(result.issues).toEqual([]);
  });

  it("reports an unknown node kind as an error", () => {
    const result = validateGraph(graph([node("x", "nope.kind")]), catalog);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe("unknown-kind");
  });

  it("reports a type mismatch between a signal output and a table input", () => {
    const g = graph(
      [
        node("a", "alert.notify"),
        node("b", "transform.filter", { params: { field: "x" } }),
      ],
      [{ id: "e1", from: "a", fromPort: "signal", to: "b", toPort: "table" }],
    );
    const result = validateGraph(g, catalog);
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.code)).toContain("type-mismatch");
  });

  it("reports a required input with no edge", () => {
    const result = validateGraph(
      graph([node("b", "transform.filter", { params: { field: "x" } })]),
      catalog,
    );
    expect(result.issues.map((i) => i.code)).toContain("missing-input");
    expect(result.issues[0]?.nodeId).toBe("b");
  });

  it("does not require inputs of a disabled node", () => {
    const result = validateGraph(
      graph([node("b", "transform.filter", { disabled: true })]),
      catalog,
    );
    expect(result.ok).toBe(true);
  });

  it("reports two edges into one input", () => {
    const g = graph(
      [
        node("a", "fn:ANR"),
        node("b", "fn:ANR"),
        node("c", "transform.map", { params: { field: "x" } }),
      ],
      [
        { id: "e1", from: "a", fromPort: "result", to: "c", toPort: "table" },
        { id: "e2", from: "b", fromPort: "result", to: "c", toPort: "table" },
      ],
    );
    expect(validateGraph(g, catalog).issues.map((i) => i.code)).toContain(
      "multiple-inputs",
    );
  });

  it("reports a cycle and omits the cyclic nodes from the order", () => {
    const g = graph(
      [
        node("a", "transform.map", { params: { field: "x" } }),
        node("b", "transform.map", { params: { field: "x" } }),
      ],
      [
        { id: "e1", from: "a", fromPort: "table", to: "b", toPort: "table" },
        { id: "e2", from: "b", fromPort: "table", to: "a", toPort: "table" },
      ],
    );
    const result = validateGraph(g, catalog);
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.code)).toContain("cycle");
    expect(result.order).toEqual([]);
    expect(result.cyclicNodeIds).toEqual(["a", "b"]);
  });

  it("reports edges that point at missing nodes or ports", () => {
    const g = graph(
      [node("a", "fn:ANR"), node("b", "transform.map", { params: { field: "x" } })],
      [
        { id: "e1", from: "a", fromPort: "result", to: "ghost", toPort: "table" },
        { id: "e2", from: "a", fromPort: "nope", to: "b", toPort: "table" },
      ],
    );
    const codes = validateGraph(g, catalog).issues.map((i) => i.code);
    expect(codes).toContain("missing-node");
    expect(codes).toContain("missing-port");
  });

  it("reports duplicate node ids", () => {
    const result = validateGraph(
      graph([node("a", "fn:ANR"), node("a", "fn:ANR")]),
      catalog,
    );
    expect(result.issues.map((i) => i.code)).toContain("duplicate-node-id");
  });
});

describe("topologicalOrder", () => {
  it("is deterministic and respects edges regardless of insertion order", () => {
    const g = graph(
      [
        node("c", "transform.map", { params: { field: "x" } }),
        node("a", "fn:ANR"),
        node("b", "transform.map", { params: { field: "x" } }),
      ],
      [
        { id: "e1", from: "a", fromPort: "result", to: "b", toPort: "table" },
        { id: "e2", from: "b", fromPort: "table", to: "c", toPort: "table" },
      ],
    );
    expect(topologicalOrder(g).order).toEqual(["a", "b", "c"]);
  });
});
