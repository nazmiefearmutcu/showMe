/**
 * Persisted sort for the MOST table, written through the debounced writer.
 *
 * The value is stored under the same key and format as usePersistentOption
 * ("showme.most-sort", the raw option id), so an existing saved choice still
 * applies. The difference is the write: a sort change is held for a short quiet
 * period, a remount inside that window reads the newest pending choice, and the
 * pending write is flushed on unmount and when the page is hidden. Storage is a
 * convenience; a failed read or write falls back to the default sort.
 */
import { createDebouncedWriter } from "@/lib/debounced-writer";

export const MOST_SORT_KEY = "showme.most-sort";

function writeMostSort(value: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(MOST_SORT_KEY, value);
  } catch {
    /* Convenience only; the in-memory sort still applies. */
  }
}

/** Debounced writer for the MOST sort. One table means one scope (the storage key). */
export const mostSortWriter = createDebouncedWriter<string>((_scope, value) =>
  writeMostSort(value),
);

/** Reads the sort to start with: a pending choice first, then storage, then the fallback. */
export function readMostSort<T extends string>(options: readonly T[], fallback: T): T {
  if (mostSortWriter.has(MOST_SORT_KEY)) {
    const pending = mostSortWriter.peek(MOST_SORT_KEY);
    if (pending !== undefined && (options as readonly string[]).includes(pending)) {
      return pending as T;
    }
  }
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(MOST_SORT_KEY);
    if (raw == null) return fallback;
    return (options as readonly string[]).includes(raw) ? (raw as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Queues a sort write. A newer choice inside the quiet window replaces the pending one. */
export function queueMostSort(value: string): void {
  mostSortWriter.queue(MOST_SORT_KEY, value);
}

if (typeof window !== "undefined") {
  // Pending sort choices are written when the page is hidden or closed.
  window.addEventListener("pagehide", () => mostSortWriter.flush());
}
