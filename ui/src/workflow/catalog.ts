/**
 * Node catalog: built-in workflow nodes plus one node per showMe data function.
 *
 * Function nodes are generated from the function index at runtime, so every
 * registered function code becomes a node. The index carries no parameter
 * schema, so function nodes take free-form JSON params (freeParams = true).
 */
import type { JsonValue, NodeCatalog, NodeDef, PortSpec } from "./types";

export const FUNCTION_KIND_PREFIX = "fn:";

/** Subset of a function index entry that the catalog needs. */
export interface FunctionCatalogEntry {
  code: string;
  name: string;
  category: string;
  description?: string;
  usage?: { inputs?: string[] };
}

const ANY_IN: PortSpec = { id: "value", label: "value", type: "any", required: true };

export const COMPARE_OPS = ["gt", "gte", "lt", "lte", "eq", "ne"] as const;

export const BUILTIN_NODE_DEFS: readonly NodeDef[] = [
  {
    kind: "transform.filter",
    label: "Filter rows",
    group: "Transform",
    description:
      "Keep rows where a field passes a comparison. Rows with a missing field are dropped, never treated as zero.",
    inputs: [{ id: "table", label: "table", type: "table", required: true }],
    outputs: [{ id: "table", label: "table", type: "table", required: true }],
    params: [
      { key: "field", label: "Field", type: "field", required: true },
      {
        key: "op",
        label: "Operator",
        type: "select",
        options: [...COMPARE_OPS, "contains"],
        defaultValue: "gte",
      },
      { key: "value", label: "Value", type: "text", defaultValue: 0 },
    ],
    freeParams: false,
    moneyMoving: false,
  },
  {
    kind: "transform.map",
    label: "Map field",
    group: "Transform",
    description:
      "Project each row to one column, renamed. A missing field becomes null (a gap).",
    inputs: [{ id: "table", label: "table", type: "table", required: true }],
    outputs: [{ id: "table", label: "table", type: "table", required: true }],
    params: [
      { key: "field", label: "Field", type: "field", required: true },
      { key: "as", label: "Output name", type: "text" },
    ],
    freeParams: false,
    moneyMoving: false,
  },
  {
    kind: "transform.join",
    label: "Join tables",
    group: "Transform",
    description:
      "Join two tables on a key. Inner keeps matches only; left keeps every left row.",
    inputs: [
      { id: "left", label: "left", type: "table", required: true },
      { id: "right", label: "right", type: "table", required: true },
    ],
    outputs: [{ id: "table", label: "table", type: "table", required: true }],
    params: [
      { key: "leftKey", label: "Left key", type: "field", required: true },
      { key: "rightKey", label: "Right key", type: "field", required: true },
      {
        key: "joinType",
        label: "Join type",
        type: "select",
        options: ["inner", "left"],
        defaultValue: "inner",
      },
    ],
    freeParams: false,
    moneyMoving: false,
  },
  {
    kind: "transform.compute",
    label: "Compute column",
    group: "Transform",
    description:
      "Add a column computed from a field and a second field or constant. Any missing operand gives null.",
    inputs: [{ id: "table", label: "table", type: "table", required: true }],
    outputs: [{ id: "table", label: "table", type: "table", required: true }],
    params: [
      { key: "name", label: "New column", type: "text", required: true },
      { key: "leftField", label: "Left field", type: "field", required: true },
      {
        key: "op",
        label: "Operation",
        type: "select",
        options: ["add", "sub", "mul", "div"],
        defaultValue: "mul",
      },
      { key: "rightField", label: "Right field", type: "field" },
      { key: "rightValue", label: "Right constant", type: "number" },
    ],
    freeParams: false,
    moneyMoving: false,
  },
  {
    kind: "logic.condition",
    label: "Condition",
    group: "Logic",
    description:
      "Route the value to the true or false port. A missing value takes neither port (a gap), so downstream nodes are skipped.",
    inputs: [ANY_IN],
    outputs: [
      { id: "true", label: "true", type: "any", required: false },
      { id: "false", label: "false", type: "any", required: false },
    ],
    params: [
      { key: "field", label: "Field (optional)", type: "field" },
      {
        key: "op",
        label: "Operator",
        type: "select",
        options: [...COMPARE_OPS],
        defaultValue: "gt",
      },
      { key: "threshold", label: "Threshold", type: "text", defaultValue: 0 },
    ],
    freeParams: false,
    moneyMoving: false,
  },
  {
    kind: "alert.notify",
    label: "Alert",
    group: "Alerts",
    description:
      "Fire a notification when the rule matches. The message can include {value}. The output signal carries fired true or false.",
    inputs: [ANY_IN],
    outputs: [{ id: "signal", label: "signal", type: "signal", required: true }],
    params: [
      {
        key: "message",
        label: "Message",
        type: "text",
        required: true,
        defaultValue: "Alert: {value}",
      },
      { key: "field", label: "Field (optional)", type: "field" },
      {
        key: "op",
        label: "Rule",
        type: "select",
        options: ["truthy", ...COMPARE_OPS],
        defaultValue: "truthy",
      },
      { key: "threshold", label: "Threshold", type: "text", defaultValue: 0 },
    ],
    freeParams: false,
    moneyMoving: false,
  },
  {
    kind: "trade.order",
    label: "Order",
    group: "Trading",
    description:
      "Place an order. PAPER by default: the order is simulated and nothing is sent. A LIVE run needs the typed LIVE confirmation.",
    inputs: [{ id: "trigger", label: "trigger", type: "any", required: true }],
    outputs: [{ id: "order", label: "order", type: "record", required: true }],
    params: [
      { key: "symbol", label: "Symbol", type: "text", required: true },
      {
        key: "side",
        label: "Side",
        type: "select",
        options: ["buy", "sell"],
        defaultValue: "buy",
      },
      {
        key: "quantity",
        label: "Quantity",
        type: "number",
        required: true,
        defaultValue: 1,
      },
      {
        key: "orderType",
        label: "Type",
        type: "select",
        options: ["market", "limit"],
        defaultValue: "market",
      },
      { key: "limitPrice", label: "Limit price", type: "number" },
    ],
    freeParams: false,
    moneyMoving: true,
  },
];

function sanitizeCode(code: string): string {
  return code.trim().toUpperCase();
}

/** Build the catalog: built-ins first, then one "fn:CODE" node per function (deduplicated by code). */
export function buildNodeCatalog(
  functions: readonly FunctionCatalogEntry[] = [],
): NodeCatalog {
  const catalog = new Map<string, NodeDef>();
  for (const def of BUILTIN_NODE_DEFS) catalog.set(def.kind, def);
  for (const entry of functions) {
    const code = sanitizeCode(entry.code);
    if (!code) continue;
    const kind = `${FUNCTION_KIND_PREFIX}${code}`;
    if (catalog.has(kind)) continue;
    const hints = (entry.usage?.inputs ?? []).filter(
      (s) => typeof s === "string" && s.trim() !== "",
    );
    catalog.set(kind, {
      kind,
      label: entry.name?.trim() || code,
      group: entry.category?.trim() || "function",
      description:
        entry.description?.trim() ||
        `Runs showMe function ${code}. Params are passed to the function as JSON.${hints.length ? ` Inputs: ${hints.join(", ")}.` : ""}`,
      inputs: [],
      outputs: [{ id: "result", label: "result", type: "any", required: true }],
      params: [],
      freeParams: true,
      moneyMoving: false,
      functionCode: code,
    });
  }
  return catalog;
}

/** Default params for a freshly added node: every param spec that declares a defaultValue. */
export function defaultParams(def: NodeDef): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {};
  for (const spec of def.params) {
    if (spec.defaultValue !== undefined) result[spec.key] = spec.defaultValue;
  }
  return result;
}
