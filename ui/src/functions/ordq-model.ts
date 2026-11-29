/**
 * ORDQ model — pure helpers for the Order Queue & Kill Switch pane.
 *
 * Nothing here talks to the network. The pane calls the sidecar; these helpers
 * decide what the typed confirmations accept, how the risk-limit form maps to the
 * API payload, and how a working order joins its broker round-trip latency.
 *
 * Honesty rules encoded here:
 *  - A blank risk limit means OFF (null), never zero.
 *  - An account whose label cannot be resolved cannot be approved or killed.
 *  - Latency is a broker round-trip only; a missing sample is null.
 */

/** Typed word the kill switch requires, in addition to each account label. */
export const KILL_CONFIRMATION = "KILL";
/** Broker name of the paper account; its label is the name itself. */
export const PAPER_ACCOUNT = "paper";
export const REJECT_REASON_MIN = 3;
export const ORDER_TYPES = ["market", "limit", "stop", "stop_limit"] as const;
export type OrderTypeName = (typeof ORDER_TYPES)[number];

/** One item of the approval queue as returned by `GET /api/trading/queue`. */
export interface QueueItem {
  id: string;
  created_at: string;
  expires_at: string;
  broker: string;
  origin: string;
  symbol: string;
  side: string;
  quantity: number;
  order_type: string;
  time_in_force: string;
  limit_price: number | null;
  stop_price: number | null;
  notes: string;
  reference_price: number | null;
  status: "pending" | "approving" | "approved" | "rejected" | "expired" | "failed";
  decided_at: string | null;
  decision_reason: string | null;
  order_id: string | null;
}

/** The risk-limit payload as returned by and sent to `/api/trading/risk-limits`. */
export interface RiskLimitsPayload {
  max_order_notional: number | null;
  max_position_notional: number | null;
  max_daily_loss: number | null;
  blocked_symbols: string[];
  allowed_order_types: string[] | null;
  queue_automated_orders: boolean;
  queue_expiry_seconds: number;
  approval_price_tolerance_pct: number;
}

/** Editable form state. Numeric fields are text so an empty box can mean OFF. */
export interface LimitsForm {
  max_order_notional: string;
  max_position_notional: string;
  max_daily_loss: string;
  blocked_symbols: string;
  order_types: Record<OrderTypeName, boolean>;
  queue_automated_orders: boolean;
  queue_expiry_seconds: string;
  approval_price_tolerance_pct: string;
}

export type LimitsFormErrors = Partial<Record<keyof LimitsForm, string>>;

/** One safety-event row from `ORDQ` (`events` list, newest first). */
export interface SafetyEvent {
  ts: string;
  kind: string;
  [key: string]: unknown;
}

/** One latency sample from `ORDQ` (`latency.recent`). */
export interface LatencyRow {
  ts: string;
  broker: string;
  symbol: string;
  origin: string;
  outcome: string;
  order_id: string | null;
  round_trip_ms: number | null;
}

/** A credential record as returned by `GET /api/exchange/credentials`. */
export interface CredentialRecord {
  /** The backend record id (CredentialRecord.to_dict emits `id`). */
  id?: string;
  /** Alias accepted for callers that already name it this way. */
  credential_id?: string;
  exchange_id: string;
  account_label: string;
}

/** A selectable account: the paper broker or a saved credential. */
export interface AccountRef {
  /** Broker name the backend routes use (`paper` or `{exchange_id}:{credential_id}`). */
  name: string;
  /** Account label the user must echo; null when it cannot be resolved. */
  label: string | null;
  kind: "paper" | "credential";
}

/** Paper first, then credentials sorted by name. Credentials with no label stay listed with label null. */
export function accountsFromCredentials(
  records: CredentialRecord[] | null | undefined,
): AccountRef[] {
  const out: AccountRef[] = [{ name: PAPER_ACCOUNT, label: PAPER_ACCOUNT, kind: "paper" }];
  // The backend names the id `id`; a record without one cannot be routed, so it is skipped
  // rather than listed as "exchange:undefined".
  const creds = (records ?? [])
    .flatMap((r) => {
      const id = r.id ?? r.credential_id;
      if (!id) return [];
      const label = (r.account_label ?? "").trim();
      return [
        {
          name: `${r.exchange_id}:${id}`,
          label: label.length > 0 ? label : null,
          kind: "credential" as const,
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return out.concat(creds);
}

/** The label a broker name must be confirmed with, or null when unknown. */
export function labelFor(brokerName: string, accounts: AccountRef[]): string | null {
  if (brokerName === PAPER_ACCOUNT) return PAPER_ACCOUNT;
  const hit = accounts.find((a) => a.name === brokerName);
  return hit?.label ?? null;
}

/** Approve is allowed only when the typed text equals the known label exactly. */
export function approveReady(typed: string, label: string | null): boolean {
  if (!label) return false;
  return typed.trim() === label;
}

export interface KillCheck {
  ok: boolean;
  reason: string | null;
}

/**
 * Kill switch gate: at least one account, the word KILL, and every selected
 * account's label typed exactly. Any unknown label blocks the whole run.
 */
export function killReady(
  selected: string[],
  typedWord: string,
  typedLabels: Record<string, string>,
  accounts: AccountRef[],
): KillCheck {
  if (selected.length === 0) return { ok: false, reason: "Select at least one account." };
  if (typedWord.trim() !== KILL_CONFIRMATION) {
    return { ok: false, reason: `Type ${KILL_CONFIRMATION} to enable the kill switch.` };
  }
  for (const name of selected) {
    const label = labelFor(name, accounts);
    if (!label)
      return {
        ok: false,
        reason: `${name}: label unknown; reconnect the credential first.`,
      };
    if ((typedLabels[name] ?? "").trim() !== label) {
      return { ok: false, reason: `Type the label of ${name} (${label}) to confirm it.` };
    }
  }
  return { ok: true, reason: null };
}

/** Reject needs a reason of at least REJECT_REASON_MIN characters. */
export function rejectReasonOk(reason: string): boolean {
  return reason.trim().length >= REJECT_REASON_MIN;
}

/** Blank -> null (OFF). Otherwise a finite number inside (min, max]. */
function parseOptionalPositive(
  text: string,
  max: number,
): { value: number | null; error?: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { value: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0 || n > max) {
    return {
      value: null,
      error: `Enter a number above 0 and at most ${max}, or leave blank to turn it off.`,
    };
  }
  return { value: n };
}

/** Split a free-text symbol list on commas or spaces; upper-case and de-duplicate. */
export function parseBlockedSymbols(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(/[\s,;]+/)) {
    const sym = raw.trim().toUpperCase();
    if (sym) seen.add(sym);
  }
  return [...seen];
}

export function limitsToForm(limits: RiskLimitsPayload): LimitsForm {
  const allTypes = limits.allowed_order_types == null;
  const selected = new Set(limits.allowed_order_types ?? []);
  return {
    max_order_notional:
      limits.max_order_notional == null ? "" : String(limits.max_order_notional),
    max_position_notional:
      limits.max_position_notional == null ? "" : String(limits.max_position_notional),
    max_daily_loss: limits.max_daily_loss == null ? "" : String(limits.max_daily_loss),
    blocked_symbols: limits.blocked_symbols.join(", "),
    order_types: {
      market: allTypes || selected.has("market"),
      limit: allTypes || selected.has("limit"),
      stop: allTypes || selected.has("stop"),
      stop_limit: allTypes || selected.has("stop_limit"),
    },
    queue_automated_orders: limits.queue_automated_orders,
    queue_expiry_seconds: String(limits.queue_expiry_seconds),
    approval_price_tolerance_pct: String(limits.approval_price_tolerance_pct),
  };
}

export type LimitsParse =
  { ok: true; payload: RiskLimitsPayload } | { ok: false; errors: LimitsFormErrors };

/**
 * Form -> payload. All four order types ticked sends null (every type allowed);
 * a subset is sent as a list; none ticked is an error, never an empty list.
 */
export function parseLimitsForm(form: LimitsForm): LimitsParse {
  const errors: LimitsFormErrors = {};
  const notional = parseOptionalPositive(form.max_order_notional, 1e12);
  if (notional.error) errors.max_order_notional = notional.error;
  const position = parseOptionalPositive(form.max_position_notional, 1e12);
  if (position.error) errors.max_position_notional = position.error;
  const loss = parseOptionalPositive(form.max_daily_loss, 1e12);
  if (loss.error) errors.max_daily_loss = loss.error;

  const expiryText = form.queue_expiry_seconds.trim();
  const expiry = Number(expiryText);
  if (!Number.isInteger(expiry) || expiry < 30 || expiry > 86400) {
    errors.queue_expiry_seconds = "Use a whole number of seconds from 30 to 86400.";
  }
  const tolText = form.approval_price_tolerance_pct.trim();
  const tol = Number(tolText);
  if (!Number.isFinite(tol) || tol <= 0 || tol > 50) {
    errors.approval_price_tolerance_pct = "Use a percentage above 0 and at most 50.";
  }

  const chosen = ORDER_TYPES.filter((t) => form.order_types[t]);
  let allowed: string[] | null = null;
  if (chosen.length === 0) {
    errors.order_types = "Tick at least one order type.";
  } else if (chosen.length < ORDER_TYPES.length) {
    allowed = [...chosen];
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    payload: {
      max_order_notional: notional.value,
      max_position_notional: position.value,
      max_daily_loss: loss.value,
      blocked_symbols: parseBlockedSymbols(form.blocked_symbols),
      allowed_order_types: allowed,
      queue_automated_orders: form.queue_automated_orders,
      queue_expiry_seconds: expiry,
      approval_price_tolerance_pct: tol,
    },
  };
}

/**
 * Latency for one working order: the sample with the same broker and order id.
 * Orders placed before this process started have no sample: null, not zero.
 */
export function latencyFor(
  order: { broker?: string | null; order_id?: string | null },
  rows: LatencyRow[],
): number | null {
  if (order.order_id == null || order.broker == null) return null;
  const id = String(order.order_id);
  const hit = rows.find((r) => r.broker === order.broker && r.order_id === id);
  if (!hit || hit.round_trip_ms == null || !Number.isFinite(hit.round_trip_ms)) return null;
  return hit.round_trip_ms;
}

/** Whole seconds until expiry from `nowMs`; null when the timestamp is unreadable. */
export function secondsUntil(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.floor((t - nowMs) / 1000);
}

export function formatCountdown(seconds: number | null): string {
  if (seconds == null) return "—";
  if (seconds <= 0) return "expired";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

export function formatLatencyMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

/** Short one-line description of an event: the fields besides ts and kind. */
export function describeEvent(row: SafetyEvent): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    if (key === "ts" || key === "kind" || value == null) continue;
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    parts.push(`${key}: ${text}`);
  }
  const joined = parts.join(" · ");
  return joined.length > 160 ? `${joined.slice(0, 157)}…` : joined;
}
