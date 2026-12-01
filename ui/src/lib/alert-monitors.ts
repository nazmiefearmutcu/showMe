/**
 * Background monitors: the ALRT pane pushes the indicator rules (rows with their
 * own condition, e.g. BTC.RSI(1h) < 30) to PUT /api/alerts/monitors, so they fire
 * while the pane is closed. Price levels and cross alerts stay with the pane,
 * which checks them on live ticks while it is open. Syncing a price level too
 * would fire the same alert twice, once from each side.
 *
 * Nothing here decides a fire. The server evaluates and writes the fire log that
 * the notification centre already reads (alert-feed.ts).
 */
import { sidecarFetch } from "./sidecar";
import { alertCooldownMs, type AlertRow } from "./alerts";
import { DEFAULT_MONITOR_INTERVAL_SECONDS, parseAlertCondition } from "./alert-condition";

export interface MonitorRule {
  id: string;
  condition: string;
  interval_seconds: number;
  cooldown_seconds: number;
  active: boolean;
  note: string | null;
}

export interface MonitorSyncResult {
  synced: number;
  active: number;
  rejected: Array<{ id: string | null; reason: string }>;
  armed: boolean;
  evaluator: { running: boolean; interval_seconds: number | null; ticks: number };
  as_of: string;
}

/**
 * The server condition for an indicator row, or null when the pane keeps the row.
 * Only rows with their own parseable condition are server monitors. Price
 * levels, cross alerts and anything unparseable are never synced.
 */
export function monitorCondition(row: AlertRow): string | null {
  if (row.condition === undefined || row.condition.trim() === "") return null;
  const parsed = parseAlertCondition(row.condition);
  return parsed.ok ? row.condition.trim() : null;
}

/** True when the pane itself must keep checking this row (the server does not). */
export function isPaneOnly(row: AlertRow): boolean {
  return monitorCondition(row) === null;
}

/** Rules to sync: every indicator monitor, active or not, so a disabled rule stays disabled. */
export function monitorRules(rows: readonly AlertRow[]): MonitorRule[] {
  const out: MonitorRule[] = [];
  for (const row of rows) {
    const condition = monitorCondition(row);
    if (condition === null) continue;
    out.push({
      id: row.id,
      condition,
      interval_seconds: row.interval_seconds ?? DEFAULT_MONITOR_INTERVAL_SECONDS,
      cooldown_seconds: Math.round(alertCooldownMs(row) / 1000),
      active: row.active,
      note: row.note ?? null,
    });
  }
  return out;
}

/** Replaces the server's pane-owned rules with exactly these. Throws on a transport failure. */
export async function syncAlertMonitors(
  rules: readonly MonitorRule[],
): Promise<MonitorSyncResult> {
  return sidecarFetch<MonitorSyncResult>("/api/alerts/monitors", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules }),
  });
}
