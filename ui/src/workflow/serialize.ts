/**
 * Graph JSON export and tolerant import.
 *
 * Import never fails because of a node type it does not know. Unknown node
 * types are dropped and counted by kind, along with any edge that touched
 * them. Imported graphs carry no run mode, so every run starts in PAPER.
 */
import { WORKFLOW_SCHEMA_VERSION, isRecord } from "./types";
import type {
  EdgeInstance,
  JsonValue,
  NodeCatalog,
  NodeInstance,
  WorkflowGraph,
} from "./types";
import { isPortCompatible } from "./validate";

export const WORKFLOW_FORMAT = "showme.workflow";

export function exportWorkflow(graph: WorkflowGraph): string {
  return JSON.stringify(
    {
      format: WORKFLOW_FORMAT,
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: graph.id,
      name: graph.name,
      description: graph.description,
      nodes: graph.nodes,
      edges: graph.edges,
    },
    null,
    2,
  );
}

export interface ImportResult {
  graph: WorkflowGraph | null;
  error: string | null;
  /** Count of dropped nodes by their unknown kind (or "(invalid)" for malformed entries). */
  skippedNodes: Record<string, number>;
  skippedEdgeCount: number;
  warnings: string[];
  /** Always "paper": imported workflows never start LIVE. */
  startMode: "paper";
}

function emptyImport(error: string): ImportResult {
  return {
    graph: null,
    error,
    skippedNodes: {},
    skippedEdgeCount: 0,
    warnings: [],
    startMode: "paper",
  };
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function readParams(value: unknown): Record<string, JsonValue> {
  if (!isRecord(value)) return {};
  return value as Record<string, JsonValue>;
}

export function importWorkflow(text: string, catalog: NodeCatalog): ImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyImport("The file is not valid JSON.");
  }
  if (!isRecord(parsed)) return emptyImport("The file does not contain a workflow object.");
  if (!Array.isArray(parsed.nodes)) return emptyImport('The workflow has no "nodes" list.');

  const warnings: string[] = [];
  const skippedNodes: Record<string, number> = {};
  const schemaVersion =
    typeof parsed.schemaVersion === "number"
      ? parsed.schemaVersion
      : WORKFLOW_SCHEMA_VERSION;
  if (schemaVersion > WORKFLOW_SCHEMA_VERSION) {
    warnings.push(
      `Saved with a newer schema (${schemaVersion}); unknown fields were ignored.`,
    );
  }

  const nodes: NodeInstance[] = [];
  const keptIds = new Set<string>();
  for (const raw of parsed.nodes) {
    if (
      !isRecord(raw) ||
      typeof raw.id !== "string" ||
      raw.id === "" ||
      typeof raw.kind !== "string"
    ) {
      bump(skippedNodes, "(invalid)");
      continue;
    }
    if (!catalog.has(raw.kind)) {
      bump(skippedNodes, raw.kind);
      continue;
    }
    if (keptIds.has(raw.id)) {
      warnings.push(`Duplicate node id "${raw.id}" was ignored.`);
      continue;
    }
    keptIds.add(raw.id);
    nodes.push({
      id: raw.id,
      kind: raw.kind,
      x: typeof raw.x === "number" && Number.isFinite(raw.x) ? raw.x : 0,
      y: typeof raw.y === "number" && Number.isFinite(raw.y) ? raw.y : 0,
      params: readParams(raw.params),
      continueOnFail: raw.continueOnFail === true,
      disabled: raw.disabled === true,
      ...(typeof raw.label === "string" && raw.label !== "" ? { label: raw.label } : {}),
    });
  }

  const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
  const edges: EdgeInstance[] = [];
  const keptEdgeIds = new Set<string>();
  const inputsTaken = new Set<string>();
  let skippedEdgeCount = 0;
  const kindById = new Map(nodes.map((node) => [node.id, node.kind] as const));
  for (const raw of rawEdges) {
    if (
      !isRecord(raw) ||
      typeof raw.from !== "string" ||
      typeof raw.to !== "string" ||
      typeof raw.fromPort !== "string" ||
      typeof raw.toPort !== "string"
    ) {
      skippedEdgeCount += 1;
      continue;
    }
    const fromKind = kindById.get(raw.from);
    const toKind = kindById.get(raw.to);
    const fromDef = fromKind ? catalog.get(fromKind) : undefined;
    const toDef = toKind ? catalog.get(toKind) : undefined;
    const out = fromDef?.outputs.find((port) => port.id === raw.fromPort);
    const inp = toDef?.inputs.find((port) => port.id === raw.toPort);
    const key = `${raw.to}\u0000${raw.toPort}`;
    if (
      raw.from === raw.to ||
      !out ||
      !inp ||
      !isPortCompatible(out.type, inp.type) ||
      inputsTaken.has(key)
    ) {
      skippedEdgeCount += 1;
      continue;
    }
    let edgeId =
      typeof raw.id === "string" && raw.id !== "" ? raw.id : `e${edges.length + 1}`;
    while (keptEdgeIds.has(edgeId)) edgeId = `${edgeId}_`;
    keptEdgeIds.add(edgeId);
    inputsTaken.add(key);
    edges.push({
      id: edgeId,
      from: raw.from,
      fromPort: raw.fromPort,
      to: raw.to,
      toPort: raw.toPort,
    });
  }

  const skippedTotal = Object.values(skippedNodes).reduce((sum, count) => sum + count, 0);
  if (skippedTotal > 0) {
    warnings.push(
      `${skippedTotal} node${skippedTotal === 1 ? "" : "s"} of unknown type were skipped.`,
    );
  }
  if (skippedEdgeCount > 0) {
    warnings.push(
      `${skippedEdgeCount} edge${skippedEdgeCount === 1 ? "" : "s"} did not match the node set and were skipped.`,
    );
  }

  const graph: WorkflowGraph = {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id: typeof parsed.id === "string" && parsed.id !== "" ? parsed.id : "imported",
    name:
      typeof parsed.name === "string" && parsed.name.trim() !== ""
        ? parsed.name.trim()
        : "Imported workflow",
    description: typeof parsed.description === "string" ? parsed.description : "",
    nodes,
    edges,
  };
  return {
    graph,
    error: null,
    skippedNodes,
    skippedEdgeCount,
    warnings,
    startMode: "paper",
  };
}
