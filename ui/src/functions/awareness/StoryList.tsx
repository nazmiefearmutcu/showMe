import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { SegmentedControl } from "../function-controls";
import { usePersistentOption } from "../function-control-state";
import { StoryDrawer } from "./StoryDrawer";
import { StoryRow, openArticle, safeArticleUrl, type ReadingDirection } from "./StoryRow";
import { cleanTickers } from "./ticker-actions-model";
import type { Bookmarks } from "./bookmarks";
import type { NewsRow } from "./news-types";

const DIRECTION_OPTIONS = ["auto", "ltr", "rtl"] as const;
const DIRECTION_LABEL: Record<ReadingDirection, string> = {
  auto: "Auto",
  ltr: "LTR",
  rtl: "RTL",
};

/** A request from outside the list (e.g. the banner) to open one story's drawer. */
export interface OpenRequest {
  id: string;
  /** Changes on every request, so the same story can be requested twice. */
  nonce: number;
}

export interface StoryListProps {
  rows: NewsRow[];
  /** Pane code (TOP, NI, CN, NSE, NALRT) used for story-detail calls. */
  code: string;
  symbol?: string;
  nowMs?: number;
  onFilter?: (kind: "country" | "topic", value: string) => void;
  /** Per-row extra node, e.g. NALRT severity. */
  renderLeading?: (row: NewsRow) => ReactNode;
  ariaLabel: string;
  /** Open the drawer for this story when it is in the rows (handled once per nonce). */
  openRequest?: OpenRequest | null;
  /** Reading-list state; enables the Bookmark control on rows and the b key. */
  bookmarks?: Bookmarks;
}

/**
 * Story-first flat list. Keyboard: j/k move row focus, o opens the focused row's article,
 * b bookmarks the focused row (when the reading list is on), Enter (on a focused row) opens
 * the story drawer, Esc closes the drawer.
 *
 * Row focus is looked up inside this list only, so j/k never move into another pane on
 * the same board. The open drawer is tracked by the row's id, so a refresh that reorders
 * the rows cannot switch the drawer to a different story.
 */
export function StoryList({
  rows,
  code,
  symbol,
  nowMs,
  onFilter,
  renderLeading,
  ariaLabel,
  openRequest,
  bookmarks,
}: StoryListProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [direction, setDirection] = usePersistentOption<ReadingDirection>(
    "news.feed.direction",
    DIRECTION_OPTIONS,
    "auto",
  );
  const [tickerFilter, setTickerFilter] = useState<string | null>(null);
  // The ticker filter applies to the displayed rows; keyboard and drawer navigation
  // work on what is shown.
  const visibleRows = tickerFilter
    ? rows.filter((r) => cleanTickers(r.symbols ?? []).includes(tickerFilter))
    : rows;
  const drawerIndex =
    drawerId === null ? -1 : visibleRows.findIndex((r) => r.id === drawerId);
  const handledNonce = useRef<number | null>(null);

  useEffect(() => {
    if (!openRequest || handledNonce.current === openRequest.nonce) return;
    handledNonce.current = openRequest.nonce;
    if (rows.some((r) => r.id === openRequest.id)) setDrawerId(openRequest.id);
  }, [openRequest, rows]);
  const drawerOpen = drawerIndex >= 0;

  const focusRow = (index: number) => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row-index="${index}"]`);
    el?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (drawerOpen) return;
    const target = e.target as HTMLElement;
    const current = Number(
      target.closest("[data-row-index]")?.getAttribute("data-row-index"),
    );
    if (Number.isNaN(current)) return;
    if (e.key === "j") {
      e.preventDefault();
      focusRow(Math.min(visibleRows.length - 1, current + 1));
    } else if (e.key === "k") {
      e.preventDefault();
      focusRow(Math.max(0, current - 1));
    } else if (e.key === "o") {
      const row = visibleRows[current];
      openArticle(safeArticleUrl(row?.url) ?? safeArticleUrl(row?.link));
    } else if (e.key === "b" && bookmarks) {
      // Wait for the reading list to load: toggling before that would add a duplicate of a saved story.
      const row = visibleRows[current];
      if (row && bookmarks.loaded) {
        e.preventDefault();
        void bookmarks.toggle(row);
      }
    }
  };

  return (
    <div className="aw-list-wrap">
      <div className="aw-feed-row aw-list__toolbar" role="group" aria-label="Reading controls">
        <SegmentedControl
          label="Direction"
          value={direction}
          options={DIRECTION_OPTIONS.map((v) => ({ value: v, label: DIRECTION_LABEL[v] }))}
          onChange={setDirection}
          title="Headline reading direction. Auto follows each headline's script."
        />
        {tickerFilter ? (
          <>
            <button
              type="button"
              className="aw-chip aw-chip--filter"
              aria-label={`Remove ticker filter ${tickerFilter}`}
              onClick={() => setTickerFilter(null)}
            >
              {tickerFilter} {"×"}
            </button>
            <span className="aw-feed-status" aria-live="polite">
              {visibleRows.length} of {rows.length} stories
            </span>
          </>
        ) : null}
      </div>
      <div
        ref={listRef}
        role="feed"
        aria-label={ariaLabel}
        className="aw-list"
        onKeyDown={onKeyDown}
      >
        {visibleRows.map((row, index) => (
          <StoryRow
            key={row.id}
            row={row}
            code={code}
            symbol={symbol}
            nowMs={nowMs}
            index={index}
            onFilter={onFilter}
            direction={direction}
            onFilterSymbol={setTickerFilter}
            leading={renderLeading?.(row)}
            onOpenDrawer={() => setDrawerId(row.id)}
            bookmarks={bookmarks}
          />
        ))}
        {drawerOpen ? (
          <StoryDrawer
            row={visibleRows[drawerIndex]}
            code={code}
            symbol={symbol}
            nowMs={nowMs}
            hasPrev={drawerIndex > 0}
            bookmarks={bookmarks}
            hasNext={drawerIndex < visibleRows.length - 1}
            onPrev={() => setDrawerId(visibleRows[Math.max(0, drawerIndex - 1)].id)}
            onNext={() =>
              setDrawerId(visibleRows[Math.min(visibleRows.length - 1, drawerIndex + 1)].id)
            }
            onClose={() => {
              const idx = drawerIndex;
              setDrawerId(null);
              window.setTimeout(() => focusRow(idx), 0);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
