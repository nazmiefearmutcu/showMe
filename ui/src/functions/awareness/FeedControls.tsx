/**
 * Feed controls shared by NI and TOP: sort, auto-refresh interval, the "N new" counter,
 * the held-symbols filter and the active entity filter chip.
 *
 * Auto-refresh is the only refresh: there is no manual refresh button. The interval
 * selector changes how often the pane polls; "Off" pauses polling and says so.
 */
import { useEffect, useRef, useState } from "react";
import { SegmentedControl } from "../function-controls";
import {
  FEED_LIMIT_MAX,
  FEED_SORT_LABEL,
  FEED_SORTS,
  REFRESH_LABEL,
  REFRESH_OPTIONS,
  countNew,
  nextLimit,
  newestPublished,
  type FeedSort,
} from "./feed-model";
import type { NewsRow } from "./news-types";

export interface FeedToolbarRowProps {
  sort: FeedSort;
  onSort: (value: FeedSort) => void;
  refresh: string;
  onRefresh: (value: string) => void;
  /** False when the portfolio and watchlist are both empty: the Held filter is not offered. */
  heldAvailable: boolean;
  heldOn: boolean;
  onHeldToggle: () => void;
  /** Held symbols with at least one story in the loaded rows. */
  heldStoryCount: number;
  heldSourceNote: string;
  newCount: number;
  onShowNew: (anchor: HTMLElement) => void;
  entityKey: string | null;
  entityName: string | null;
  onClearEntity: () => void;
  /** Bookmarked stories on the reading list (all panes). */
  savedCount: number;
}

/** Visible copy for the auto-refresh state; the pane's data carries the as-of time. */
export function refreshStatusText(refresh: string): string {
  if (refresh === "0") return "Auto-refresh off";
  return `Polling every ${REFRESH_LABEL[refresh] ?? refresh}`;
}

export function FeedToolbarRow(p: FeedToolbarRowProps) {
  return (
    <div className="aw-toolbar__row aw-feed-row" role="group" aria-label="Feed controls">
      <SegmentedControl
        label="Sort"
        value={p.sort}
        options={FEED_SORTS.map((v) => ({ value: v, label: FEED_SORT_LABEL[v] }))}
        onChange={p.onSort}
      />
      <SegmentedControl
        label="Auto-refresh"
        value={p.refresh}
        options={REFRESH_OPTIONS.map((v) => ({ value: v, label: REFRESH_LABEL[v] ?? v }))}
        onChange={p.onRefresh}
      />
      <span className="aw-feed-status" aria-live="polite">
        {refreshStatusText(p.refresh)}
      </span>
      {p.savedCount > 0 ? (
        <span className="aw-feed-status">{p.savedCount} saved</span>
      ) : null}
      {p.newCount > 0 ? (
        <button
          type="button"
          className="aw-chip aw-chip--filter"
          onClick={(e) => p.onShowNew(e.currentTarget)}
        >
          {p.newCount} new
        </button>
      ) : null}
      {p.heldAvailable ? (
        <button
          type="button"
          className="aw-chip aw-chip--filter"
          aria-pressed={p.heldOn}
          title={p.heldSourceNote}
          onClick={p.onHeldToggle}
        >
          Held {p.heldOn ? "on" : "off"} · {p.heldStoryCount} stories
        </button>
      ) : null}
      {p.entityKey ? (
        <button
          type="button"
          className="aw-chip aw-chip--filter"
          aria-label={`Remove entity filter ${p.entityName ?? p.entityKey}`}
          onClick={p.onClearEntity}
        >
          {p.entityName ?? p.entityKey} {"×"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Tracks stories newer than the last time the user looked. The first load of a window
 * counts as "seen"; a topic or window change starts the count again.
 */
export function useNewStoryCounter(
  rows: readonly NewsRow[],
  resetKey: string,
): { newCount: number; markSeen: (anchor: HTMLElement | null) => void } {
  const [seenAt, setSeenAt] = useState<string | null>(null);
  const newest = newestPublished(rows);
  const keyRef = useRef(resetKey);

  useEffect(() => {
    if (keyRef.current !== resetKey) {
      keyRef.current = resetKey;
      setSeenAt(null);
    }
    if (seenAt === null && newest) setSeenAt(newest);
  }, [resetKey, newest, seenAt]);

  return {
    newCount: countNew(rows, seenAt),
    markSeen: (anchor) => {
      setSeenAt(newest);
      // Bring the newest row into view; the anchor is any control inside the same pane.
      const first = anchor
        ?.closest(".u-pane-host")
        ?.querySelector<HTMLElement>('[data-row-index="0"]');
      first?.scrollIntoView?.({ block: "start" });
    },
  };
}

export interface FeedLoadMoreProps {
  /** Stories returned by the last request. */
  loaded: number;
  /** The row limit that request asked for. */
  limit: number;
  onMore: () => void;
}

/**
 * Incremental loading: the backend returns at most `limit` rows, so a full page means more
 * may exist. "Load more" raises the limit by one step (capped). A short page is reported
 * as complete for the window, not as a guess.
 */
export function FeedLoadMore({ loaded, limit, onMore }: FeedLoadMoreProps) {
  const sentinelRef = useRef<HTMLSpanElement | null>(null);
  const full = loaded >= limit;
  const canLoad = loaded > 0 && full && limit < FEED_LIMIT_MAX;

  // Near-bottom trigger: when the sentinel after the last row nears the viewport, raise the
  // limit one step. The button stays as the keyboard and no-observer path.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!canLoad || !el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onMore();
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [canLoad, limit, onMore]);

  if (loaded === 0) return null;
  if (!full) {
    return (
      <span className="aw-feed-more">All {loaded} stories for this window loaded.</span>
    );
  }
  if (limit >= FEED_LIMIT_MAX) {
    return (
      <span className="aw-feed-more">
        Showing {loaded}, the {FEED_LIMIT_MAX} row maximum. Narrow the window for older
        stories.
      </span>
    );
  }
  const next = nextLimit(limit) - limit;
  return (
    <span className="aw-feed-more">
      Showing {loaded}.{" "}
      <button type="button" className="aw-link aw-linkbtn" onClick={onMore}>
        Load {next} more
      </button>
      <span ref={sentinelRef} aria-hidden="true" className="aw-feed-more__sentinel" />
    </span>
  );
}
