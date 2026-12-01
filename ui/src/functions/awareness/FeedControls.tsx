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
import { failingProviders } from "./ProviderHealthStrip";
import type { AwarenessProvider } from "./types";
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
  /** Provider health from the same payload the health strip reads; keeps the status line honest. */
  providers?: AwarenessProvider[];
}

/**
 * Visible copy for the feed status line. It reads the same provider list as the health strip
 * under the list, so a failing provider shows here too. "Paused" is said only when the user
 * turned auto-refresh off.
 */
export function refreshStatusText(refresh: string, providers: AwarenessProvider[] = []): string {
  const failing = failingProviders(providers);
  const health =
    failing.length === 0
      ? ""
      : ` · ${failing[0].provider} ${
          failing[0].status === "never" ? "not collected yet" : failing[0].status === "down" ? "failing" : "degraded"
        }`;
  if (refresh === "0") return `Paused · auto-refresh off${health}`;
  return `Polling every ${REFRESH_LABEL[refresh] ?? refresh}${health}`;
}

export interface FeedRefreshControlsProps {
  /** The persisted auto-refresh option ("0" is off). */
  refresh: string;
  onRefresh: (value: string) => void;
  /** Provider health from the same payload the health strip reads. */
  providers?: AwarenessProvider[];
}

/**
 * Auto-refresh interval selector and the feed status line, shared by every news list (NI, TOP,
 * CN). Auto-refresh is the only refresh: there is no manual button.
 */
export function FeedRefreshControls({ refresh, onRefresh, providers = [] }: FeedRefreshControlsProps) {
  return (
    <>
      <SegmentedControl
        label="Auto-refresh"
        value={refresh}
        options={REFRESH_OPTIONS.map((v) => ({ value: v, label: REFRESH_LABEL[v] ?? v }))}
        onChange={onRefresh}
      />
      <span className="aw-feed-status" aria-live="polite">
        {refreshStatusText(refresh, providers)}
      </span>
    </>
  );
}

export interface NewStoriesChipProps {
  newCount: number;
  onShowNew: (anchor: HTMLElement) => void;
}

/** "N new" chip: stories newer than the last look. Renders nothing when there are none. */
export function NewStoriesChip({ newCount, onShowNew }: NewStoriesChipProps) {
  if (newCount <= 0) return null;
  return (
    <button
      type="button"
      className="aw-chip aw-chip--filter"
      onClick={(e) => onShowNew(e.currentTarget)}
    >
      {newCount} new
    </button>
  );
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
      <FeedRefreshControls refresh={p.refresh} onRefresh={p.onRefresh} providers={p.providers} />
      {p.savedCount > 0 ? (
        <span className="aw-feed-status">{p.savedCount} saved</span>
      ) : null}
      <NewStoriesChip newCount={p.newCount} onShowNew={p.onShowNew} />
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
 *
 * The seen mark is stored with the query identity it belongs to, so a mark from one query
 * never answers for another. When the identity changes, the rows still on screen belong to
 * the previous query: no mark is taken from them, and the count stays at zero until rows
 * from the new query arrive (a new rows array, not the old one).
 */
export function useNewStoryCounter(
  rows: readonly NewsRow[],
  resetKey: string,
): { newCount: number; markSeen: (anchor: HTMLElement | null) => void } {
  const [mark, setMark] = useState<{ key: string; at: string } | null>(null);
  const newest = newestPublished(rows);
  // The rows on screen when the identity last changed; they belong to the previous query.
  // Recorded during render (React re-renders at once) so the same pass already knows them.
  const [track, setTrack] = useState<{
    key: string;
    staleRows: readonly NewsRow[] | null;
  }>({ key: resetKey, staleRows: null });
  if (track.key !== resetKey) {
    setTrack({ key: resetKey, staleRows: rows });
  }
  const staleRows = track.key === resetKey ? track.staleRows : rows;
  const fresh = staleRows === null || rows !== staleRows;

  const seenAt = mark && mark.key === resetKey ? mark.at : null;

  useEffect(() => {
    if (seenAt === null && newest && fresh) {
      setMark({ key: resetKey, at: newest });
    }
  }, [seenAt, newest, fresh, resetKey]);

  return {
    newCount: seenAt === null ? 0 : countNew(rows, seenAt),
    markSeen: (anchor) => {
      if (newest) setMark({ key: resetKey, at: newest });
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
  /** Total matching stories, only when the provider reports one; otherwise the count is loaded only. */
  total?: number | null;
  onMore: () => void;
  /** A larger page is in flight; the rows on screen stay visible meanwhile. */
  loading?: boolean;
}

/**
 * Loaded count for the footer: "12 of 340" when the provider reports a total that is larger
 * than the loaded rows, otherwise just the loaded count. Never a guessed total.
 */
export function loadedCountLabel(loaded: number, total?: number | null): string {
  if (typeof total === "number" && Number.isFinite(total) && total > loaded) {
    return `${loaded} of ${total}`;
  }
  return String(loaded);
}

/**
 * Incremental loading: the backend returns at most `limit` rows, so a full page means more
 * may exist. "Load more" raises the limit by one step (capped). A short page is reported
 * as complete for the window, not as a guess.
 */
export function FeedLoadMore({
  loaded,
  limit,
  total = null,
  onMore,
  loading = false,
}: FeedLoadMoreProps) {
  const sentinelRef = useRef<HTMLSpanElement | null>(null);
  const count = loadedCountLabel(loaded, total);
  const full = loaded >= limit;
  // While the larger page loads, the shown count is still the old page, so no end or
  // maximum copy is decided from it and no second trigger fires.
  const canLoad = loaded > 0 && full && limit < FEED_LIMIT_MAX && !loading;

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
  if (loading) {
    return (
      <span className="aw-feed-more" role="status" aria-live="polite">
        Showing {count}. Loading more…
      </span>
    );
  }
  if (!full) {
    return (
      <span className="aw-feed-more">All {loaded} stories for this window loaded.</span>
    );
  }
  if (limit >= FEED_LIMIT_MAX) {
    return (
      <span className="aw-feed-more">
        Showing {count}, the {FEED_LIMIT_MAX} row maximum. Narrow the window for older
        stories.
      </span>
    );
  }
  const next = nextLimit(limit) - limit;
  return (
    <span className="aw-feed-more">
      Showing {count}.{" "}
      <button type="button" className="aw-link aw-linkbtn" onClick={onMore}>
        Load {next} more
      </button>
      <span ref={sentinelRef} aria-hidden="true" className="aw-feed-more__sentinel" />
    </span>
  );
}
