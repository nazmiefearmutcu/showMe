import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { addSymbol, ensureWatchlistLoaded, isWatched } from "@/lib/watchlist";
import { toast } from "@/lib/toast";
import { useWorkspace } from "@/lib/workspace";
import { openArticle } from "./StoryRow";
import {
  addToWatchlistChecked,
  buildStoryActions,
  menuTickers,
  type StoryActionItem,
} from "./story-actions";
import type { NewsRow } from "./news-types";

export interface StoryActionsMenuProps {
  row: NewsRow;
  /** Ticker preselected from a chip; defaults to the first ticker on the row. */
  symbol?: string | null;
  /** Viewport point for a right click. Absent when opened from a button. */
  point?: { x: number; y: number } | null;
  /** Element that had focus before the menu opened; focus returns to it on close. */
  returnFocus?: HTMLElement | null;
  onClose: () => void;
}

const MENU_WIDTH = 248;
const MENU_MAX_HEIGHT = 340;

/** Clamp a menu anchor so it stays inside the viewport. */
export function menuPosition(
  point: { x: number; y: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const left = Math.max(8, Math.min(point.x, viewport.width - MENU_WIDTH - 8));
  const top = Math.max(8, Math.min(point.y, viewport.height - MENU_MAX_HEIGHT - 8));
  return { left, top };
}

/**
 * Quick actions for one story: ticker actions (description, chart, watchlist, alert),
 * then copy headline and open source. Opens from a right click, the row's actions button
 * or a ticker chip's actions button. Keyboard: arrows, Home and End move; Enter or Space
 * runs; Escape or Tab closes and returns focus.
 */
export function StoryActionsMenu({
  row,
  symbol,
  point,
  returnFocus,
  onClose,
}: StoryActionsMenuProps) {
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  const tickers = useMemo(() => menuTickers(row.symbols ?? []), [row.symbols]);
  const [active, setActive] = useState<string | null>(
    symbol ? symbol.toUpperCase() : (tickers[0] ?? null),
  );
  const menuRef = useRef<HTMLDivElement | null>(null);

  const items: StoryActionItem[] = buildStoryActions(
    {
      headline: row.title,
      sourceUrl: openableUrl(row),
      symbol: active,
    },
    {
      openPane: (code, sym) => setFocusedTarget(code, sym),
      addToWatchlist: (sym) =>
        addToWatchlistChecked(sym, {
          // Hydrate first: isWatched reads a cache that is empty until the store loads.
          isWatched: async (s) => {
            await ensureWatchlistLoaded();
            return isWatched(s);
          },
          addSymbol: (s) => addSymbol(s),
        }),
      copyText: (text) => {
        const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
        if (!clip) {
          toast.error("Clipboard is not available here.");
          return;
        }
        clip.writeText(text).then(
          () => toast.success("Headline copied."),
          () => toast.error("The headline could not be copied."),
        );
      },
      openSource: (url) => openArticle(url),
      notify: (tone, text) => {
        if (tone === "error") toast.error(text);
        else if (tone === "success") toast.success(text);
        else toast.info(text);
      },
    },
  );

  useEffect(() => {
    const first =
      menuRef.current?.querySelector<HTMLElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      ) ?? menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)');
    first?.focus();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target)) return;
      // The trigger toggles the menu through its own click; closing here would reopen it.
      if (returnFocus?.contains(target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      returnFocus?.focus?.();
    };
    // The menu is mounted per open; focus and listeners are set once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.stopPropagation();
      if (e.key === "Escape") e.preventDefault();
      onClose();
      return;
    }
    const nodes = Array.from(
      // One selector, so the result stays in document order (a selector list can group by part).
      menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ??
        [],
    );
    if (nodes.length === 0) return;
    const idx = nodes.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = idx < 0 ? 0 : (idx + 1) % nodes.length;
    else if (e.key === "ArrowUp")
      next = idx < 0 ? nodes.length - 1 : (idx - 1 + nodes.length) % nodes.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = nodes.length - 1;
    if (next >= 0) {
      e.preventDefault();
      nodes[next].focus();
    }
  };

  const position = point
    ? menuPosition(point, { width: window.innerWidth, height: window.innerHeight })
    : null;

  const menu = (
    <div
      ref={menuRef}
      className="aw-menu"
      role="menu"
      aria-label={`Actions for ${row.title}`}
      style={
        position ? { position: "fixed", left: position.left, top: position.top } : undefined
      }
      onKeyDown={onKeyDown}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={stopContextMenu}
    >
      {tickers.length > 0 ? (
        <div className="aw-menu__group" role="group" aria-label="Ticker">
          {tickers.map((t) => (
            <button
              key={t}
              type="button"
              role="menuitemradio"
              aria-checked={t === active}
              className="aw-menu__item aw-menu__item--radio"
              onClick={() => setActive(t)}
            >
              {t}
            </button>
          ))}
        </div>
      ) : (
        <div className="aw-menu__note">No ticker on this story.</div>
      )}
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          className="aw-menu__item"
          disabled={Boolean(item.disabledReason)}
          title={item.disabledReason}
          onClick={() => {
            // Close first: the action runs on its own and reports through its own toast.
            const pending = item.run();
            onClose();
            void pending;
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );

  return typeof document === "undefined" ? null : createPortal(menu, document.body);
}

/**
 * Portal events still bubble through the React tree: a right click inside the menu must not
 * reach the row's own context-menu handler, which would move the menu to the new point.
 */
function stopContextMenu(e: ReactMouseEvent<HTMLDivElement>): void {
  e.preventDefault();
  e.stopPropagation();
}

function openableUrl(row: NewsRow): string | null {
  const candidate = row.url ?? row.link ?? null;
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? candidate : null;
  } catch {
    return null;
  }
}
