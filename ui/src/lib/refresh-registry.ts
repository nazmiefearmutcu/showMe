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
