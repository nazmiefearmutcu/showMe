/**
 * Columns popover shared by WATCH and MOST: show or hide optional columns,
 * and move any movable column earlier or later. Each move is a plain button
 * with an accessible name, so the order is reachable without a pointer drag.
 * The popover opens on click, closes with Escape or a press outside, and
 * returns focus to its toggle.
 */
import { useEffect, useId, useRef, useState } from "react";
import "./WATCH.lists.css";

export interface ColumnMenuItem {
  key: string;
  label: string;
  /** Optional columns can be hidden; required columns can only move. */
  hideable: boolean;
  hidden: boolean;
}

export interface ColumnOrderMenuProps {
  /** Movable columns, in their current display order. */
  items: readonly ColumnMenuItem[];
  onToggle: (key: string) => void;
  onMove: (key: string, delta: -1 | 1) => void;
  /** Optional label for the trigger button. Defaults to "Columns". */
  label?: string;
}

export function ColumnOrderMenu({
  items,
  onToggle,
  onMove,
  label = "Columns",
}: ColumnOrderMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="watch-cols" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn--ghost"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((o) => !o)}
      >
        {label}
      </button>
      {open ? (
        <div
          id={menuId}
          className="watch-cols__menu"
          role="group"
          aria-label="Visible columns"
        >
          {items.map((item, index) => (
            <div
              key={item.key}
              className="watch-cols__item"
              style={{ display: "flex", alignItems: "center", gap: 6 }}
            >
              {item.hideable ? (
                <label style={{ display: "flex", alignItems: "center", gap: 6, flex: 1 }}>
                  <input
                    type="checkbox"
                    checked={!item.hidden}
                    onChange={() => onToggle(item.key)}
                  />
                  <span>{item.label}</span>
                </label>
              ) : (
                <span style={{ flex: 1 }}>{item.label}</span>
              )}
              <button
                type="button"
                className="btn btn--ghost u-btn-mini"
                aria-label={`Move ${item.label} earlier`}
                disabled={index === 0}
                onClick={() => onMove(item.key, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                className="btn btn--ghost u-btn-mini"
                aria-label={`Move ${item.label} later`}
                disabled={index === items.length - 1}
                onClick={() => onMove(item.key, 1)}
              >
                ↓
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
