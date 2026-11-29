import { DATE_FUNCTIONS } from "./date";
import { FINANCE_FUNCTIONS } from "./finance";
import { LOGIC_FUNCTIONS } from "./logic";
import { LOOKUP_FUNCTIONS } from "./lookup";
import { MATH_FUNCTIONS } from "./math";
import { STATS_FUNCTIONS } from "./stats";
import { TEXT_FUNCTIONS } from "./text";
import type { FunctionSpec } from "./args";

export type { Args, FunctionSpec } from "./args";

const REGISTRY: ReadonlyMap<string, FunctionSpec> = new Map(
  [
    ...MATH_FUNCTIONS,
    ...STATS_FUNCTIONS,
    ...LOGIC_FUNCTIONS,
    ...TEXT_FUNCTIONS,
    ...LOOKUP_FUNCTIONS,
    ...DATE_FUNCTIONS,
    ...FINANCE_FUNCTIONS,
  ].map((spec) => [spec.name, spec] as const),
);

/** Case-insensitive lookup of an Excel function. Returns undefined for unknown names (#NAME?). */
export function lookupFunction(name: string): FunctionSpec | undefined {
  return REGISTRY.get(name.toUpperCase());
}

/** Every supported function name, sorted. Used by the formula bar autocomplete. */
export function supportedFunctionNames(): string[] {
  return [...REGISTRY.keys()].sort();
}
