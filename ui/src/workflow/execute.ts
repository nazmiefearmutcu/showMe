/**
 * Workflow runner.
 *
 * Runs the graph in topological order, one node at a time, with per-node
 * states (idle / running / ok / error / skipped), an append-only run log, a
 * stop signal, continue-on-fail, and run-from-node (only the downstream
 * subgraph re-runs; upstream outputs come from cachedOutputs).
 *
 * PAPER is the default. Order nodes are simulated unless the run is LIVE;
 * a LIVE run that contains order nodes must carry the typed confirmation
 * "LIVE" for that run. The gate is checked before any node executes.
 */
import { executorFor, moneyNodeIds } from "./executors";
import type {
  ExecContext,
  ExecOutcome,
  NotificationRecord,
  OrderReceipt,
  OrderRecord,
  OrderRequest,
  RunMode,
} from "./executors";
import { reachableFrom, validateGraph } from "./validate";
import type { GraphIssue } from "./validate";
import type {
  EdgeInstance,
  JsonValue,
  NodeCatalog,
  NodeDef,
  NodeInstance,
  WorkflowGraph,
} from "./types";

export const LIVE_CONFIRMATION_TEXT = "LIVE";

export type NodeState = "idle" | "running" | "ok" | "error" | "skipped";
export type RunStatus = "ok" | "error" | "stopped" | "refused";

export interface NodeRunInfo {
  state: NodeState;
  reason: string | null;
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface RunLogEntry {
  at: string;
  level: "info" | "warn" | "error";
  nodeId: string | null;
  message: string;
}

export interface RunEvent {
  type: "node";
  nodeId: string;
  state: NodeState;
  reason: string | null;
}

export interface LiveGate {
  /** Enabled order nodes that could send a real order in LIVE mode. */
  moneyNodeIds: string[];
  /** True when a LIVE run needs the typed confirmation. */
  requiresConfirmation: boolean;
  banner: string;
}

export interface RunOptions {
  mode?: RunMode;
  /** Must equal LIVE_CONFIRMATION_TEXT for a LIVE run with order nodes. Per run, never stored. */
  liveConfirmation?: string;
  /** Re-run only this node and its downstream nodes. */
  fromNodeId?: string;
  /** Outputs from an earlier run, used for upstream nodes outside the run scope. */
  cachedOutputs?: Record<string, Record<string, unknown>>;
  /** Default for nodes without their own continueOnFail flag. */
  continueOnFail?: boolean;
  signal?: AbortSignal;
  runFunction?: (code: string, params: Record<string, JsonValue>) => Promise<unknown>;
  /** Required for LIVE orders. Absent in LIVE mode means the order node fails. */
  placeOrder?: (order: OrderRequest) => Promise<OrderReceipt>;
  notify?: (note: NotificationRecord) => void;
  onEvent?: (event: RunEvent) => void;
  now?: () => string;
}

export interface RunResult {
  status: RunStatus;
  mode: RunMode;
  refusedReason: string | null;
  issues: GraphIssue[];
  gate: LiveGate;
  nodes: Record<string, NodeRunInfo>;
  outputs: Record<string, Record<string, unknown>>;
  log: RunLogEntry[];
  notifications: NotificationRecord[];
  orders: OrderRecord[];
}

const ABORTED: unique symbol = Symbol("aborted");

export function liveGate(graph: WorkflowGraph, catalog: NodeCatalog): LiveGate {
  const ids = moneyNodeIds(graph, catalog);
  const requiresConfirmation = ids.length > 0;
  const banner = requiresConfirmation
    ? `PAPER is the default. A LIVE run would let ${ids.length} order node${ids.length === 1 ? "" : "s"} send real orders.`
    : "No enabled order nodes: nothing in this workflow can send a real order.";
  return { moneyNodeIds: ids, requiresConfirmation, banner };
}

/** Resolve after `work`, or as ABORTED as soon as the signal fires. */
function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | typeof ABORTED> {
  if (!signal) return work;
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function emptyInfo(): NodeRunInfo {
  return { state: "idle", reason: null, error: null, startedAt: null, endedAt: null };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runGraph(
  graph: WorkflowGraph,
  catalog: NodeCatalog,
  options: RunOptions = {},
): Promise<RunResult> {
  const mode: RunMode = options.mode === "live" ? "live" : "paper";
  const now = options.now ?? ((): string => new Date().toISOString());
  const gate = liveGate(graph, catalog);
  const validation = validateGraph(graph, catalog);
  const nodes: Record<string, NodeRunInfo> = {};
  for (const node of graph.nodes) nodes[node.id] = emptyInfo();

  const refused = (reason: string): RunResult => ({
    status: "refused",
    mode,
    refusedReason: reason,
    issues: validation.issues,
    gate,
    nodes,
    outputs: {},
    log: [],
    notifications: [],
    orders: [],
  });

  if (!validation.ok) {
    const problems = validation.issues.filter((issue) => issue.level === "error");
    const errors = problems.length;
    const details = problems
      .slice(0, 3)
      .map((issue) => issue.message)
      .join(" ");
    return refused(
      `The graph has ${errors} error${errors === 1 ? "" : "s"}; fix them before running.${details ? ` ${details}` : ""}`,
    );
  }
  if (
    mode === "live" &&
    gate.requiresConfirmation &&
    options.liveConfirmation !== LIVE_CONFIRMATION_TEXT
  ) {
    return refused(
      `A LIVE run needs the typed confirmation "${LIVE_CONFIRMATION_TEXT}". ${gate.banner}`,
    );
  }
  if (
    options.fromNodeId !== undefined &&
    !graph.nodes.some((node) => node.id === options.fromNodeId)
  ) {
    return refused(`Start node "${options.fromNodeId}" is not in the graph.`);
  }

  const nodeById = new Map<string, NodeInstance>();
  for (const node of graph.nodes) if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  const incoming = new Map<string, EdgeInstance[]>();
  for (const edge of graph.edges) {
    const list = incoming.get(edge.to) ?? [];
    list.push(edge);
    incoming.set(edge.to, list);
  }
  const scope = new Set<string>(
    options.fromNodeId !== undefined
      ? [options.fromNodeId, ...reachableFrom(graph, options.fromNodeId)]
      : validation.order,
  );

  const outputs: Record<string, Record<string, unknown>> = {};
  const log: RunLogEntry[] = [];
  const notifications: NotificationRecord[] = [];
  const orders: OrderRecord[] = [];

  const writeLog = (
    level: RunLogEntry["level"],
    nodeId: string | null,
    message: string,
  ): void => {
    log.push({ at: now(), level, nodeId, message });
  };
  const setState = (
    id: string,
    state: NodeState,
    reason: string | null = null,
    error: string | null = null,
  ): void => {
    const info = nodes[id] ?? emptyInfo();
    const at = now();
    nodes[id] = {
      ...info,
      state,
      reason,
      error,
      startedAt: state === "running" ? at : info.startedAt,
      endedAt:
        state === "ok" || state === "error" || state === "skipped" ? at : info.endedAt,
    };
    options.onEvent?.({ type: "node", nodeId: id, state, reason });
  };

  for (const id of validation.order) {
    if (scope.has(id)) continue;
    const cached = options.cachedOutputs?.[id];
    if (cached) {
      outputs[id] = cached;
      setState(id, "ok", "cached output from an earlier run");
    } else {
      setState(id, "idle", "not in the run scope");
    }
  }

  const ctx: Omit<ExecContext, "nodeId"> = {
    mode,
    now,
    runFunction: options.runFunction ?? null,
    placeOrder: options.placeOrder ?? null,
    notify: options.notify ?? null,
    orders,
    notifications,
  };

  let stopped = false;
  let anyError = false;
  let halted = false;

  const skipRest = (reason: string): void => {
    for (const id of validation.order) {
      if (scope.has(id) && nodes[id]?.state === "idle") setState(id, "skipped", reason);
    }
  };

  for (const id of validation.order) {
    if (!scope.has(id)) continue;
    if (options.signal?.aborted) {
      stopped = true;
      writeLog("warn", null, "Run stopped by user");
      skipRest("run stopped");
      break;
    }
    const node = nodeById.get(id);
    const def: NodeDef | undefined = node ? catalog.get(node.kind) : undefined;
    if (!node || !def) continue; // unreachable after validation
    if (node.disabled) {
      setState(id, "skipped", "disabled");
      writeLog("info", id, `${def.label}: disabled, skipped`);
      continue;
    }

    const inputs: Record<string, unknown> = {};
    let blocked: string | null = null;
    for (const port of def.inputs) {
      const edge = (incoming.get(id) ?? []).find(
        (candidate) => candidate.toPort === port.id,
      );
      if (!edge) {
        if (port.required) blocked = `missing input "${port.label}"`;
        continue;
      }
      const upstream = nodes[edge.from];
      if (!upstream || upstream.state === "error") {
        blocked = `upstream "${edge.from}" failed`;
        break;
      }
      if (upstream.state !== "ok") {
        blocked = `upstream "${edge.from}" did not run`;
        break;
      }
      const value = outputs[edge.from]?.[edge.fromPort];
      if (value === undefined) {
        if (port.required) {
          blocked = `no value on "${edge.fromPort}" from upstream "${edge.from}"`;
          break;
        }
        continue;
      }
      inputs[port.id] = value;
    }
    if (blocked !== null) {
      setState(id, "skipped", blocked);
      writeLog("info", id, `${def.label}: skipped (${blocked})`);
      continue;
    }

    const executor = executorFor(def);
    if (!executor) {
      setState(id, "error", "no executor", "no executor for this node type");
      anyError = true;
      writeLog("error", id, `${def.label}: no executor for "${def.kind}"`);
      if (!(node.continueOnFail || options.continueOnFail)) {
        halted = true;
        skipRest("run stopped after an error");
        break;
      }
      continue;
    }

    setState(id, "running");
    writeLog("info", id, `${def.label}: running`);
    const nodeCtx: ExecContext = { ...ctx, nodeId: id };
    try {
      const outcome: typeof ABORTED | ExecOutcome = await untilAborted(
        executor(def, node, inputs, nodeCtx),
        options.signal,
      );
      if (outcome === ABORTED) {
        stopped = true;
        setState(id, "skipped", "run stopped");
        writeLog("warn", id, `${def.label}: stopped while running`);
        skipRest("run stopped");
        break;
      }
      if ("skip" in outcome) {
        setState(id, "skipped", outcome.skip);
        writeLog("info", id, `${def.label}: skipped (${outcome.skip})`);
        continue;
      }
      outputs[id] = outcome.outputs;
      setState(id, "ok");
      writeLog("info", id, `${def.label}: ok`);
    } catch (error) {
      const message = describeError(error);
      anyError = true;
      setState(id, "error", null, message);
      writeLog("error", id, `${def.label}: ${message}`);
      if (!(node.continueOnFail || options.continueOnFail)) {
        halted = true;
        skipRest("run stopped after an error");
        break;
      }
    }
  }

  if (halted)
    writeLog("error", null, "Run halted after a node failed (continue-on-fail is off)");

  const status: RunStatus = stopped ? "stopped" : anyError || halted ? "error" : "ok";
  return {
    status,
    mode,
    refusedReason: null,
    issues: validation.issues,
    gate,
    nodes,
    outputs,
    log,
    notifications,
    orders,
  };
}

/** Plain-text run log, one line per entry, for the copy action. */
export function formatRunLog(log: readonly RunLogEntry[]): string {
  return log
    .map(
      (entry) =>
        `${entry.at} ${entry.level.toUpperCase().padEnd(5)} ${entry.nodeId ?? "-"} ${entry.message}`,
    )
    .join("\n");
}
