/**
 * Row context menu for a symbol in a list or table (WATCH, MOST).
 *
 * Opened by the host on right-click or the ContextMenu key / Shift+F10 (see
 * DataGrid.onRowContextMenu). It routes to existing panes and to the local
 * watchlist store, and nothing else. Keyboard: focus moves to the first
 * enabled item, ArrowUp/ArrowDown cycle the items, Escape or Tab closes it
 * and returns focus to the element that had it before. A pointer press
 * outside the menu closes it too.
 */
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import {
  addSymbolToList,
  MAX_SYMBOLS_PER_WATCHLIST,
  removeSymbolFromList,
  useWatchlistStore,
} from "@/lib/watchlist";
import { openBacktestWith } from "@/lib/backtest-handoff";
import { navigate } from "@/lib/router";
import { useWorkspace } from "@/lib/workspace";

/** Pane codes this menu opens a symbol in. "CN" is the company news pane. */
export const SYMBOL_MENU_PANES = {
  des: "DES",
  gp: "GP",
  news: "CN",
} as const;

const MENU_WIDTH = 232;
const MENU_HEIGHT_ESTIMATE = 340;
const ITEM_SELECTOR = "[role=menuitem]:not(:disabled)";

export interface SymbolRowMenuProps {
  symbol: string;
  /** Viewport position (px) the menu opens at; clamped to stay on screen. */
  anchor: { x: number; y: number };
  onClose: () => void;
  /** Called after a list change so the host can refresh its rows. */
  onListsChanged?: () => void;
  /**
   * Optional override for "Remove from <list>". WATCH passes its own removal for
   * the active list so the undo bar still works. Defaults to removeSymbolFromList.
   */
  onRemoveFromList?: (listId: string, symbol: string) => Promise<void> | void;
}

function clampedPosition(anchor: { x: number; y: number }): { left: number; top: number } {
  const vw = typeof window === "undefined" ? 1280 : window.innerWidth;
  const vh = typeof window === "undefined" ? 800 : window.innerHeight;
  return {
    left: Math.max(8, Math.min(anchor.x, vw - MENU_WIDTH - 8)),
    top: Math.max(8, Math.min(anchor.y, vh - MENU_HEIGHT_ESTIMATE - 8)),
  };
}

export function SymbolRowMenu({
  symbol,
  anchor,
  onClose,
  onListsChanged,
  onRemoveFromList,
}: SymbolRowMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const statusRef = useRef<HTMLParagraphElement | null>(null);
  const returnFocusTo = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  const store = useWatchlistStore();
  const lists = store?.lists ?? [];
  const containing = lists.filter((l) => l.rows.some((r) => r.symbol === symbol));

  const setStatus = (text: string) => {
    if (statusRef.current) statusRef.current.textContent = text;
  };

  const close = () => {
    onClose();
    const back = returnFocusTo.current;
    if (back && back.isConnected) back.focus();
  };

  // Focus the first enabled item once on open; a press outside the menu closes it.
  // The close callback lives in a ref so a re-rendering host cannot re-steal focus.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    menuRef.current?.querySelector<HTMLButtonElement>(ITEM_SELECTOR)?.focus();
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) onCloseRef.current();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const openPane = (code: string) => {
    if (code !== SYMBOL_MENU_PANES.news) setFocusedTarget(code, symbol);
    navigate(`/symbol/${symbol}/${code}`);
    close();
  };

  const copySymbol = () => {
    // Clipboard can be denied or absent (insecure context); a failed copy must not reject unhandled.
    void navigator.clipboard?.writeText(symbol)?.catch(() => undefined);
    close();
  };

  const addToList = async (listId: string, name: string) => {
    const list = lists.find((l) => l.id === listId);
    if (!list) return;
    if (list.rows.length >= MAX_SYMBOLS_PER_WATCHLIST) {
      setStatus(`${name} is full (${MAX_SYMBOLS_PER_WATCHLIST} symbols).`);
      return;
    }
    const next = await addSymbolToList(listId, symbol);
    const added =
      next.lists.find((l) => l.id === listId)?.rows.some((r) => r.symbol === symbol) ??
      false;
    setStatus(
      added ? `Added ${symbol} to ${name}.` : `Could not add ${symbol} to ${name}.`,
    );
    onListsChanged?.();
  };

  const removeFromList = async (listId: string) => {
    if (onRemoveFromList) await onRemoveFromList(listId, symbol);
    else await removeSymbolFromList(listId, symbol);
    onListsChanged?.();
    close();
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(ITEM_SELECTOR) ?? [],
    );
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "ArrowDown" ? (at + 1) % items.length : at <= 0 ? items.length - 1 : at - 1;
    items[next]?.focus();
  };

  const pos = clampedPosition(anchor);
  const menu = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Actions for ${symbol}`}
      className="symbol-row-menu"
      data-testid="symbol-row-menu"
      onKeyDown={onMenuKeyDown}
      style={{
        position: "fixed",
        left: pos.left,
        top: pos.top,
        width: MENU_WIDTH,
        zIndex: 1000,
        background: "var(--surface-2)",
        border: "1px solid var(--border-strong)",
        borderRadius: "var(--radius-sm)",
        boxShadow: "0 6px 18px rgba(0, 0, 0, 0.28)",
        padding: 4,
        display: "flex",
        flexDirection: "column",
        gap: 1,
        fontSize: "var(--font-size-sm)",
      }}
    >
      <div className="u-text-mute u-text-11" style={{ padding: "4px 8px" }}>
        {symbol}
      </div>
      <MenuItem label="Open in DES" onSelect={() => openPane(SYMBOL_MENU_PANES.des)} />
      <MenuItem label="Open in GP chart" onSelect={() => openPane(SYMBOL_MENU_PANES.gp)} />
      <MenuItem label="Open in News" onSelect={() => openPane(SYMBOL_MENU_PANES.news)} />
      <MenuItem
        label="Backtest this symbol (BTFW)"
        onSelect={() => {
          openBacktestWith([symbol], "row");
          close();
        }}
      />
      <MenuItem label="Copy symbol" onSelect={copySymbol} />
      <div
        role="group"
        aria-label="Add to list"
        style={{ display: "flex", flexDirection: "column" }}
      >
        <div className="u-text-mute u-text-11" style={{ padding: "6px 8px 2px" }}>
          Add to list
        </div>
        {lists.length === 0 ? (
          <span className="u-text-mute u-text-11" style={{ padding: "2px 8px" }}>
            No lists yet
          </span>
        ) : null}
        {lists.map((l) =>
          l.rows.some((r) => r.symbol === symbol) ? (
            <MenuItem
              key={`add-${l.id}`}
              label={`${l.name} (already in list)`}
              disabled
              onSelect={() => undefined}
            />
          ) : (
            <MenuItem
              key={`add-${l.id}`}
              label={`Add to ${l.name}`}
              onSelect={() => void addToList(l.id, l.name)}
            />
          ),
        )}
      </div>
      {containing.length > 0 ? (
        <div
          role="group"
          aria-label="Remove from list"
          style={{ display: "flex", flexDirection: "column" }}
        >
          {containing.map((l) => (
            <MenuItem
              key={`remove-${l.id}`}
              label={`Remove from ${l.name}`}
              danger
              onSelect={() => void removeFromList(l.id)}
            />
          ))}
        </div>
      ) : null}
      <p
        ref={statusRef}
        role="status"
        aria-live="polite"
        className="u-text-mute u-text-11"
        style={{ padding: "2px 8px 4px", margin: 0, minHeight: 14 }}
      />
    </div>
  );
  // Portalled to <body>: the pane body is a transformed, overflow-clipped ancestor,
  // so a position:fixed menu rendered in place can be clipped or offset by it.
  if (typeof document === "undefined") return menu;
  return createPortal(menu, document.body);
}

function MenuItem({
  label,
  onSelect,
  disabled = false,
  danger = false,
}: {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onSelect}
      className="symbol-row-menu__item"
      style={{
        textAlign: "left",
        background: "transparent",
        border: 0,
        padding: "5px 8px",
        borderRadius: "var(--radius-xs, 3px)",
        color: disabled
          ? "var(--text-mute)"
          : danger
            ? "var(--negative)"
            : "var(--text-primary)",
        cursor: disabled ? "default" : "pointer",
      }}
    >
      {label}
    </button>
  );
}
