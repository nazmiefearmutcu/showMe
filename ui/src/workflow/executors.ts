/**
 * Built-in node executors. Each executor receives resolved inputs and returns
 * either outputs or a skip reason. Executors never invent values: a missing
 * field, a missing operand or a missing price is null (a gap), and the result
 * of a gap is a skip or a null, never a zero.
 */
import type { JsonValue, NodeDef, NodeInstance, WorkflowGraph } from "./types";
import { isRecord } from "./types";

export type RunMode = "paper" | "live";

export interface OrderRequest {
  nodeId: string;
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  orderType: "market" | "limit";
  /** null for market orders. A paper run has no quote, so no simulated price either. */
  limitPrice: number | null;
}

export interface OrderRecord extends OrderRequest {
  mode: RunMode;
  status: "simulated" | "submitted" | "rejected";
  at: string;
  detail: string | null;
}

export interface OrderReceipt {
  status: "submitted" | "rejected";
  detail?: string;
}

export interface NotificationRecord {
  at: string;
  nodeId: string;
  message: string;
}

export type ExecOutcome = { outputs: Record<string, unknown> } | { skip: string };

export interface ExecContext {
  mode: RunMode;
  nodeId: string;
  now: () => string;
  runFunction:
    ((code: string, params: Record<string, JsonValue>) => Promise<unknown>) | null;
  placeOrder: ((order: OrderRequest) => Promise<OrderReceipt>) | null;
  notify: ((note: NotificationRecord) => void) | null;
  orders: OrderRecord[];
  notifications: NotificationRecord[];
}

export type Executor = (
  def: NodeDef,
  node: NodeInstance,
  inputs: Record<string, unknown>,
  ctx: ExecContext,
) => Promise<ExecOutcome>;

type Params = Record<string, JsonValue>;

export function str(params: Params, key: string): string {
  const value = params[key];
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  throw new Error(`parameter "${key}" is required`);
}

export function optStr(params: Params, key: string, fallback = ""): string {
  const value = params[key];
  return typeof value === "string" ? value.trim() : fallback;
}

export function num(params: Params, key: string): number {
  const value = toNumber(params[key]);
  if (value === null) throw new Error(`parameter "${key}" must be a number`);
  return value;
}

/** Finite number from a number or numeric string; anything else is null (a gap). */
export function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Compare a cell with a target. Returns null when the cell is missing (a gap)
 * or the comparison is not defined for the values (a numeric op on text).
 */
export function compareValues(cell: unknown, op: string, target: unknown): boolean | null {
  if (cell === null || cell === undefined) return null;
  if (op === "contains") {
    if (target === null || target === undefined) return null;
    return String(cell).toLowerCase().includes(String(target).toLowerCase());
  }
  if (op === "eq") return String(cell) === String(target);
  if (op === "ne") return String(cell) !== String(target);
  const a = toNumber(cell);
  const b = toNumber(target);
  if (a === null || b === null) return null;
  switch (op) {
    case "gt":
      return a > b;
    case "gte":
      return a >= b;
    case "lt":
      return a < b;
    case "lte":
      return a <= b;
    default:
      throw new Error(`unknown operator "${op}"`);
  }
}

/** Read a field from a row, or from a function envelope's data object. Missing means undefined. */
export function readField(value: unknown, field: string): unknown {
  if (!isRecord(value)) return undefined;
  if (field in value) return value[field];
  if (isRecord(value.data) && field in value.data) return value.data[field];
  return undefined;
}

/** Accept a list of rows, or a function envelope whose data (or rows/items) is a list. */
export function asTable(value: unknown, label: string): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (isRecord(value)) {
    for (const key of ["data", "rows", "items"]) {
      const inner = value[key];
      if (Array.isArray(inner)) return inner.filter(isRecord);
    }
  }
  throw new Error(`${label} expects a table (a list of rows)`);
}

function filterExec(
  def: NodeDef,
  node: NodeInstance,
  inputs: Record<string, unknown>,
): Promise<ExecOutcome> {
  void def;
  const rows = asTable(inputs.table, "Filter");
  const field = str(node.params, "field");
  const op = optStr(node.params, "op", "gte");
  const target = node.params.value ?? null;
  const kept = rows.filter((row) => compareValues(row[field], op, target) === true);
  return Promise.resolve({ outputs: { table: kept } });
}

function mapExec(
  def: NodeDef,
  node: NodeInstance,
  inputs: Record<string, unknown>,
): Promise<ExecOutcome> {
  void def;
  const rows = asTable(inputs.table, "Map field");
  const field = str(node.params, "field");
  const as = optStr(node.params, "as", field) || field;
  const projected = rows.map((row) => ({ [as]: row[field] ?? null }));
  return Promise.resolve({ outputs: { table: projected } });
}

function joinExec(
  def: NodeDef,
  node: NodeInstance,
  inputs: Record<string, unknown>,
): Promise<ExecOutcome> {
  void def;
  const left = asTable(inputs.left, "Join (left)");
  const right = asTable(inputs.right, "Join (right)");
  const leftKey = str(node.params, "leftKey");
  const rightKey = str(node.params, "rightKey");
  const leftJoin = optStr(node.params, "joinType", "inner") === "left";
  const index = new Map<string, Record<string, unknown>[]>();
  for (const row of right) {
    const key = row[rightKey];
    if (key === null || key === undefined) continue;
    const bucket = index.get(String(key)) ?? [];
    bucket.push(row);
    index.set(String(key), bucket);
  }
  const out: Record<string, unknown>[] = [];
  for (const row of left) {
    const key = row[leftKey];
    const matches = key === null || key === undefined ? [] : (index.get(String(key)) ?? []);
    if (matches.length === 0) {
      if (leftJoin) out.push({ ...row });
      continue;
    }
    for (const match of matches) out.push({ ...match, ...row });
  }
  return Promise.resolve({ outputs: { table: out } });
}

const COMPUTE_OPS: Record<string, (a: number, b: number) => number | null> = {
  add: (a, b) => a + b,
  sub: (a, b) => a - b,
  mul: (a, b) => a * b,
  div: (a, b) => (b === 0 ? null : a / b),
};

function computeExec(
  def: NodeDef,
  node: NodeInstance,
  inputs: Record<string, unknown>,
): Promise<ExecOutcome> {
  void def;
  const rows = asTable(inputs.table, "Compute column");
  const name = str(node.params, "name");
  const leftField = str(node.params, "leftField");
  const op = optStr(node.params, "op", "mul");
  const fn = COMPUTE_OPS[op];
  if (!fn) throw new Error(`unknown operation "${op}"`);
  const rightField = optStr(node.params, "rightField");
  const constant = toNumber(node.params.rightValue);
  if (!rightField && constant === null)
    throw new Error('Compute column needs "rightField" or "rightValue"');
  const out = rows.map((row) => {
    const a = toNumber(row[leftField]);
    const b = rightField ? toNumber(row[rightField]) : constant;
    const value = a === null || b === null ? null : fn(a, b);
    return { ...row, [name]: value };
  });
  return Promise.resolve({ outputs: { table: out } });
}

function conditionExec(
  def: NodeDef,
  node: NodeInstance,
  inputs: Record<string, unknown>,
): Promise<ExecOutcome> {
  void def;
  const value = inputs.value;
  const field = optStr(node.params, "field");
  const cell = field ? readField(value, field) : value;
  const op = optStr(node.params, "op", "gt");
  const verdict = compareValues(cell, op, node.params.threshold ?? null);
  if (verdict === null) {
    return Promise.resolve({
      skip: "condition value is missing (a gap), so no branch was taken",
    });
  }
  return Promise.resolve({ outputs: verdict ? { true: value } : { false: value } });
}

function fillMessage(template: string, value: unknown): string {
  const shown =
    value === null || value === undefined
      ? "n/a"
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  return template.split("{value}").join(shown);
}

function alertExec(
  def: NodeDef,
  node: NodeInstance,
  inputs: Record<string, unknown>,
  ctx: ExecContext,
): Promise<ExecOutcome> {
  void def;
  const value = inputs.value;
  const field = optStr(node.params, "field");
  const cell = field ? readField(value, field) : value;
  const rule = optStr(node.params, "op", "truthy");
  let fired: boolean;
  if (cell === null || cell === undefined) {
    fired = false;
  } else if (rule === "truthy") {
    fired = Boolean(cell) && cell !== 0;
  } else {
    fired = compareValues(cell, rule, node.params.threshold ?? null) === true;
  }
  const message = fillMessage(optStr(node.params, "message", "Alert: {value}"), cell);
  if (fired) {
    const note: NotificationRecord = { at: ctx.now(), nodeId: node.id, message };
    ctx.notifications.push(note);
    ctx.notify?.(note);
  }
  return Promise.resolve({ outputs: { signal: { fired, message, value: cell ?? null } } });
}

async function orderExec(
  def: NodeDef,
  node: NodeInstance,
  inputs: Record<string, unknown>,
  ctx: ExecContext,
): Promise<ExecOutcome> {
  void def;
  const trigger = inputs.trigger;
  if (isRecord(trigger) && trigger.fired === false) {
    return { skip: "trigger did not fire" };
  }
  const symbol = str(node.params, "symbol").toUpperCase();
  const sideParam = optStr(node.params, "side", "buy");
  if (sideParam !== "buy" && sideParam !== "sell")
    throw new Error('parameter "side" must be buy or sell');
  const quantity = num(node.params, "quantity");
  if (!(quantity > 0)) throw new Error('parameter "quantity" must be greater than zero');
  const orderType =
    optStr(node.params, "orderType", "market") === "limit" ? "limit" : "market";
  const limitPrice = orderType === "limit" ? num(node.params, "limitPrice") : null;
  const request: OrderRequest = {
    nodeId: node.id,
    symbol,
    side: sideParam,
    quantity,
    orderType,
    limitPrice,
  };

  if (ctx.mode === "paper" || !ctx.placeOrder) {
    if (ctx.mode === "live") {
      throw new Error("live broker is not configured; the order was not sent");
    }
    const record: OrderRecord = {
      ...request,
      mode: "paper",
      status: "simulated",
      at: ctx.now(),
      detail: "paper: nothing was sent",
    };
    ctx.orders.push(record);
    return { outputs: { order: { ...record } } };
  }

  const receipt = await ctx.placeOrder(request);
  const record: OrderRecord = {
    ...request,
    mode: "live",
    status: receipt.status,
    at: ctx.now(),
    detail: receipt.detail ?? null,
  };
  ctx.orders.push(record);
  if (receipt.status === "rejected") {
    throw new Error(`order rejected${receipt.detail ? `: ${receipt.detail}` : ""}`);
  }
  return { outputs: { order: { ...record } } };
}

export const BUILTIN_EXECUTORS: Readonly<Record<string, Executor>> = {
  "transform.filter": filterExec,
  "transform.map": mapExec,
  "transform.join": joinExec,
  "transform.compute": computeExec,
  "logic.condition": conditionExec,
  "alert.notify": alertExec,
  "trade.order": orderExec,
};

/** Function nodes call the injected runner with the node's JSON params. */
export const runFunctionNode: Executor = async (def, node, _inputs, ctx) => {
  void _inputs;
  if (!ctx.runFunction) throw new Error("function runner is not configured");
  const code = def.functionCode ?? "";
  const params = def.freeParams ? node.params : typedFunctionParams(def, node.params);
  const payload = await ctx.runFunction(code, params);
  if (isRecord(payload) && typeof payload.error === "string" && payload.error !== "") {
    throw new Error(payload.error);
  }
  return { outputs: { result: payload ?? null } };
};

/**
 * Params for a manifest-backed function node. Unset inputs (null or empty text)
 * are left out so the function applies its own default. A required input with
 * no default fails the node before any request is sent; a required input that
 * the manifest defaults (template nodes carry no params) is left out and the
 * function's own default applies.
 */
export function typedFunctionParams(
  def: NodeDef,
  params: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  const missing: string[] = [];
  for (const spec of def.params) {
    const value = params[spec.key];
    const unset = value === undefined || value === null || value === "";
    if (unset) {
      if (spec.required && spec.defaultValue === undefined) missing.push(spec.label);
      continue;
    }
    out[spec.key] = value;
  }
  if (missing.length > 0) {
    throw new Error(`Missing required input: ${missing.join(", ")}`);
  }
  return out;
}

export function executorFor(def: NodeDef): Executor | undefined {
  if (def.functionCode) return runFunctionNode;
  return BUILTIN_EXECUTORS[def.kind];
}

/** Nodes that can send a real order in LIVE mode (enabled only). */
export function moneyNodeIds(
  graph: WorkflowGraph,
  defs: ReadonlyMap<string, NodeDef>,
): string[] {
  return graph.nodes
    .filter((node) => !node.disabled && defs.get(node.kind)?.moneyMoving === true)
    .map((node) => node.id);
}

/** Envelope statuses that mean the function did not produce data (not a gap). */
const FAILED_ENVELOPE_STATUSES: ReadonlySet<string> = new Set([
  "input_error",
  "provider_unavailable",
  "calc_error",
]);

/**
 * Unwrap a function response for a workflow node. A failed envelope (missing
 * key, provider down, bad input, calculation error) throws with its reason so
 * the node shows an error; it never turns into a null value marked ok.
 * An "empty" or "ok" envelope returns its data (null when there is none).
 */
export function payloadFromEnvelope(envelope: unknown): unknown {
  if (!isRecord(envelope)) return envelope ?? null;
  const status = typeof envelope.status === "string" ? envelope.status : "";
  if (FAILED_ENVELOPE_STATUSES.has(status)) {
    const reason =
      typeof envelope.reason === "string" && envelope.reason.trim() !== ""
        ? envelope.reason.trim()
        : status.split("_").join(" ");
    throw new Error(`${status}: ${reason}`);
  }
  return envelope.data ?? null;
}
