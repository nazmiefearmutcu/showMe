/**
 * Registry of live panes that can be refetched on demand. Every `useFunction`
 * instance registers its `refetch` here. `refreshRegisteredPanes()` calls the
 * ones that are active (enabled, sidecar ready, pane and page visible) and
 * reports how many were refreshed and how many were skipped. Hidden panes are
 * skipped so a global refresh never wakes data nobody is looking at.
 */

export interface RefreshEntry {
  refetch: () => void;
  /** True when the owner is mounted, enabled and visible right now. */
  isActive: () => boolean;
}

export interface RefreshRegistryResult {
  refreshed: number;
  skipped: number;
}

const entries = new Set<RefreshEntry>();

/** Adds an entry and returns the function that removes it. */
export function registerRefreshEntry(entry: RefreshEntry): () => void {
  entries.add(entry);
  return () => {
    entries.delete(entry);
  };
}

/** Number of live entries currently registered (mounted, whether active or not). */
export function registeredRefreshCount(): number {
  return entries.size;
}

/** Refetches every active entry. A throwing refetch counts as skipped, never as refreshed. */
export function refreshRegisteredPanes(): RefreshRegistryResult {
  let refreshed = 0;
  let skipped = 0;
  for (const entry of [...entries]) {
    let active = false;
    try {
      active = entry.isActive();
    } catch {
      active = false;
    }
    if (!active) {
      skipped += 1;
      continue;
    }
    try {
      entry.refetch();
      refreshed += 1;
    } catch {
      skipped += 1;
    }
  }
  return { refreshed, skipped };
}

/*
 * Status probes: cheap health checks (the sidecar `/health` ping) that a global
 * refresh re-runs next to the live panes, so the status lamp is as fresh as the
 * data. They are registered by the app shell, which owns the health state.
 */
const statusProbes = new Set<() => void>();

/** Adds a status probe and returns the function that removes it. */
export function registerStatusProbe(probe: () => void): () => void {
  statusProbes.add(probe);
  return () => {
    statusProbes.delete(probe);
  };
}

/** Runs every status probe; a throwing probe is skipped. Returns how many ran. */
export function runStatusProbes(): number {
  let ran = 0;
  for (const probe of [...statusProbes]) {
    try {
      probe();
      ran += 1;
    } catch {
      // A broken probe must not stop the refresh of the panes.
    }
  }
  return ran;
}
