import { useEffect, useRef, type KeyboardEvent } from "react";
import "./SheetContextMenu.css";

export type SheetMenuItem =
  | { readonly kind: "separator" }
  | {
      readonly kind?: "action";
      readonly id: string;
      readonly label: string;
      readonly shortcut?: string;
      readonly disabled?: boolean;
      readonly onSelect: () => void;
    };

export interface SheetContextMenuProps {
  /** Viewport coordinates of the anchor (the right-click point or the active cell). */
  readonly x: number;
  readonly y: number;
  readonly items: readonly SheetMenuItem[];
  readonly onClose: () => void;
}

const MENU_WIDTH = 232;
const MENU_MARGIN = 8;
const ITEM_HEIGHT = 34;
const MENU_PADDING = 12;

/** Keeps the menu inside the viewport so a click near an edge never pushes it off screen. */
function clampToViewport(
  x: number,
  y: number,
  height: number,
): { left: number; top: number } {
  const maxLeft = Math.max(MENU_MARGIN, window.innerWidth - MENU_WIDTH - MENU_MARGIN);
  const maxTop = Math.max(MENU_MARGIN, window.innerHeight - height - MENU_MARGIN);
  return {
    left: Math.min(Math.max(MENU_MARGIN, x), maxLeft),
    top: Math.min(Math.max(MENU_MARGIN, y), maxTop),
  };
}

/**
 * Cell context menu for the spreadsheet. Opens where the user asked, takes the keyboard
 * (arrows, Home, End, Enter, Escape), closes on an outside click, and never stays open after
 * an action. Items are plain actions, so the menu has no state of its own.
 */
export function SheetContextMenu({ x, y, items, onClose }: SheetContextMenuProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  // Latest close handler without re-running the focus effect on every parent render.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const estimatedHeight = items.length * ITEM_HEIGHT + MENU_PADDING;
  const { left, top } = clampToViewport(x, y, estimatedHeight);

  useEffect(() => {
    const first = ref.current?.querySelector<HTMLButtonElement>(
      "[role=menuitem]:not([disabled])",
    );
    first?.focus();
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeRef.current();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const enabledItems = (): HTMLButtonElement[] =>
    Array.from(
      ref.current?.querySelectorAll<HTMLButtonElement>(
        "[role='menuitem']:not([disabled])",
      ) ?? [],
    );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = enabledItems();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      closeRef.current();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      list[(at + step + list.length) % list.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      list[e.key === "Home" ? 0 : list.length - 1]?.focus();
    } else if (e.key === "Tab") {
      e.preventDefault();
      closeRef.current();
    }
  };

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="Cell actions"
      className="sheet-menu"
      style={{ left, top, width: MENU_WIDTH }}
      onKeyDown={onKeyDown}
    >
      {items.map((item, i) =>
        item.kind === "separator" ? (
          <div key={`sep-${i}`} role="separator" className="sheet-menu__sep" />
        ) : (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className="sheet-menu__item"
            disabled={item.disabled === true}
            onClick={() => {
              closeRef.current();
              item.onSelect();
            }}
          >
            <span>{item.label}</span>
            {item.shortcut ? <kbd className="sheet-menu__kbd">{item.shortcut}</kbd> : null}
          </button>
        ),
      )}
    </div>
  );
}
