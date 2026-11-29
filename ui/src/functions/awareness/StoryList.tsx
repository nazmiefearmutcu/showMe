import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { StoryDrawer } from "./StoryDrawer";
import { StoryRow, openArticle, safeArticleUrl } from "./StoryRow";
import type { Bookmarks } from "./bookmarks";
import type { NewsRow } from "./news-types";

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
  bookmarks,
}: StoryListProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const drawerIndex = drawerId === null ? -1 : rows.findIndex((r) => r.id === drawerId);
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
      focusRow(Math.min(rows.length - 1, current + 1));
    } else if (e.key === "k") {
      e.preventDefault();
      focusRow(Math.max(0, current - 1));
    } else if (e.key === "o") {
      const row = rows[current];
      openArticle(safeArticleUrl(row?.url) ?? safeArticleUrl(row?.link));
    } else if (e.key === "b" && bookmarks) {
      // Wait for the reading list to load: toggling before that would add a duplicate of a saved story.
      const row = rows[current];
      if (row && bookmarks.loaded) {
        e.preventDefault();
        void bookmarks.toggle(row);
      }
    }
  };

  return (
    <div
      ref={listRef}
      role="feed"
      aria-label={ariaLabel}
      className="aw-list"
      onKeyDown={onKeyDown}
    >
      {rows.map((row, index) => (
        <StoryRow
          key={row.id}
          row={row}
          code={code}
          symbol={symbol}
          nowMs={nowMs}
          index={index}
          onFilter={onFilter}
          leading={renderLeading?.(row)}
          onOpenDrawer={() => setDrawerId(row.id)}
          bookmarks={bookmarks}
        />
      ))}
      {drawerOpen ? (
        <StoryDrawer
          row={rows[drawerIndex]}
          code={code}
          symbol={symbol}
          nowMs={nowMs}
          hasPrev={drawerIndex > 0}
          bookmarks={bookmarks}
          hasNext={drawerIndex < rows.length - 1}
          onPrev={() => setDrawerId(rows[Math.max(0, drawerIndex - 1)].id)}
          onNext={() => setDrawerId(rows[Math.min(rows.length - 1, drawerIndex + 1)].id)}
          onClose={() => {
            const idx = drawerIndex;
            setDrawerId(null);
            window.setTimeout(() => focusRow(idx), 0);
          }}
        />
      ) : null}
    </div>
  );
}
