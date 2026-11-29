/**
 * The feed chrome shared by NI and TOP: builds the visible rows from the loaded rows and
 * the feed state, and returns the controls, banner, summary and footer nodes around them.
 *
 * Panes keep their own query controls; this only adds what every feed shares. Nothing
 * here fetches: it works on the rows the pane already has.
 */
import { useMemo, type ReactNode } from "react";
import type { FunctionCallResult } from "@/lib/functions";
import "./feed.css";
import { FeedBanner } from "./FeedBanner";
import { FeedLoadMore, FeedToolbarRow, useNewStoryCounter } from "./FeedControls";
import { FeedGeoPanel } from "./FeedGeoMap";
import { FeedSummary } from "./FeedSummary";
import { useBookmarks } from "./bookmarks";
import { buildFeedView, withRows } from "./feed-model";
import type { FeedState } from "./useFeedState";
import { newsMeta, type NewsPayload, type NewsRow } from "./news-types";
import type { Bookmarks } from "./bookmarks";

export interface FeedChromeInput {
  rawRows: NewsRow[];
  data: FunctionCallResult<NewsPayload> | undefined;
  feed: FeedState;
  /** Identity of the query (topic, window, filters) for the new-story counter. */
  resetKey: string;
  /** Plain-language window, e.g. "the last 48h". */
  windowLabel: string;
  /** Whether the provider answered; the banner says nothing when it did not. */
  available: boolean;
  /** Number of rows the last request asked for (for the load-more line). */
  limit: number;
  /** A larger page is loading; the rows on screen are the previous page. */
  loadingMore?: boolean;
  /** Opens the drawer for the banner's lead story. */
  onOpenStory?: (row: NewsRow) => void;
}

export interface FeedChrome {
  /** Data to hand to NewsFrame: the same payload with the visible rows. */
  viewData: FunctionCallResult<NewsPayload> | undefined;
  viewRows: NewsRow[];
  /** Controls row placed under the pane's own filters. */
  controls: ReactNode;
  /** Pinned banner and the collapsible summary, placed above the list. */
  banner: ReactNode;
  summary: ReactNode;
  /** Collapsible located-stories map, placed under the signals. */
  geo: ReactNode;
  /** Footer extra: the incremental load-more line. */
  footer: ReactNode;
  /** Footer summary text: the visible count and the window. */
  summaryText: string;
  /** Reading-list state shared by every row of the pane (Bookmark control and the b key). */
  bookmarks: Bookmarks;
}

function heldNote(
  symbolCount: number,
  portfolioLoaded: boolean,
  watchlistLoaded: boolean,
): string {
  if (symbolCount > 0) return "Held symbols from your positions and watchlist.";
  if (!portfolioLoaded || !watchlistLoaded) {
    return "Your positions and watchlist are still loading.";
  }
  return "No open positions and no watchlist symbols. Add them in PORT or WATCH to filter by holdings.";
}

export function useFeedChrome(input: FeedChromeInput): FeedChrome {
  const {
    rawRows,
    data,
    feed,
    resetKey,
    windowLabel,
    available,
    limit,
    loadingMore = false,
    onOpenStory,
  } = input;
  const view = useMemo(
    () =>
      buildFeedView(rawRows, {
        sort: feed.sort,
        heldSymbols: feed.held.symbols,
        heldOn: feed.heldOn,
        entityKey: feed.entity?.key ?? null,
      }),
    [rawRows, feed.sort, feed.held.symbols, feed.heldOn, feed.entity],
  );
  const viewData = useMemo(() => withRows(data, view.rows), [data, view.rows]);
  const counter = useNewStoryCounter(rawRows, resetKey);
  const bookmarks = useBookmarks();

  const heldStoryCount = Object.keys(view.holdingCounts).length;
  const sourceNote = heldNote(
    feed.held.symbols.length,
    feed.held.portfolioLoaded,
    feed.held.watchlistLoaded,
  );

  const controls = (
    <FeedToolbarRow
      sort={feed.sort}
      onSort={feed.setSort}
      refresh={feed.refresh}
      onRefresh={feed.setRefresh}
      heldAvailable={feed.held.symbols.length > 0}
      heldOn={feed.heldOn}
      onHeldToggle={feed.toggleHeld}
      heldStoryCount={heldStoryCount}
      heldSourceNote={sourceNote}
      newCount={counter.newCount}
      onShowNew={(anchor) => counter.markSeen(anchor)}
      entityKey={feed.entity?.key ?? null}
      entityName={feed.entity?.name ?? null}
      onClearEntity={feed.clearEntity}
      savedCount={bookmarks.count}
      providers={newsMeta(data?.data, data?.metadata).providers}
    />
  );

  const banner = (
    <FeedBanner
      rows={rawRows}
      windowLabel={windowLabel}
      available={available}
      onOpen={onOpenStory}
    />
  );

  const summary = (
    <FeedSummary
      rows={rawRows}
      windowLabel={windowLabel}
      holdingCounts={view.holdingCounts}
      heldSymbolCount={feed.held.symbols.length}
      heldSourceNote={sourceNote}
      activeEntity={feed.entity?.key ?? null}
      onEntity={feed.setEntity}
    />
  );

  const geo = (
    <FeedGeoPanel
      rows={rawRows}
      windowLabel={windowLabel}
      activeEntity={feed.entity?.key ?? null}
      onFilter={feed.setEntity}
    />
  );

  const footer = (
    <FeedLoadMore
      loaded={rawRows.length}
      total={data?.data?.total ?? null}
      limit={limit}
      onMore={feed.loadMore}
      loading={loadingMore}
    />
  );

  const shown = view.rows.length;
  const summaryText =
    shown === rawRows.length
      ? `${shown} stories in ${windowLabel}`
      : `${shown} of ${rawRows.length} stories in ${windowLabel}`;

  return {
    viewData,
    viewRows: view.rows,
    controls,
    banner,
    summary,
    geo,
    footer,
    summaryText,
    bookmarks,
  };
}
