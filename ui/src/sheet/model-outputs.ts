/**
 * Headline outputs of the model panes (DCF, WACC ...), published for the SHEET formula
 * MODEL(code, name). A pane publishes only the finite numbers of a result it can stand behind;
 * a pane with no result, or a result that is not "ok", clears what it published before. A
 * formula that names an output nobody has published gets #N/A, never a stale or invented value.
 *
 * Module state on purpose: the registry is the single place both sides agree on. It is not
 * persisted, so a reopened workbook shows #N/A until the model pane has run again.
 */

export interface ModelOutput {
  readonly code: string;
  readonly name: string;
  readonly value: number;
  /** ISO time the publishing pane last computed the result, or null when the pane did not say. */
  readonly asOf: string | null;
}

type Listener = () => void;

const outputs = new Map<string, ModelOutput>();
const listeners = new Set<Listener>();

function keyOf(code: string, name: string): string {
  return `${code.trim().toUpperCase()}.${name.trim()}`;
}

function notify(): void {
  for (const fn of listeners) fn();
}

/**
 * Replaces the outputs of one model code. `values` null (or with no finite numbers) clears them.
 * Non-finite values are dropped, not stored as zero.
 */
export function publishModelOutputs(
  code: string,
  values: Readonly<Record<string, number | null | undefined>> | null,
  asOf: string | null,
): void {
  const prefix = `${code.trim().toUpperCase()}.`;
  let changed = false;
  for (const key of [...outputs.keys()]) {
    if (key.startsWith(prefix)) {
      outputs.delete(key);
      changed = true;
    }
  }
  if (values !== null) {
    for (const [name, value] of Object.entries(values)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      outputs.set(keyOf(code, name), {
        code: code.trim().toUpperCase(),
        name,
        value,
        asOf,
      });
      changed = true;
    }
  }
  if (changed) notify();
}

/** The published value, or undefined when no pane has published that output. */
export function getModelOutput(code: string, name: string): ModelOutput | undefined {
  return outputs.get(keyOf(code, name));
}

/** Every published output, sorted by code then name. */
export function listModelOutputs(): ModelOutput[] {
  return [...outputs.values()].sort((a, b) =>
    a.code === b.code ? a.name.localeCompare(b.name) : a.code.localeCompare(b.code),
  );
}

/** Calls `fn` after any publish. Returns the unsubscribe function. */
export function subscribeModelOutputs(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Test helper: forgets every output and listener. */
export function resetModelOutputsForTests(): void {
  outputs.clear();
  listeners.clear();
}
