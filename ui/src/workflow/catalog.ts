/**
 * Node catalog: built-in workflow nodes plus one node per showMe data function.
 *
 * Function nodes are generated from the function index at runtime, so every
 * registered function code becomes a node. When the function has a loaded
 * manifest, its declared inputs become typed params (freeParams = false) and
 * its output contract types the result port. Functions without a manifest
 * keep the free-form JSON params fallback (freeParams = true) and an "any"
 * result port.
 */
import type { FunctionManifest, InputSpec } from "../manifest/types";
import type {
  JsonValue,
  NodeCatalog,
  NodeDef,
  ParamSpec,
  ParamType,
  PortSpec,
  PortType,
} from "./types";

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

/** Keep only values that can be stored as a JSON param default. */
function jsonDefault(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const items = value.filter(
      (v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
    );
    return items.length === value.length ? (items as JsonValue[]) : undefined;
  }
  return undefined;
}

function finiteOrUndefined(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Map one manifest input to a workflow param. Controls the workflow editor
 * cannot draw natively (symbol pickers, date ranges, multi-select lists and
 * the like) become text params, so the value is still typed in by the user
 * and sent to the function as-is.
 */
export function paramSpecFromInput(
  input: InputSpec,
  defaults: Readonly<Record<string, unknown>> = {},
): ParamSpec {
  let type: ParamType = "text";
  let options: string[] | undefined;
  let optionValues: (string | number | boolean)[] | undefined;
  switch (input.control) {
    case "boolean":
      type = "boolean";
      break;
    case "number":
      type = "number";
      break;
    case "select": {
      const typed = (input.options ?? []).filter(
        (o): o is string | number | boolean =>
          typeof o === "string" || typeof o === "number" || typeof o === "boolean",
      );
      if (typed.length > 0) {
        type = "select";
        options = typed.map((o) => String(o));
        optionValues = typed;
      }
      break;
    }
    default:
      type = "text";
  }
  const spec: ParamSpec = {
    key: input.name,
    label: input.label || input.name,
    type,
    required: input.required,
  };
  if (options) spec.options = options;
  if (optionValues) spec.optionValues = optionValues;
  const fallback = jsonDefault(defaults[input.name]);
  if (fallback !== undefined) spec.defaultValue = fallback;
  if (input.description) spec.description = input.description;
  if (type === "number") {
    const min = finiteOrUndefined(input.min);
    const max = finiteOrUndefined(input.max);
    const step = finiteOrUndefined(input.step);
    if (min !== undefined) spec.min = min;
    if (max !== undefined) spec.max = max;
    if (step !== undefined) spec.step = step;
  }
  if (input.unit) spec.unit = input.unit;
  return spec;
}

/**
 * Port type of a function result. A manifest's output contract with rows
 * types the result as a table (any record carrying a rows array, which the
 * table executors accept); other structured payloads are records; a function
 * without a manifest stays "any".
 */
export function resultPortType(manifest: FunctionManifest | undefined): PortType {
  if (!manifest?.output_contract) return "any";
  return manifest.output_contract.rows ? "table" : "record";
}

/** Build the catalog: built-ins first, then one "fn:CODE" node per function (deduplicated by code). */
export function buildNodeCatalog(
  functions: readonly FunctionCatalogEntry[] = [],
  manifests: readonly FunctionManifest[] = [],
): NodeCatalog {
  const byCode = new Map<string, FunctionManifest>();
  for (const manifest of manifests) byCode.set(sanitizeCode(manifest.code), manifest);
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
    const manifest = byCode.get(code);
    const typed = manifest !== undefined && manifest.inputs.length > 0;
    catalog.set(kind, {
      kind,
      label: entry.name?.trim() || code,
      group: entry.category?.trim() || "function",
      description:
        entry.description?.trim() ||
        (typed
          ? `Runs showMe function ${code} with its declared inputs.`
          : `Runs showMe function ${code}. Params are passed to the function as JSON.${hints.length ? ` Inputs: ${hints.join(", ")}.` : ""}`),
      inputs: [],
      outputs: [
        {
          id: "result",
          label: "result",
          type: resultPortType(manifest),
          required: true,
        },
      ],
      params: typed ? manifest.inputs.map((input) => paramSpecFromInput(input, manifest.defaults)) : [],
      freeParams: !typed,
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
