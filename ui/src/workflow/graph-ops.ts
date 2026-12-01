/**
 * Pure graph editing operations for the canvas: add, move, connect, delete,
 * copy and paste, duplicate, and undo/redo history. Every operation returns a
 * new graph and never mutates its input.
 */
import { defaultParams } from "./catalog";
import { reachableFrom, isPortCompatible } from "./validate";
import type {
  EdgeInstance,
  JsonValue,
  NodeCatalog,
  NodeInstance,
  WorkflowGraph,
} from "./types";

function cloneParams(params: Record<string, JsonValue>): Record<string, JsonValue> {
  return JSON.parse(JSON.stringify(params)) as Record<string, JsonValue>;
}

export interface PortRef {
  node: string;
  port: string;
}

export type ConnectCheck = { ok: true } | { ok: false; reason: string };

export function nextId(prefix: string, used: Iterable<string>): string {
  const taken = new Set(used);
  for (let n = 1; ; n += 1) {
    const id = `${prefix}${n}`;
    if (!taken.has(id)) return id;
  }
}

export function emptyGraph(id: string, name = "Untitled workflow"): WorkflowGraph {
  return { schemaVersion: 1, id, name, description: "", nodes: [], edges: [] };
}

export function addNode(
  graph: WorkflowGraph,
  catalog: NodeCatalog,
  kind: string,
  position: { x: number; y: number },
): { graph: WorkflowGraph; nodeId: string } {
  const def = catalog.get(kind);
  if (!def) throw new Error(`Unknown node type "${kind}"`);
  const nodeId = nextId(
    "n",
    graph.nodes.map((node) => node.id),
  );
  const node: NodeInstance = {
    id: nodeId,
    kind,
    x: position.x,
    y: position.y,
    params: defaultParams(def),
    continueOnFail: false,
    disabled: false,
  };
  return { graph: { ...graph, nodes: [...graph.nodes, node] }, nodeId };
}

export function moveNode(
  graph: WorkflowGraph,
  nodeId: string,
  x: number,
  y: number,
): WorkflowGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => (node.id === nodeId ? { ...node, x, y } : node)),
  };
}

export type NodePatch = Partial<
  Pick<NodeInstance, "params" | "continueOnFail" | "disabled" | "label">
>;

export function updateNode(
  graph: WorkflowGraph,
  nodeId: string,
  patch: NodePatch,
): WorkflowGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => (node.id === nodeId ? { ...node, ...patch } : node)),
  };
}

export function removeNodes(
  graph: WorkflowGraph,
  nodeIds: Iterable<string>,
): WorkflowGraph {
  const doomed = new Set(nodeIds);
  return {
    ...graph,
    nodes: graph.nodes.filter((node) => !doomed.has(node.id)),
    edges: graph.edges.filter((edge) => !doomed.has(edge.from) && !doomed.has(edge.to)),
  };
}

export function removeEdges(
  graph: WorkflowGraph,
  edgeIds: Iterable<string>,
): WorkflowGraph {
  const doomed = new Set(edgeIds);
  return { ...graph, edges: graph.edges.filter((edge) => !doomed.has(edge.id)) };
}

/** Whether an edge from an output port to an input port may be added now. */
export function canConnect(
  graph: WorkflowGraph,
  catalog: NodeCatalog,
  from: PortRef,
  to: PortRef,
): ConnectCheck {
  if (from.node === to.node)
    return { ok: false, reason: "A node cannot connect to itself." };
  const source = graph.nodes.find((node) => node.id === from.node);
  const target = graph.nodes.find((node) => node.id === to.node);
  if (!source || !target)
    return { ok: false, reason: "One of the nodes no longer exists." };
  const sourceDef = catalog.get(source.kind);
  const targetDef = catalog.get(target.kind);
  if (!sourceDef || !targetDef) return { ok: false, reason: "Unknown node type." };
  const out = sourceDef.outputs.find((port) => port.id === from.port);
  const inp = targetDef.inputs.find((port) => port.id === to.port);
  if (!out)
    return { ok: false, reason: `"${sourceDef.label}" has no output "${from.port}".` };
  if (!inp) return { ok: false, reason: `"${targetDef.label}" has no input "${to.port}".` };
  if (!isPortCompatible(out.type, inp.type)) {
    return {
      ok: false,
      reason: `${out.type} output cannot feed ${inp.type} input "${inp.label}".`,
    };
  }
  if (graph.edges.some((edge) => edge.to === to.node && edge.toPort === to.port)) {
    return {
      ok: false,
      reason: `"${inp.label}" is already connected. Delete the old edge first.`,
    };
  }
  if (reachableFrom(graph, to.node).has(from.node)) {
    return { ok: false, reason: "This edge would create a cycle." };
  }
  return { ok: true };
}

export function connect(
  graph: WorkflowGraph,
  catalog: NodeCatalog,
  from: PortRef,
  to: PortRef,
): { ok: true; graph: WorkflowGraph; edgeId: string } | { ok: false; reason: string } {
  const check = canConnect(graph, catalog, from, to);
  if (!check.ok) return check;
  const edgeId = nextId(
    "e",
    graph.edges.map((edge) => edge.id),
  );
  const edge: EdgeInstance = {
    id: edgeId,
    from: from.node,
    fromPort: from.port,
    to: to.node,
    toPort: to.port,
  };
  return { ok: true, graph: { ...graph, edges: [...graph.edges, edge] }, edgeId };
}

/** Clipboard payload: the selected nodes and the edges wholly inside the selection. */
export interface Clipboard {
  nodes: NodeInstance[];
  edges: EdgeInstance[];
}

export function copySubgraph(graph: WorkflowGraph, nodeIds: Iterable<string>): Clipboard {
  const selected = new Set(nodeIds);
  return {
    nodes: graph.nodes
      .filter((node) => selected.has(node.id))
      .map((node) => ({ ...node, params: cloneParams(node.params) })),
    edges: graph.edges
      .filter((edge) => selected.has(edge.from) && selected.has(edge.to))
      .map((edge) => ({ ...edge })),
  };
}

/** Paste a clipboard with fresh ids, offset from the originals. */
export function pasteSubgraph(
  graph: WorkflowGraph,
  clip: Clipboard,
  offset: { dx: number; dy: number } = { dx: 40, dy: 40 },
): { graph: WorkflowGraph; idMap: Record<string, string> } {
  const usedNodes = graph.nodes.map((node) => node.id);
  const usedEdges = graph.edges.map((edge) => edge.id);
  const idMap: Record<string, string> = {};
  const newNodes: NodeInstance[] = clip.nodes.map((node) => {
    const id = nextId("n", usedNodes);
    usedNodes.push(id);
    idMap[node.id] = id;
    return {
      ...node,
      id,
      x: node.x + offset.dx,
      y: node.y + offset.dy,
      params: cloneParams(node.params),
    };
  });
  const newEdges: EdgeInstance[] = [];
  for (const edge of clip.edges) {
    const from = idMap[edge.from];
    const to = idMap[edge.to];
    if (from === undefined || to === undefined) continue;
    const id = nextId("e", [...usedEdges, ...newEdges.map((e) => e.id)]);
    newEdges.push({ id, from, fromPort: edge.fromPort, to, toPort: edge.toPort });
  }
  return {
    graph: {
      ...graph,
      nodes: [...graph.nodes, ...newNodes],
      edges: [...graph.edges, ...newEdges],
    },
    idMap,
  };
}

export function duplicateSubgraph(
  graph: WorkflowGraph,
  nodeIds: Iterable<string>,
): { graph: WorkflowGraph; idMap: Record<string, string> } {
  return pasteSubgraph(graph, copySubgraph(graph, nodeIds));
}

/** Undo/redo history. Only distinct graphs are recorded. */
export interface GraphHistory {
  past: WorkflowGraph[];
  present: WorkflowGraph;
  future: WorkflowGraph[];
  limit: number;
}

export function createHistory(present: WorkflowGraph, limit = 100): GraphHistory {
  return { past: [], present, future: [], limit };
}

export function commitHistory(history: GraphHistory, next: WorkflowGraph): GraphHistory {
  if (JSON.stringify(next) === JSON.stringify(history.present)) return history;
  return {
    ...history,
    past: [...history.past, history.present].slice(-history.limit),
    present: next,
    future: [],
  };
}

export function undoHistory(history: GraphHistory): GraphHistory {
  const previous = history.past[history.past.length - 1];
  if (previous === undefined) return history;
  return {
    ...history,
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
  };
}

export function redoHistory(history: GraphHistory): GraphHistory {
  const [next, ...rest] = history.future;
  if (next === undefined) return history;
  return {
    ...history,
    past: [...history.past, history.present].slice(-history.limit),
    present: next,
    future: rest,
  };
}
