import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { addSymbol, isWatched, useWatchlistStore } from "@/lib/watchlist";
import { useWorkspace } from "@/lib/workspace";
import {
  MAX_TICKER_GROUPS,
  TICKER_TARGET_PANES,
  tickerActionsFor,
  watchOutcomeMessage,
  type TickerActionId,
  type WatchResult,
} from "./ticker-actions-model";

export interface TickerActionMenuProps {
  symbols: readonly string[];
  /** Safe article URL (http/https) or null; article items are disabled without one. */
  articleUrl: string | null;
  /** Filters the feed to one ticker. Omit when the host list cannot filter. */
  onFilterSymbol?: (symbol: string) => void;
  /** Used in the accessible name, e.g. the headline. */
  storyLabel: string;
}

/**
 * Kebab button that opens the symbol-action menu of a news row. Keyboard: Enter or
 * Space opens it, arrow keys move between items, Escape closes and returns focus.
 */
export function TickerActionMenu({
  symbols,
  articleUrl,
  onFilterSymbol,
  storyLabel,
}: TickerActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  // Subscribe so the watched state re-renders when the watchlist changes.
  useWatchlistStore();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const shown = symbols.slice(0, MAX_TICKER_GROUPS);
  const hiddenCount = symbols.length - shown.length;
  const clipboardAvailable =
    typeof navigator !== "undefined" && Boolean(navigator.clipboard);

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  // Reports success only after the clipboard write resolves; a rejected write is "Copy failed".
  const copy = (text: string, ok: string) => {
    const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clip || typeof clip.writeText !== "function") {
      setNotice("Copy failed");
      return;
    }
    clip.writeText(text).then(
      () => setNotice(ok),
      () => setNotice("Copy failed"),
    );
  };

  const run = async (id: TickerActionId, symbol: string) => {
    if (id === "equity") setFocusedTarget(TICKER_TARGET_PANES.equity, symbol);
    else if (id === "chart") setFocusedTarget(TICKER_TARGET_PANES.chart, symbol);
    else if (id === "backtest") setFocusedTarget(TICKER_TARGET_PANES.backtest, symbol);
    else if (id === "filter") onFilterSymbol?.(symbol);
    else if (id === "copy") copy(symbol, `Copied ${symbol}`);
    else if (id === "watch") {
      let result: WatchResult = "added";
      if (isWatched(symbol)) {
        result = "duplicate";
      } else {
        try {
          // addSymbol resolves with the active list even when it refused the symbol, so
          // success is confirmed by finding the symbol in the returned rows.
          const rows = await addSymbol(symbol);
          const wanted = symbol.trim().toUpperCase();
          if (!rows.some((r) => r.symbol.trim().toUpperCase() === wanted)) result = "failed";
        } catch {
          result = "failed";
        }
      }
      setNotice(watchOutcomeMessage(symbol, result));
    }
    close();
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      ),
    );
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    items[(at + step + items.length) % items.length].focus();
  };

  const articleReason = "No http or https article link for this story";

  return (
    <div className="aw-tmenu" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className="aw-row__more aw-tmenu__button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Actions for ${storyLabel}`}
        title="Ticker and article actions"
        onClick={() => setOpen((v) => !v)}
      >
        {"⋯"}
      </button>
      {notice ? (
        <span className="aw-tmenu__notice" role="status">
          {notice}
        </span>
      ) : null}
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label={`Actions for ${storyLabel}`}
          className="aw-tmenu__panel"
          onKeyDown={onMenuKey}
        >
          <button
            type="button"
            role="menuitem"
            className="aw-tmenu__item"
            disabled={!articleUrl}
            title={articleUrl ? undefined : articleReason}
            onClick={() => {
              if (articleUrl) window.open(articleUrl, "_blank", "noopener,noreferrer");
              close();
            }}
          >
            Open article
          </button>
          <button
            type="button"
            role="menuitem"
            className="aw-tmenu__item"
            disabled={!articleUrl || !clipboardAvailable}
            title={articleUrl ? undefined : articleReason}
            onClick={() => {
              if (articleUrl) copy(articleUrl, "Copied link");
              close();
            }}
          >
            Copy link
          </button>
          {symbols.length === 0 ? (
            <span className="aw-tmenu__reason">No ticker on this story</span>
          ) : null}
          {shown.map((sym) => (
            <div
              key={sym}
              role="group"
              aria-label={`Ticker ${sym}`}
              className="aw-tmenu__group"
            >
              <span className="aw-tmenu__heading aw-mono">{sym}</span>
              {tickerActionsFor(sym, {
                watched: isWatched(sym),
                canFilter: Boolean(onFilterSymbol),
                clipboardAvailable,
              }).map((a) => (
                <button
                  key={a.id}
                  type="button"
                  role="menuitem"
                  className="aw-tmenu__item"
                  disabled={a.disabled}
                  title={a.reason}
                  onClick={() => void run(a.id, sym)}
                >
                  {a.label}
                </button>
              ))}
            </div>
          ))}
          {hiddenCount > 0 ? (
            <span className="aw-tmenu__reason">
              +{hiddenCount} more tickers on this story
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
