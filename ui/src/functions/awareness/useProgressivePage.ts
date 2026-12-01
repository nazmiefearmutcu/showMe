/**
 * Progressive incremental loading for the feed panes (NI, TOP).
 *
 * `useFunction` clears its data whenever the request key changes, and "load more" changes the
 * row limit, which is part of that key. Without this hook the whole list would unmount into a
 * skeleton and lose the reader's scroll position. Here the rows already on screen are kept while
 * the larger page loads, reported as a refresh, and the footer says more is loading.
 *
 * Rows are only kept for the same query (`resetKey`). A different topic, window or filter starts
 * from the skeleton, because the old rows answer a different question. A failed request passes
 * its error through unchanged; nothing is invented to fill the gap.
 */
import { useEffect, useRef } from "react";
import type { FunctionCallResult } from "@/lib/functions";
import type { PaneStateKind } from "@/design-system/PaneState";

export interface ProgressivePageInput<T> {
  state: PaneStateKind;
  data: FunctionCallResult<T> | undefined;
  error: unknown;
  /** Identity of the query (topic, window, filters, search). */
  resetKey: string;
  /** Row limit the current request asked for. */
  limit: number;
}

export interface ProgressivePage<T> {
  state: PaneStateKind;
  data: FunctionCallResult<T> | undefined;
  error: unknown;
  /** True while a larger page than the one on screen is being fetched. */
  loadingMore: boolean;
}

interface Kept<T> {
  resetKey: string;
  limit: number;
  data: FunctionCallResult<T>;
}

export function useProgressivePage<T>(input: ProgressivePageInput<T>): ProgressivePage<T> {
  const { state, data, error, resetKey, limit } = input;
  // The last successfully loaded page. Written after commit, so during a render that starts a
  // load it still holds the rows the reader is looking at.
  const kept = useRef<Kept<T> | null>(null);
  // The limit of the request in flight. Read by the effect below without making the effect
  // depend on it: a limit change alone must not re-label the rows still on screen.
  const latestLimit = useRef(limit);
  useEffect(() => {
    latestLimit.current = limit;
  });

  useEffect(() => {
    if ((state === "ok" || state === "refreshing") && data && data.data) {
      kept.current = { resetKey, limit: latestLimit.current, data };
    }
  }, [state, data, resetKey]);

  const previous = kept.current;
  const sameQuery = previous !== null && previous.resetKey === resetKey;
  const pending = state === "loading" || state === "idle";
  // useFunction flips to "loading" in an effect, so the render that first sees a larger limit
  // still carries the old "ok" data. That render is also a load in progress: the footer must
  // not claim the window is complete for one frame.
  const limitAhead = previous !== null && sameQuery && limit > previous.limit;
  const staleOnScreen = state === "ok" && limitAhead && data === previous?.data;
  if (previous !== null && sameQuery && (pending || staleOnScreen)) {
    return {
      state: "refreshing",
      data: previous.data,
      error: undefined,
      loadingMore: limitAhead,
    };
  }
  return { state, data, error, loadingMore: false };
}
