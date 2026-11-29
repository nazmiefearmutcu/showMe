/**
 * Notification centre: a persistent history of toasts with an unread count,
 * plus per-category switches (alerts, fills, news monitors, system). The
 * toast queue stays transient; every toast that a category allows is also
 * kept here until the user clears it.
 */
import { create } from "zustand";
import { onToastPushed, type Toast, type ToastTone } from "./toast";

export const NOTIFICATION_CATEGORIES = ["alerts", "fills", "news", "system"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<NotificationCategory, string> = {
  alerts: "Price and indicator alerts",
  fills: "Order fills",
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

interface CenterState {
  items: NotificationItem[];
  switches: CategorySwitches;
  record: (t: Toast) => void;
  markAllRead: () => void;
  clear: () => void;
  setSwitch: (category: NotificationCategory, on: boolean) => void;
}

function isCategory(v: unknown): v is NotificationCategory {
  return (
    typeof v === "string" && (NOTIFICATION_CATEGORIES as readonly string[]).includes(v)
  );
}

/** Read the saved centre state. Anything malformed falls back to an empty centre. */
export function loadCenterState(): {
  items: NotificationItem[];
  switches: CategorySwitches;
} {
  try {
    const raw =
      typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    if (!raw) return { items: [], switches: { ...ALL_ON } };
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
    const sw = (data.switches ?? {}) as Record<string, unknown>;
    const switches = { ...ALL_ON };
    for (const c of NOTIFICATION_CATEGORIES)
      if (typeof sw[c] === "boolean") switches[c] = sw[c] as boolean;
    return { items, switches };
  } catch {
    return { items: [], switches: { ...ALL_ON } };
  }
}

function persist(items: NotificationItem[], switches: CategorySwitches): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ items, switches }));
  } catch {
    // Storage full or blocked: the centre keeps working for this session.
  }
}

const initial = loadCenterState();

export const useNotificationCenter = create<CenterState>((set, get) => ({
  items: initial.items,
  switches: initial.switches,
  record: (t) => {
    const category = isCategory(t.category) ? t.category : "system";
    if (!get().switches[category]) return;
    const item: NotificationItem = {
      id: t.id,
      tone: t.tone,
      title: t.title,
      body: t.body,
      category,
      ts: t.ts,
      read: false,
    };
    const items = [item, ...get().items.filter((i) => i.id !== t.id)].slice(
      0,
      MAX_NOTIFICATION_HISTORY,
    );
    persist(items, get().switches);
    set({ items });
  },
  markAllRead: () => {
    const items = get().items.map((i) => (i.read ? i : { ...i, read: true }));
    persist(items, get().switches);
    set({ items });
  },
  clear: () => {
    persist([], get().switches);
    set({ items: [] });
  },
  setSwitch: (category, on) => {
    const switches = { ...get().switches, [category]: on };
    persist(get().items, switches);
    set({ switches });
  },
}));

export function unreadCount(items: readonly NotificationItem[]): number {
  let n = 0;
  for (const i of items) if (!i.read) n += 1;
  return n;
}

/* Every toast the app raises lands in the centre (when its category is on). */
onToastPushed((t) => useNotificationCenter.getState().record(t));
