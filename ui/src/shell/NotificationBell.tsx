/**
 * NotificationBell — titlebar button with the unread count, and a panel with
 * the notification history and per-category switches. Opening the panel marks
 * everything read. Nothing pops up on its own: the bell only changes its count.
 */
import { useEffect, useRef, useState } from "react";
import {
  CATEGORY_LABELS,
  NOTIFICATION_CATEGORIES,
  unreadCount,
  useNotificationCenter,
  type NotificationItem,
} from "@/lib/notification-center";
import { useEscape } from "@/lib/a11y";

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function toneColor(tone: NotificationItem["tone"]): string {
  if (tone === "error") return "var(--negative)";
  if (tone === "warn") return "var(--warn)";
  if (tone === "success") return "var(--positive)";
  return "var(--text-mute)";
}

export function NotificationBell() {
  const items = useNotificationCenter((s) => s.items);
  const switches = useNotificationCenter((s) => s.switches);
  const markAllRead = useNotificationCenter((s) => s.markAllRead);
  const clear = useNotificationCenter((s) => s.clear);
  const setSwitch = useNotificationCenter((s) => s.setSwitch);
  const unread = unreadCount(items);
  const [open, setOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEscape(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) markAllRead();
  };

  const label = unread > 0 ? `Notifications, ${unread} unread` : "Notifications";

  return (
    <div ref={ref} className="u-position-relative interactive">
      <button
        type="button"
        className="btn btn--ghost"
        onClick={toggle}
        aria-label={label}
        aria-expanded={open}
        title={label}
        data-testid="notification-bell"
      >
        <span aria-hidden="true">🔔</span>
        {unread > 0 && (
          <span
            data-testid="notification-unread"
            style={{
              marginLeft: 4,
              minWidth: 16,
              padding: "0 4px",
              borderRadius: 8,
              background: "var(--accent)",
              color: "var(--bg)",
              fontSize: "var(--font-size-2xs)",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Notification history"
          data-testid="notification-panel"
          style={{
            position: "absolute",
            right: 0,
            top: "100%",
            width: 340,
            maxHeight: 420,
            overflow: "auto",
            zIndex: 50,
            background: "var(--surface-1)",
            border: "1px solid var(--border-strong)",
            borderRadius: 8,
            padding: 8,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <strong>Notifications</strong>
            <span style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                onClick={() => setShowSettings((s) => !s)}
                aria-pressed={showSettings}
              >
                Settings
              </button>
              <button type="button" onClick={clear} disabled={items.length === 0}>
                Clear
              </button>
            </span>
          </div>
          {showSettings && (
            <fieldset
              style={{
                border: 0,
                padding: 0,
                margin: 0,
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <legend className="u-text-mute">Record these in the history</legend>
              <span className="u-text-mute" style={{ fontSize: "0.9em" }}>
                Toasts are not tagged by category yet, so every toast counts as System.
              </span>
              {NOTIFICATION_CATEGORIES.map((c) => (
                <label key={c} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    type="checkbox"
                    checked={switches[c]}
                    onChange={(e) => setSwitch(c, e.target.checked)}
                  />
                  {CATEGORY_LABELS[c]}
                </label>
              ))}
            </fieldset>
          )}
          {items.length === 0 ? (
            <div className="u-text-mute" data-testid="notification-empty">
              No notifications yet.
            </div>
          ) : (
            <ul
              style={{
                listStyle: "none",
                margin: 0,
                padding: 0,
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              {items.map((item) => (
                <li
                  key={item.id}
                  data-testid="notification-item"
                  style={{
                    borderLeft: `2px solid ${toneColor(item.tone)}`,
                    paddingLeft: 8,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <span>{item.title}</span>
                    <time
                      className="u-text-mute"
                      dateTime={new Date(item.ts).toISOString()}
                      style={{ fontVariantNumeric: "tabular-nums" }}
                    >
                      {formatTime(item.ts)}
                    </time>
                  </div>
                  {item.body && <div className="u-text-mute">{item.body}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
