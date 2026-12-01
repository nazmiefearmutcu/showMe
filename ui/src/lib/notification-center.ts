/**
 * Notification centre: a persistent history of toasts and background events
 * with an unread count, plus per-category switches. Each category has two
 * switches: whether its items are kept in the history, and whether they also
 * raise a native desktop notification. A desktop notification is sent only in
 * the desktop shell and only while the window is in the background, so the
 * app never pops up over what the user is doing. The toast queue stays
 * transient.
 */
import { create } from "zustand";
import { onToastPushed, type Toast, type ToastTone } from "./toast";
import { invoke, isInTauri } from "./tauri";

export const NOTIFICATION_CATEGORIES = ["alerts", "fills", "news", "system"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<NotificationCategory, string> = {
  alerts: "Price and indicator alerts",
  fills: "Order fills and position changes",
  news: "News monitors",
  system: "System and connection",
};

export interface NotificationItem {
  id: string;
  tone: ToastTone;
  title: string;
  body?: string;
  category: NotificationCategory;
  ts: number;
  read: boolean;
}

export type CategorySwitches = Record<NotificationCategory, boolean>;

export const MAX_NOTIFICATION_HISTORY = 100;
const STORAGE_KEY = "showme.notifications.v1";

const ALL_ON: CategorySwitches = { alerts: true, fills: true, news: true, system: true };
/* Alerts and fills are the events a trader wants while away from the window;
   news and system chatter stays in the history unless the user opts in. */
const DESKTOP_DEFAULT: CategorySwitches = {
  alerts: true,
  fills: true,
  news: false,
  system: false,
};

/** Input for a history entry that is not a toast (e.g. a backend alert fire). */
export interface NotificationEntry {
  id?: string;
  tone: ToastTone;
  title: string;
  body?: string;
  category: NotificationCategory;
  ts?: number;
}

interface CenterState {
  items: NotificationItem[];
  switches: CategorySwitches;
  desktop: CategorySwitches;
  record: (t: Toast) => void;
  notify: (entry: NotificationEntry) => void;
  markAllRead: () => void;
  clear: () => void;
  setSwitch: (category: NotificationCategory, on: boolean) => void;
  setDesktop: (category: NotificationCategory, on: boolean) => void;
}

function isCategory(v: unknown): v is NotificationCategory {
  return (
    typeof v === "string" && (NOTIFICATION_CATEGORIES as readonly string[]).includes(v)
  );
}

function readSwitches(
  raw: unknown,
  defaults: CategorySwitches,
): CategorySwitches {
  const out = { ...defaults };
  const src = (raw ?? {}) as Record<string, unknown>;
  for (const c of NOTIFICATION_CATEGORIES)
    if (typeof src[c] === "boolean") out[c] = src[c] as boolean;
  return out;
}

/** Read the saved centre state. Anything malformed falls back to defaults. */
export function loadCenterState(): {
  items: NotificationItem[];
  switches: CategorySwitches;
  desktop: CategorySwitches;
} {
  const fallback = { items: [], switches: { ...ALL_ON }, desktop: { ...DESKTOP_DEFAULT } };
  try {
    const raw =
      typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const data = JSON.parse(raw) as Record<string, unknown>;
    const items = Array.isArray(data.items)
      ? (data.items as NotificationItem[])
          .filter(
            (i) =>
              i &&
              typeof i.id === "string" &&
              typeof i.title === "string" &&
              isCategory(i.category),
          )
          .slice(0, MAX_NOTIFICATION_HISTORY)
      : [];
    return {
      items,
      switches: readSwitches(data.switches, ALL_ON),
      desktop: readSwitches(data.desktop, DESKTOP_DEFAULT),
    };
  } catch {
    return fallback;
  }
}

function persist(
  items: NotificationItem[],
  switches: CategorySwitches,
  desktop: CategorySwitches,
): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ items, switches, desktop }));
  } catch {
    // Storage full or blocked: the centre keeps working for this session.
  }
}

/** True when the window is not focused (so a desktop notification is useful). */
export function windowInBackground(): boolean {
  try {
    return typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? !document.hasFocus()
      : false;
  } catch {
    return false;
  }
}

/** Send one native notification. Failures are swallowed: the history still holds the item. */
export function sendDesktopNotification(item: {
  title: string;
  body?: string;
  category: NotificationCategory;
  tone: ToastTone;
}): void {
  if (!isInTauri()) return;
  void invoke("notify", {
    args: {
      title: item.title,
      body: item.body ?? "",
      thread: item.category,
      severity: item.tone === "error" || item.tone === "warn" ? "warn" : "info",
    },
  }).catch(() => undefined);
}

const initial = loadCenterState();

function addItem(
  get: () => CenterState,
  set: (partial: Partial<CenterState>) => void,
  item: NotificationItem,
): void {
  const items = [item, ...get().items.filter((i) => i.id !== item.id)].slice(
    0,
    MAX_NOTIFICATION_HISTORY,
  );
  persist(items, get().switches, get().desktop);
  set({ items });
}

export const useNotificationCenter = create<CenterState>((set, get) => ({
  items: initial.items,
  switches: initial.switches,
  desktop: initial.desktop,
  record: (t) => {
    const category = isCategory(t.category) ? t.category : "system";
    if (!get().switches[category]) return;
    addItem(get, set, {
      id: t.id,
      tone: t.tone,
      title: t.title,
      body: t.body,
      category,
      ts: t.ts,
      read: false,
    });
    if (get().desktop[category] && windowInBackground()) {
      sendDesktopNotification({ title: t.title, body: t.body, category, tone: t.tone });
    }
  },
  notify: (entry) => {
    if (!get().switches[entry.category]) return;
    const ts = entry.ts ?? Date.now();
    addItem(get, set, {
      id: entry.id ?? `n-${ts}-${Math.random().toString(36).slice(2, 8)}`,
      tone: entry.tone,
      title: entry.title,
      body: entry.body,
      category: entry.category,
      ts,
      read: false,
    });
  },
  markAllRead: () => {
    const items = get().items.map((i) => (i.read ? i : { ...i, read: true }));
    persist(items, get().switches, get().desktop);
    set({ items });
  },
  clear: () => {
    persist([], get().switches, get().desktop);
    set({ items: [] });
  },
  setSwitch: (category, on) => {
    const switches = { ...get().switches, [category]: on };
    persist(get().items, switches, get().desktop);
    set({ switches });
  },
  setDesktop: (category, on) => {
    const desktop = { ...get().desktop, [category]: on };
    persist(get().items, get().switches, desktop);
    set({ desktop });
  },
}));

export function unreadCount(items: readonly NotificationItem[]): number {
  let n = 0;
  for (const i of items) if (!i.read) n += 1;
  return n;
}

/* Every toast the app raises lands in the centre (when its category is on). */
onToastPushed((t) => useNotificationCenter.getState().record(t));
