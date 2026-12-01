/**
 * Server side of the ALRT store.
 *
 * A rule saved in the pane is also written to the sidecar's `alerts.json`
 * through `/api/fn/ALRT`. The sidecar's background AlertEngine evaluates that
 * copy while showMe runs, so a rule can fire without the pane being open.
 *
 * Honesty rules:
 *  - The pane never claims a rule is armed unless the server said so
 *    (`armed` / `evaluator_status` in the ALRT response).
 *  - A rule whose threshold cannot be written as a server condition is
 *    reported as `client_only`, not silently dropped. Crossings are server
 *    evaluated (cross_above / cross_below).
 *  - Network or sidecar failures come back as `error` with the reason.
 */
import { runFunction } from "./functions";
import {
  alertCooldownMs,
  setAlertServerId,
  type AlertDirection,
  type AlertRow,
} from "./alerts";

export type EvaluatorStatus = "running" | "not_running" | "unknown";

export interface ServerAlertRow {
  id: string;
  condition: string;
  enabled: boolean;
  cooldown_seconds: number;
  last_fired: string | null;
}

/** One delivery channel as the server reports it. `configured` is false when a setting is missing. */
export interface ServerChannel {
  id: string;
  label: string;
  configured: boolean;
  note: string;
}

export interface ServerAlertList {
  evaluatorStatus: EvaluatorStatus;
  evaluatorNote: string | null;
  rows: ServerAlertRow[];
  /** Delivery channels; absent when the server did not report them. */
  channels?: ServerChannel[];
  /** ISO time of the last completed evaluation pass, or null when none has run. */
  lastTickAt?: string | null;
}

function channelFrom(raw: unknown): ServerChannel | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.id !== "string" || typeof c.label !== "string") return null;
  return {
    id: c.id,
    label: c.label,
    configured: c.configured === true,
    note: typeof c.note === "string" ? c.note : "",
  };
}

export type SyncResult =
  | { status: "armed"; serverId: string; evaluatorStatus: EvaluatorStatus }
  | { status: "client_only"; reason: string }
  | { status: "error"; reason: string };

/** A save must not hold the pane for the sidecar's 50 s read budget. */
export const SERVER_WRITE_TIMEOUT_MS = 15_000;

/**
 * Server `condition` operator per direction. Crossings use the server's
 * stateful `cross_above` / `cross_below`: the sidecar keeps the last observed
 * value per rule, so a crossing needs two passes, as it does in the pane.
 */
const SERVER_DIRECTION_OPS: Partial<Record<AlertDirection, string>> = {
  above: ">",
  below: "<",
  cross_up: "cross_above",
  cross_down: "cross_below",
};

/** Threshold as plain decimal text (the server grammar has no exponent form). */
export function formatServerThreshold(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (!/e/i.test(String(value))) return String(value);
  return value.toFixed(12).replace(/\.?0+$/, "");
}

/** Server condition text for a row, or null when the server cannot evaluate it. */
export function alertServerCondition(
  row: Pick<AlertRow, "symbol" | "field" | "direction" | "threshold">,
): string | null {
  const op = SERVER_DIRECTION_OPS[row.direction];
  if (!op) return null;
  const threshold = formatServerThreshold(row.threshold);
  if (!threshold) return null;
  return `${row.symbol.toUpperCase()}.${row.field} ${op} ${threshold}`;
}

function asEvaluator(value: unknown): EvaluatorStatus {
  return value === "running" || value === "not_running" ? value : "unknown";
}

function rowFrom(raw: unknown): ServerAlertRow | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.condition !== "string") return null;
  return {
    id: r.id,
    condition: r.condition,
    enabled: r.enabled !== false,
    cooldown_seconds: typeof r.cooldown_seconds === "number" ? r.cooldown_seconds : 300,
    last_fired: typeof r.last_fired === "string" && r.last_fired ? r.last_fired : null,
  };
}

/** The route answers refused input as 'input_error' or 'input_required'. */
function isRefusal(status: string | undefined): boolean {
  return status === "input_error" || status === "input_required";
}

/** Reads the server's stored rules and evaluator state. Throws on transport failure. */
export async function fetchServerAlerts(signal?: AbortSignal): Promise<ServerAlertList> {
  const res = await runFunction<Record<string, unknown>>("ALRT", {
    params: { action: "list" },
    signal,
  });
  const data = res.data && typeof res.data === "object" ? res.data : {};
  const rawRows = Array.isArray((data as { alerts?: unknown }).alerts)
    ? (data as { alerts: unknown[] }).alerts
    : [];
  const rawChannels = (data as { notification_channels?: unknown }).notification_channels;
  const lastTick = (data as { last_tick_at?: unknown }).last_tick_at;
  return {
    evaluatorStatus: asEvaluator((data as { evaluator_status?: unknown }).evaluator_status),
    evaluatorNote:
      typeof (data as { evaluator_note?: unknown }).evaluator_note === "string"
        ? (data as { evaluator_note: string }).evaluator_note
        : null,
    rows: rawRows.map(rowFrom).filter((r): r is ServerAlertRow => r !== null),
    channels: Array.isArray(rawChannels)
      ? rawChannels.map(channelFrom).filter((c): c is ServerChannel => c !== null)
      : undefined,
    lastTickAt: typeof lastTick === "string" && lastTick ? lastTick : null,
  };
}

/**
 * Writes one rule to the sidecar. `cooldown_minutes` is converted to the
 * server's `cooldown` in seconds here, the only place that unit change happens.
 */
export async function syncAlertToServer(row: AlertRow): Promise<SyncResult> {
  if (row.server_id) {
    return { status: "armed", serverId: row.server_id, evaluatorStatus: "unknown" };
  }
  const condition = alertServerCondition(row);
  if (condition === null) {
    return {
      status: "client_only",
      reason: "this threshold cannot be written as a server condition, so the rule is evaluated only while this pane is open",
    };
  }
  try {
    const res = await runFunction<Record<string, unknown>>("ALRT", {
      params: {
        action: "add",
        condition,
        cooldown: Math.round(alertCooldownMs(row) / 1000),
        ...(row.note ? { note: row.note } : {}),
      },
      timeoutMs: SERVER_WRITE_TIMEOUT_MS,
    });
    const data = res.data && typeof res.data === "object" ? res.data : {};
    const serverId = (data as { id?: unknown }).id;
    if (isRefusal(res.status) || typeof serverId !== "string") {
      const reason =
        (data as { reason?: unknown }).reason ??
        res.reason ??
        "the server refused the rule";
      return { status: "error", reason: String(reason) };
    }
    return {
      status: "armed",
      serverId,
      evaluatorStatus: asEvaluator(
        (data as { evaluator_status?: unknown }).evaluator_status,
      ),
    };
  } catch (err) {
    return { status: "error", reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Rows with a server write in flight. A second write for the same row (for
 *  example the save path and the one-time backfill racing) is skipped. */
const writesInFlight = new Set<string>();

/**
 * Writes one rule and stores its server id on the row. Returns null without
 * calling the server when a write for the same row is already in flight.
 */
export async function syncRuleOnce(row: AlertRow): Promise<SyncResult | null> {
  if (writesInFlight.has(row.id)) return null;
  writesInFlight.add(row.id);
  try {
    const sync = await syncAlertToServer(row);
    if (sync.status === "armed" && sync.serverId !== row.server_id) {
      await setAlertServerId(row.id, sync.serverId);
    }
    return sync;
  } finally {
    writesInFlight.delete(row.id);
  }
}

/** Mirrors the pane's on/off switch onto the server copy. */
export async function setServerAlertEnabled(
  serverId: string,
  enabled: boolean,
): Promise<boolean> {
  try {
    await runFunction("ALRT", {
      params: { action: "toggle", id: serverId, enabled: enabled ? "true" : "false" },
    });
    return true;
  } catch {
    return false;
  }
}

export async function removeServerAlert(serverId: string): Promise<boolean> {
  try {
    await runFunction("ALRT", { params: { action: "remove", id: serverId } });
    return true;
  } catch {
    return false;
  }
}

/**
 * Test fire on the server: the history row is flagged `test` and the server's
 * notifiers run. Returns whether the server accepted the request.
 */
export async function testFireServerAlert(serverId: string): Promise<boolean> {
  try {
    const res = await runFunction<Record<string, unknown>>("ALRT", {
      params: { action: "test", id: serverId },
    });
    return !isRefusal(res.status);
  } catch {
    return false;
  }
}
