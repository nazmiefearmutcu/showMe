/**
 * Per-viewer widget preferences (symbol lists, chosen series). Only
 * convenience state lives here: every localStorage access is wrapped so a
 * blocked or full store falls back to the defaults without throwing.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeSymbolList } from "./widget-math";

// Optional `max` lets a list be larger than the default MAX_SYMBOLS cap (the
// market breadth basket is a 50-name universe).

const PREFIX = "showme.home.widget.v1.";

export function widgetStorageKey(name: string): string {
  return `${PREFIX}${name}`;
}

export function readWidgetValue(name: string): unknown {
  try {
    const raw = window.localStorage.getItem(widgetStorageKey(name));
    if (raw == null) return undefined;
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Fired on `window` after any widget value is written, so every mounted reader
 * of the same key (for example the status clock tile and the status bar clock)
 * re-reads the shared choice without a reload.
 */
export const WIDGET_VALUE_EVENT = "showme:widget-value";

/**
 * Default for the shared "clock-zone" choice. The status bar clock and the
 * status clock tile both read it, so they must share one fallback or they show
 * different zones until the first click.
 */
export const CLOCK_ZONE_DEFAULT = "utc" as const;

export function writeWidgetValue(name: string, value: unknown): void {
  try {
    window.localStorage.setItem(widgetStorageKey(name), JSON.stringify(value));
  } catch {
    // Storage blocked or full: the in-memory value still drives the tile.
  }
  try {
    window.dispatchEvent(new CustomEvent(WIDGET_VALUE_EVENT, { detail: { name } }));
  } catch {
    // No DOM event target (non-browser runtime): nothing else to notify.
  }
}

/** Reads a symbol list, falling back to `fallback` when nothing valid is stored. */
export function readSymbolList(
  name: string,
  fallback: readonly string[],
  max?: number,
): string[] {
  const raw = readWidgetValue(name);
  return Array.isArray(raw) ? normalizeSymbolList(raw, max) : [...fallback];
}

/** Symbol list state persisted per viewer. Reset to `fallback` is `setList(fallback)`. */
export function useSymbolList(
  name: string,
  fallback: readonly string[],
  max?: number,
): [string[], (next: string[]) => void] {
  const [list, setList] = useState<string[]>(() => readSymbolList(name, fallback, max));
  const update = useCallback(
    (next: string[]) => {
      const clean = normalizeSymbolList(next, max);
      setList(clean);
      writeWidgetValue(name, clean);
    },
    [name, max],
  );
  return [list, update];
}

/** Persisted choice restricted to `allowed`; anything else falls back. */
export function readChoice<T extends string>(
  name: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const v = readWidgetValue(name);
  return typeof v === "string" && (allowed as readonly string[]).includes(v)
    ? (v as T)
    : fallback;
}

export function useChoice<T extends string>(
  name: string,
  allowed: readonly T[],
  fallback: T,
): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => readChoice(name, allowed, fallback));
  // Keep the latest options in a ref so the sync listener below stays stable.
  const optionsRef = useRef({ allowed, fallback });
  optionsRef.current = { allowed, fallback };

  useEffect(() => {
    const sync = (event: Event) => {
      const changed = (event as CustomEvent<{ name?: string }>).detail?.name;
      if (changed !== name) return;
      const { allowed: options, fallback: base } = optionsRef.current;
      setValue(readChoice(name, options, base));
    };
    window.addEventListener(WIDGET_VALUE_EVENT, sync);
    return () => window.removeEventListener(WIDGET_VALUE_EVENT, sync);
  }, [name]);

  const update = useCallback(
    (next: T) => {
      setValue(next);
      writeWidgetValue(name, next);
    },
    [name],
  );
  return [value, update];
}
