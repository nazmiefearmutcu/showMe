/**
 * Global refresh for the home grid. Requesting a refresh bumps a shared epoch
 * and broadcasts a window event; widgets that depend on it re-fetch when the
 * epoch changes. No timers here: the live policy keeps data current.
 */
import { useEffect, useState } from "react";

export const HOME_REFRESH_EVENT = "showme:home-refresh";

let epoch = 0;

export function currentHomeRefreshEpoch(): number {
  return epoch;
}

/** Bumps the shared epoch and notifies listeners. Safe outside a browser. */
export function requestHomeRefresh(): number {
  epoch += 1;
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(HOME_REFRESH_EVENT, { detail: { epoch } }));
    }
  } catch {
    // Event dispatch can fail in exotic embedding contexts; the epoch still advanced.
  }
  return epoch;
}

/** Returns the current refresh epoch and re-renders when it changes. */
export function useHomeRefreshEpoch(): number {
  const [value, setValue] = useState(currentHomeRefreshEpoch);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onRefresh = (): void => setValue(currentHomeRefreshEpoch());
    window.addEventListener(HOME_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(HOME_REFRESH_EVENT, onRefresh);
  }, []);
  return value;
}
