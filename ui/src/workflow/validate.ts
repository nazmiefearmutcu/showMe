/**
 * Graph validation and topological ordering.
 *
 * validateGraph reports every problem it can see at once (not just the first):
 * unknown node kinds, duplicate ids, edges to missing nodes or ports, port
 * type mismatches, an input fed twice, required inputs left unconnected, and
 * cycles. A graph with error-level issues is refused by the runner.
 */
import type {
  EdgeInstance,
  NodeCatalog,
  NodeDef,
  NodeInstance,
  PortType,
  WorkflowGraph,
} from "./types";

export type IssueCode =
  | "unknown-kind"
  | "duplicate-node-id"
  | "duplicate-edge-id"
  | "missing-node"
  | "missing-port"
  | "type-mismatch"
  | "missing-input"
  | "multiple-inputs"
  | "self-loop"
  | "cycle";

export interface GraphIssue {
  level: "error" | "warning";
  code: IssueCode;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface GraphValidation {
  ok: boolean;
  issues: GraphIssue[];
  /** Node ids in a valid execution order (nodes on a cycle are omitted). */
  order: string[];
  /** Node ids that sit on a cycle. */
  cyclicNodeIds: string[];
}

/** "any" connects to everything; otherwise the types must be identical. */
export function isPortCompatible(from: PortType, to: PortType): boolean {
  return from === "any" || to === "any" || from === to;
}

export function nodeById(graph: WorkflowGraph): Map<string, NodeInstance> {
  const map = new Map<string, NodeInstance>();
  for (const node of graph.nodes) if (!map.has(node.id)) map.set(node.id, node);
  return map;
}

/**
 * Kahn's algorithm. Among ready nodes the earliest one in graph.nodes order
 * runs first, so the order is deterministic for a given graph.
 */
export function topologicalOrder(graph: WorkflowGraph): {
  order: string[];
  cyclic: string[];
} {
  const ids = [...new Set(graph.nodes.map((n) => n.id))];
  const known = new Set(ids);
  const indegree = new Map<string, number>();
  const successors = new Map<string, string[]>();
  for (const id of ids) {
    indegree.set(id, 0);
    successors.set(id, []);
  }
  for (const edge of graph.edges) {
    if (!known.has(edge.from) || !known.has(edge.to)) continue;
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    successors.get(edge.from)?.push(edge.to);
  }
  const order: string[] = [];
  const done = new Set<string>();
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const id of ids) {
      if (done.has(id) || (indegree.get(id) ?? 0) > 0) continue;
      done.add(id);
      order.push(id);
      for (const next of successors.get(id) ?? []) {
        indegree.set(next, (indegree.get(next) ?? 0) - 1);
      }
      progressed = true;
      break;
    }
  }
  const cyclic = ids.filter((id) => !done.has(id));
  return { order, cyclic };
}

/** Ids reachable from `start` following edges forward (start excluded). */
export function reachableFrom(graph: WorkflowGraph, start: string): Set<string> {
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  const seen = new Set<string>();
  const stack = [...(adjacency.get(start) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(adjacency.get(id) ?? []));
  }
  return seen;
}

export function validateGraph(graph: WorkflowGraph, catalog: NodeCatalog): GraphValidation {
  const issues: GraphIssue[] = [];
  const seenNodeIds = new Set<string>();
  const nodes = new Map<string, NodeInstance>();
  const defs = new Map<string, NodeDef>();

  for (const node of graph.nodes) {
    if (seenNodeIds.has(node.id)) {
      issues.push({
        level: "error",
        code: "duplicate-node-id",
        message: `Node id "${node.id}" is used more than once`,
        nodeId: node.id,
      });
      continue;
    }
    seenNodeIds.add(node.id);
    nodes.set(node.id, node);
    const def = catalog.get(node.kind);
    if (!def) {
      issues.push({
        level: "error",
        code: "unknown-kind",
        message: `Unknown node type "${node.kind}"`,
        nodeId: node.id,
      });
      continue;
    }
    defs.set(node.id, def);
  }

  const seenEdgeIds = new Set<string>();
  const connectedInputs = new Set<string>();
  for (const edge of graph.edges) {
    if (seenEdgeIds.has(edge.id)) {
      issues.push({
        level: "error",
        code: "duplicate-edge-id",
        message: `Edge id "${edge.id}" is used more than once`,
        edgeId: edge.id,
      });
      continue;
    }
    seenEdgeIds.add(edge.id);
    if (!validateEdge(edge, nodes, defs, issues)) continue;
    if (edge.from === edge.to) continue;
    const inputKey = `${edge.to}\u0000${edge.toPort}`;
    if (connectedInputs.has(inputKey)) {
      issues.push({
        level: "error",
        code: "multiple-inputs",
        message: `Input "${edge.toPort}" of node "${edge.to}" has more than one incoming edge`,
        nodeId: edge.to,
        edgeId: edge.id,
      });
      continue;
    }
    connectedInputs.add(inputKey);
  }

  for (const node of graph.nodes) {
    const def = defs.get(node.id);
    if (!def || node.disabled) continue;
    for (const port of def.inputs) {
      if (!port.required) continue;
      if (!connectedInputs.has(`${node.id}\u0000${port.id}`)) {
        issues.push({
          level: "error",
          code: "missing-input",
          message: `Node "${node.id}" (${def.label}) needs an edge into "${port.label}"`,
          nodeId: node.id,
        });
      }
    }
  }

  const { order, cyclic } = topologicalOrder(graph);
  if (cyclic.length > 0) {
    issues.push({
      level: "error",
      code: "cycle",
      message: `Cycle through nodes: ${cyclic.join(", ")}`,
      nodeId: cyclic[0],
    });
  }

  return {
    ok: !issues.some((issue) => issue.level === "error"),
    issues,
    order,
    cyclicNodeIds: cyclic,
  };
}

/** Records issues for one edge. Returns true when the edge is structurally usable. */
function validateEdge(
  edge: EdgeInstance,
  nodes: Map<string, NodeInstance>,
  defs: Map<string, NodeDef>,
  issues: GraphIssue[],
): boolean {
  if (edge.from === edge.to) {
    issues.push({
      level: "error",
      code: "self-loop",
      message: `Node "${edge.from}" cannot connect to itself`,
      edgeId: edge.id,
      nodeId: edge.from,
    });
    return false;
  }
  const fromNode = nodes.get(edge.from);
  const toNode = nodes.get(edge.to);
  if (!fromNode || !toNode) {
    issues.push({
      level: "error",
      code: "missing-node",
      message: `Edge "${edge.id}" references a missing node`,
      edgeId: edge.id,
    });
    return false;
  }
  const fromDef = defs.get(edge.from);
  const toDef = defs.get(edge.to);
  if (!fromDef || !toDef) return false; // unknown kind already reported
  const out = fromDef.outputs.find((p) => p.id === edge.fromPort);
  const inp = toDef.inputs.find((p) => p.id === edge.toPort);
  if (!out || !inp) {
    issues.push({
      level: "error",
      code: "missing-port",
      message: `Edge "${edge.id}" uses a port that "${!out ? fromDef.label : toDef.label}" does not have`,
      edgeId: edge.id,
    });
    return false;
  }
  if (!isPortCompatible(out.type, inp.type)) {
    issues.push({
      level: "error",
      code: "type-mismatch",
      message: `Cannot connect ${out.type} output "${out.label}" to ${inp.type} input "${inp.label}"`,
      edgeId: edge.id,
    });
    return false;
  }
  return true;
}
