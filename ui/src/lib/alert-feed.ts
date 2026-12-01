/**
 * Alert feed: copies alerts that the background evaluator fired into the
 * notification centre. The backend writes each fire to its local log; this
 * poller asks for the fires newer than a stored cursor, so each fire lands in
 * the history once.
 *
 * The cursor starts at "now" the first time, so a new install does not flood
 * the bell with old fires. While the alerts category is switched off, the
 * cursor still advances so turning it back on does not replay the gap.
 */
import { sidecarFetch } from "./sidecar";
import {
  sendDesktopNotification,
  useNotificationCenter,
  windowInBackground,
} from "./notification-center";

export const ALERT_FEED_INTERVAL_MS = 30_000;
const CURSOR_KEY = "showme.alert-feed.cursor";
/* The ALRT pane evaluates the same rules while it is open and records its own
   fire. The backend fires the same crossing a moment later. Within this window
   the feed skips the backend copy so the user sees one entry and one banner. */
const CLIENT_FIRE_WINDOW_MS = 5 * 60_000;
const clientFires = new Map<string, number>();

/** The ALRT pane calls this when it fires an alert itself (live or manual test). */
export function noteClientAlertFire(alertId: string, at: number = Date.now()): void {
  clientFires.set(alertId, at);
}

function firedInPaneRecently(alertId: string | null | undefined, now: number): boolean {
  if (!alertId) return false;
  const at = clientFires.get(alertId);
  return at !== undefined && now - at < CLIENT_FIRE_WINDOW_MS;
}

export interface AlertFireRow {
  ts: string;
  alert_id?: string | null;
  condition?: string | null;
  context?: Record<string, unknown> | null;
  /** True for a fire the user asked for with "Test" (the backend flags it). */
  test?: boolean;
}

function readCursor(): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(CURSOR_KEY);
  } catch {
    return null;
  }
}

function writeCursor(value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(CURSOR_KEY, value);
  } catch {
    // Blocked storage: the feed still works, it may repeat fires after a reload.
  }
}

/**
 * Milliseconds for a backend timestamp. Python writes microseconds, which
 * some engines refuse, so the fraction is cut to milliseconds first.
 */
export function parseFireTs(raw: string, fallback: number): number {
  const trimmed = raw.replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : fallback;
}

function fireBody(row: AlertFireRow): string {
  const ctx = row.context ?? {};
  const parts = [ctx.symbol, ctx.field, ctx.op, ctx.value]
    .filter((p) => p !== undefined && p !== null && p !== "")
    .map(String);
  return parts.length > 0 ? parts.join(" ") : (row.condition ?? "");
}

/** Fetch fires newer than the cursor and record them. Resolves to the count recorded. */
export async function pollAlertFires(now: number = Date.now()): Promise<number> {
  const cursor = readCursor();
  if (!cursor) {
    writeCursor(new Date(now).toISOString());
    return 0;
  }
  const center = useNotificationCenter.getState();
  if (!center.switches.alerts) {
    writeCursor(new Date(now).toISOString());
    return 0;
  }
  let rows: AlertFireRow[] = [];
  try {
    const qs = new URLSearchParams({ since: cursor, limit: "50" });
    const payload = await sidecarFetch<{ fires?: unknown }>(
      `/api/alerts/fires?${qs.toString()}`,
    );
    rows = Array.isArray(payload.fires) ? (payload.fires as AlertFireRow[]) : [];
  } catch {
    return 0;
  }
  let recorded = 0;
  let newest = cursor;
  for (const row of rows) {
    if (!row || typeof row.ts !== "string") continue;
    if (firedInPaneRecently(row.alert_id, now)) {
      if (row.ts > newest) newest = row.ts;
      continue;
    }
    const ctx = (row.context ?? {}) as Record<string, unknown>;
    const symbol = typeof ctx.symbol === "string" ? ctx.symbol : (row.condition ?? "alert");
    const isTest = row.test === true || ctx.test === true;
    const title = `${isTest ? "Alert test" : "Alert"} · ${symbol}`;
    const body = fireBody(row);
    center.notify({
      id: `alert-fire-${row.ts}-${row.alert_id ?? ""}`,
      tone: "warn",
      title,
      body,
      category: "alerts",
      ts: parseFireTs(row.ts, now),
    });
    recorded += 1;
    if (center.desktop.alerts && windowInBackground()) {
      sendDesktopNotification({ title, body, category: "alerts", tone: "warn" });
    }
    if (row.ts > newest) newest = row.ts;
  }
  if (newest !== cursor) writeCursor(newest);
  return recorded;
}

/** Start the poll loop. Returns a stop function. Always on: no user action is needed. */
export function startAlertFeed(intervalMs: number = ALERT_FEED_INTERVAL_MS): () => void {
  let stopped = false;
  const tick = () => {
    if (!stopped) void pollAlertFires();
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
