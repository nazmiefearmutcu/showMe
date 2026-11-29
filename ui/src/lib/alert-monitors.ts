/**
 * Background monitors: the ALRT pane pushes the rules the server can check on
 * its own schedule (PUT /api/alerts/monitors), so a rule fires while the pane is
 * closed. Rules the server cannot express (cross_up / cross_down) stay with the
 * pane and are checked only while it is open; the pane says so on each row.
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
 * The server condition for a row, or null when only the pane can check it.
 * Indicator rows carry their own condition. Price, change and volume levels
 * above or below a threshold map to the quote grammar.
 */
export function monitorCondition(row: AlertRow): string | null {
  if (row.condition !== undefined && row.condition.trim() !== "") {
    const parsed = parseAlertCondition(row.condition);
    return parsed.ok ? row.condition.trim() : null;
  }
  if (row.direction !== "above" && row.direction !== "below") return null;
  const op = row.direction === "above" ? ">" : "<";
  const condition = `${row.symbol}.${row.field} ${op} ${row.threshold}`;
  return parseAlertCondition(condition).ok ? condition : null;
}

/** True when the pane itself must keep checking this row (the server cannot). */
export function isPaneOnly(row: AlertRow): boolean {
  return monitorCondition(row) === null;
}

/** Rules to sync: every row the server can check, active or not, so a disabled rule stays disabled. */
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
