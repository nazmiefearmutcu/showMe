/**
 * Per-viewer widget preferences (symbol lists, chosen series). Only
 * convenience state lives here: every localStorage access is wrapped so a
 * blocked or full store falls back to the defaults without throwing.
 */
import { useCallback, useState } from "react";
import { normalizeSymbolList } from "./widget-math";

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

export function writeWidgetValue(name: string, value: unknown): void {
  try {
    window.localStorage.setItem(widgetStorageKey(name), JSON.stringify(value));
  } catch {
    // Storage blocked or full: the in-memory value still drives the tile.
  }
}

/** Reads a symbol list, falling back to `fallback` when nothing valid is stored. */
export function readSymbolList(name: string, fallback: readonly string[]): string[] {
  const raw = readWidgetValue(name);
  return Array.isArray(raw) ? normalizeSymbolList(raw) : [...fallback];
}

/** Symbol list state persisted per viewer. Reset to `fallback` is `setList(fallback)`. */
export function useSymbolList(
  name: string,
  fallback: readonly string[],
): [string[], (next: string[]) => void] {
  const [list, setList] = useState<string[]>(() => readSymbolList(name, fallback));
  const update = useCallback(
    (next: string[]) => {
      const clean = normalizeSymbolList(next);
      setList(clean);
      writeWidgetValue(name, clean);
    },
    [name],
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
  const update = useCallback(
    (next: T) => {
      setValue(next);
      writeWidgetValue(name, next);
    },
    [name],
  );
  return [value, update];
}
