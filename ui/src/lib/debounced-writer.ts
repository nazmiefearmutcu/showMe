/**
 * Debounced writer for small per-scope settings (sort, hidden columns).
 *
 * A change is held in memory and written after `delayMs` of quiet, so a burst of
 * toggles costs one storage write. The pending value is readable with `peek` so a
 * re-render or a list switch inside the debounce window still sees the newest
 * choice instead of the stale stored one. `flush` writes everything now (used on
 * unmount and on page hide); `cancel` drops a scope's pending write (used by reset,
 * which writes its own value).
 */

export const SETTINGS_SAVE_MS = 250;

export interface DebouncedWriter<T> {
  /** Schedules a write of `value` for `scope`. A newer value for the same scope replaces it. */
  queue(scope: string, value: T): void;
  /** True when `scope` has a write waiting to be flushed. */
  has(scope: string): boolean;
  /** The pending value for `scope`, or undefined when nothing is pending. */
  peek(scope: string): T | undefined;
  /** Writes every pending value now and clears the timer. */
  flush(): void;
  /** Drops the pending write for one scope (or all scopes when omitted). */
  cancel(scope?: string): void;
}

export function createDebouncedWriter<T>(
  write: (scope: string, value: T) => void,
  delayMs = SETTINGS_SAVE_MS,
): DebouncedWriter<T> {
  const pending = new Map<string, T>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clear = () => {
    if (timer != null) clearTimeout(timer);
    timer = null;
  };

  const flush = () => {
    clear();
    if (pending.size === 0) return;
    const entries = [...pending.entries()];
    pending.clear();
    for (const [scope, value] of entries) write(scope, value);
  };

  return {
    queue(scope, value) {
      pending.set(scope, value);
      clear();
      timer = setTimeout(flush, delayMs);
    },
    has(scope) {
      return pending.has(scope);
    },
    peek(scope) {
      return pending.get(scope);
    },
    flush,
    cancel(scope) {
      if (scope === undefined) {
        clear();
        pending.clear();
        return;
      }
      pending.delete(scope);
      if (pending.size === 0) clear();
    },
  };
}
