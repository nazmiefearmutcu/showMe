/**
 * "Open in" menu for a blotter row: opens the holding in CHART, PERF or BETA.
 * It only navigates; it never trades. The menu opens on a click (never on its own),
 * closes on selection, Escape or a click outside, and is fully keyboard operable.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { navigate } from "@/lib/router";

export const OPEN_IN_TARGETS: readonly { code: string; label: string; hint: string }[] = [
  { code: "CHART", label: "Chart", hint: "Price chart for the symbol" },
  { code: "PERF", label: "Performance", hint: "Performance and returns" },
  { code: "BETA", label: "Beta", hint: "Beta against the benchmark" },
];

export function openInRoute(symbol: string, code: string): string {
  return `/symbol/${symbol}/${code}`;
}

export function OpenInMenu({ symbol }: { symbol: string }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node))
        setOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    return () => document.removeEventListener("mousedown", onPointer);
  }, [open]);

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      close();
    }
  };

  return (
    <div className="port-open-menu" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn--ghost port-action-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Open ${symbol} in another screen`}
        onClick={() => setOpen((v) => !v)}
        data-testid={`port-open-${symbol}`}
      >
        Open
      </button>
      {open ? (
        <ul
          id={menuId}
          role="menu"
          className="port-open-menu__list"
          aria-label={`Open ${symbol} in`}
        >
          {OPEN_IN_TARGETS.map((target) => (
            <li key={target.code} role="none">
              <button
                type="button"
                role="menuitem"
                className="port-open-menu__item"
                title={target.hint}
                onClick={() => {
                  setOpen(false);
                  navigate(openInRoute(symbol, target.code));
                }}
              >
                {target.label} <span className="u-text-mute">{target.code}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
