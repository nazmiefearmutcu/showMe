/**
 * Workflow graph model (Phase A, pure TypeScript — no React, no network).
 *
 * A workflow is a directed graph of nodes. Each node kind declares typed
 * input and output ports; an edge connects one output port to one input
 * port. Node kinds come from a catalog: built-in logic nodes plus one
 * function node per showMe data function (see catalog.ts).
 */

export const WORKFLOW_SCHEMA_VERSION = 1;

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Port value types. "any" connects to everything; other types must match. */
export type PortType =
  "any" | "number" | "string" | "boolean" | "record" | "table" | "signal";

export interface PortSpec {
  id: string;
  label: string;
  type: PortType;
  /** A required input with no incoming edge (or no value) skips the node. */
  required: boolean;
}

export type ParamType = "text" | "number" | "select" | "field" | "boolean";

export interface ParamSpec {
  key: string;
  label: string;
  type: ParamType;
  required?: boolean;
  options?: readonly string[];
  /** Typed value for each option (same order as options), when the manifest's options are numbers or booleans. */
  optionValues?: readonly JsonValue[];
  defaultValue?: JsonValue;
  /** Optional help text (function manifests carry one per input). */
  description?: string;
  /** Numeric bounds and step for number params (from the manifest). */
  min?: number;
  max?: number;
  step?: number;
  /** Unit shown after the label, e.g. "%". */
  unit?: string;
}

export interface NodeDef {
  /** Catalog key, e.g. "transform.filter" or "fn:BETA". */
  kind: string;
  label: string;
  /** Palette group, e.g. "Transform", "Logic", "Alerts", "Trading", or a function category. */
  group: string;
  description: string;
  inputs: readonly PortSpec[];
  outputs: readonly PortSpec[];
  params: readonly ParamSpec[];
  /**
   * True for function nodes without a manifest: params are free-form JSON.
   * Manifest-backed function nodes get typed params and set this to false.
   */
  freeParams: boolean;
  /** True when the node can send a real order. Drives the PAPER/LIVE gate. */
  moneyMoving: boolean;
  /** Set for function nodes: the showMe function code they execute. */
  functionCode?: string;
}

export interface NodeInstance {
  id: string;
  kind: string;
  x: number;
  y: number;
  params: Record<string, JsonValue>;
  /** Keep the run going when this node fails; downstream nodes of the failure are skipped. */
  continueOnFail: boolean;
  /** Disabled nodes are skipped on every run. */
  disabled: boolean;
  label?: string;
}

export interface EdgeInstance {
  id: string;
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
}

export interface WorkflowGraph {
  schemaVersion: number;
  id: string;
  name: string;
  description: string;
  nodes: NodeInstance[];
  edges: EdgeInstance[];
}

export type NodeCatalog = ReadonlyMap<string, NodeDef>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
