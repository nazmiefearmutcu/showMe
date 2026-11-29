/**
 * Statusbar display preferences.
 *
 * The exchange-city clocks (NY / LON / TOK) are an optional Statusbar segment.
 * The choice is a per-viewer convenience stored in localStorage: it defaults
 * to on, and a blocked store falls back to on without failing the bar.
 * Changes are announced with a window event, so a toggle in preferences
 * reaches a mounted Statusbar at once.
 */
import { useSyncExternalStore } from "react";

export const WORLD_CLOCKS_STORAGE_KEY = "showme.statusbar.worldClocks";
export const STATUSBAR_PREFS_EVENT = "showme:statusbar-prefs";

/** Whether the NY / LON / TOK clocks show in the Statusbar. Defaults to true. */
export function readShowWorldClocks(): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    return localStorage.getItem(WORLD_CLOCKS_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function writeShowWorldClocks(show: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(WORLD_CLOCKS_STORAGE_KEY, show ? "on" : "off");
    }
  } catch {
    /* Storage is a convenience; the in-memory value still applies for this session. */
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(STATUSBAR_PREFS_EVENT));
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (e: StorageEvent) => {
    if (e.key === WORLD_CLOCKS_STORAGE_KEY) onChange();
  };
  window.addEventListener(STATUSBAR_PREFS_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(STATUSBAR_PREFS_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** Live value of the world-clocks setting. Re-renders on change from this window or another. */
export function useShowWorldClocks(): boolean {
  return useSyncExternalStore(subscribe, readShowWorldClocks, () => true);
}
