/**
 * Which server copy owns an alert rule, and who fires it.
 *
 * Two server paths exist and each rule uses exactly one:
 * - Indicator monitors (a parsed `condition` such as `BTC.RSI(1h) < 30`) are
 *   synced as monitors (lib/alert-monitors.ts) and checked by the backend on
 *   their own interval. They are never written as an ALRT server rule: their
 *   level/direction fields only describe the comparison, not a price alert.
 * - Price level and cross rules are written to the sidecar's ALRT store
 *   (lib/alerts-server.ts), which the background evaluator checks while
 *   showMe runs, also with the pane closed.
 *
 * A rule fires once: while its enabled server copy is being evaluated by a
 * running sidecar evaluator, the pane only shows the live status and leaves
 * the notification to the server. With no server copy, a disabled copy or an
 * evaluator that is not (known to be) running, the pane fires as before.
 */
import type { AlertRow } from "./alerts";
import { isPaneOnly } from "./alert-monitors";
import { alertServerCondition, type ServerAlertList } from "./alerts-server";

/** True when the rule belongs on the ALRT server store (a level or cross rule it can express). */
export function syncsToAlertServer(row: AlertRow): boolean {
  return isPaneOnly(row) && alertServerCondition(row) !== null;
}

/** True when the rule has no server copy at all: it watches only while the pane is open. */
export function isClientOnlyRule(row: AlertRow): boolean {
  return isPaneOnly(row) && alertServerCondition(row) === null;
}

/**
 * True when a running sidecar evaluator checks this rule's enabled server copy,
 * so the pane must not fire it a second time.
 */
export function serverFiresRule(row: AlertRow, list: ServerAlertList | null): boolean {
  if (!row.server_id || !list || list.evaluatorStatus !== "running") return false;
  return list.rows.some((s) => s.id === row.server_id && s.enabled);
}
