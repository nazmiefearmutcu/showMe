/**
 * Bounded undo / redo over immutable snapshots.
 *
 * Each committed edit pushes the previous present onto `past`. Edits that repeat
 * one key (typing in the same property) coalesce into one undo step, so an undo
 * after a sentence of typing restores the sentence start, not the last letter.
 */

export const HISTORY_LIMIT = 200;

export interface History<T> {
  past: T[];
  present: T;
  future: T[];
  lastKey: string | null;
  limit: number;
}

export function createHistory<T>(present: T, limit = HISTORY_LIMIT): History<T> {
  return { past: [], present, future: [], lastKey: null, limit };
}

/** Records a new present. Same reference is a no-op. A repeated `coalesceKey` replaces the present. */
export function commit<T>(
  h: History<T>,
  next: T,
  coalesceKey: string | null = null,
): History<T> {
  if (Object.is(next, h.present)) return h;
  if (coalesceKey !== null && coalesceKey === h.lastKey) {
    return { ...h, present: next, future: [] };
  }
  const past = [...h.past, h.present];
  const trimmed = past.length > h.limit ? past.slice(past.length - h.limit) : past;
  return { past: trimmed, present: next, future: [], lastKey: coalesceKey, limit: h.limit };
}

export function undo<T>(h: History<T>): History<T> {
  if (h.past.length === 0) return h;
  const previous = h.past[h.past.length - 1];
  return {
    past: h.past.slice(0, -1),
    present: previous,
    future: [h.present, ...h.future],
    lastKey: null,
    limit: h.limit,
  };
}

export function redo<T>(h: History<T>): History<T> {
  if (h.future.length === 0) return h;
  const [next, ...rest] = h.future;
  return {
    past: [...h.past, h.present],
    present: next,
    future: rest,
    lastKey: null,
    limit: h.limit,
  };
}

export const canUndo = <T>(h: History<T>): boolean => h.past.length > 0;
export const canRedo = <T>(h: History<T>): boolean => h.future.length > 0;

/** Replaces the whole history with a fresh present (new report, open report). */
export function reset<T>(present: T, limit = HISTORY_LIMIT): History<T> {
  return createHistory(present, limit);
}
