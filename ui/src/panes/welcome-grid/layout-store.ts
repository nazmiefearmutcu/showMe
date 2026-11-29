/**
 * Per-user home-grid layout persistence. The layout is a per-viewer
 * convenience (no server state), so it lives in localStorage. Every access is
 * wrapped: private windows, blocked storage or corrupt JSON fall back to the
 * default template without throwing.
 */
import { sanitizeLayout, type GridLayout } from "./layout-math";
import { GRID_TEMPLATES, layoutFromTemplate } from "./templates";
import { WIDGET_KIND_IDS } from "./widget-registry";

export const LAYOUT_STORAGE_PREFIX = "showme.home-grid.v1:";
export const DEFAULT_TEMPLATE_ID = "overview";

/** Storage key for a viewer scope (e.g. a user id, or "local" when signed out). */
export function layoutStorageKey(scope: string): string {
  const safe = scope.trim() || "local";
  return `${LAYOUT_STORAGE_PREFIX}${safe}`;
}

function defaultLayout(): GridLayout {
  const template =
    GRID_TEMPLATES.find((t) => t.id === DEFAULT_TEMPLATE_ID) ?? GRID_TEMPLATES[0];
  return layoutFromTemplate(template);
}

function readStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Loads the saved layout for `scope`, or the default template when absent or unusable. */
export function loadLayout(scope: string): GridLayout {
  const storage = readStorage();
  if (!storage) return defaultLayout();
  try {
    const raw = storage.getItem(layoutStorageKey(scope));
    if (!raw) return defaultLayout();
    const parsed: unknown = JSON.parse(raw);
    return sanitizeLayout(parsed, WIDGET_KIND_IDS) ?? defaultLayout();
  } catch {
    return defaultLayout();
  }
}

/** Saves a layout for `scope`. Returns false when storage is unavailable. */
export function saveLayout(scope: string, layout: GridLayout): boolean {
  const storage = readStorage();
  if (!storage) return false;
  try {
    storage.setItem(layoutStorageKey(scope), JSON.stringify(layout));
    return true;
  } catch {
    return false;
  }
}

/** Removes the saved layout so the next load returns the default template. */
export function resetLayout(scope: string): boolean {
  const storage = readStorage();
  if (!storage) return false;
  try {
    storage.removeItem(layoutStorageKey(scope));
    return true;
  } catch {
    return false;
  }
}
