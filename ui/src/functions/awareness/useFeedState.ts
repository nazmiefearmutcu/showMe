/**
 * Shared state for the feed panes (NI, TOP): persisted sort and refresh interval, the row
 * limit for incremental loading, the held-symbols filter and the entity filter.
 *
 * `resetKey` is the pane's query identity (topic, window, filters). Changing it puts the
 * row limit back to its first step and clears the entity filter, because the entity may
 * not be in the new set.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { usePersistentOption } from "../function-control-state";
import {
  FEED_LIMIT_START,
  FEED_SORTS,
  REFRESH_OPTIONS,
  nextLimit,
  refreshMs,
  type FeedSort,
} from "./feed-model";
import { useHeldSymbols, type HeldSymbols } from "./useHeldSymbols";
import { useVisibilityTick } from "@/lib/useVisibilityTick";

export interface FeedState {
  sort: FeedSort;
  setSort: (value: FeedSort) => void;
  refresh: string;
  setRefresh: (value: string) => void;
  /** Auto-refresh period in ms, 0 when off. */
  refreshPeriodMs: number;
  limit: number;
  loadMore: () => void;
  held: HeldSymbols;
  heldOn: boolean;
  toggleHeld: () => void;
  entity: { key: string; name: string } | null;
  setEntity: (key: string, name: string) => void;
  clearEntity: () => void;
}

export function useFeedState(prefix: string, resetKey: string): FeedState {
  const [sort, setSort] = usePersistentOption<FeedSort>(
    `${prefix}.sort`,
    FEED_SORTS,
    "newest",
  );
  const [refresh, setRefresh] = usePersistentOption<string>(
    `${prefix}.refresh`,
    REFRESH_OPTIONS,
    "60",
  );
  const [limit, setLimit] = useState(FEED_LIMIT_START);
  const [heldOn, setHeldOn] = useState(false);
  const [entity, setEntityState] = useState<{ key: string; name: string } | null>(null);
  const held = useHeldSymbols();

  const lastKey = useRef(resetKey);
  useEffect(() => {
    if (lastKey.current === resetKey) return;
    lastKey.current = resetKey;
    setLimit(FEED_LIMIT_START);
    setEntityState(null);
  }, [resetKey]);

  const loadMore = useCallback(() => setLimit((l) => nextLimit(l)), []);
  const toggleHeld = useCallback(() => setHeldOn((v) => !v), []);
  const setEntity = useCallback((key: string, name: string) => {
    setEntityState((cur) => (cur && cur.key === key ? null : { key, name }));
  }, []);
  const clearEntity = useCallback(() => setEntityState(null), []);

  return {
    sort,
    setSort,
    refresh,
    setRefresh,
    refreshPeriodMs: refreshMs(refresh),
    limit,
    loadMore,
    held,
    heldOn,
    toggleHeld,
    entity,
    setEntity,
    clearEntity,
  };
}

/**
 * Re-fetch on the chosen interval while the pane is visible. The tick is a trigger only:
 * it never enters the request params. Off (0) keeps the timer stopped.
 */
export function useFeedRefresh(refetch: () => void, periodMs: number): void {
  const tick = useVisibilityTick(periodMs);
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  });
  useEffect(() => {
    if (tick > 0) refetchRef.current();
  }, [tick]);
}
