/**
 * ORDQ — Order Queue & Kill Switch.
 *
 * One calm pane for the human side of automated trading:
 *  - Queue: bot, agent and workflow orders waiting for approval. Approve re-types the
 *    account label; reject needs a reason. Expiry is counted down.
 *  - Working orders: open orders on every selected account, with a per-order broker
 *    round-trip latency column and an inline two-step cancel.
 *  - Risk limits: the pre-trade gate settings. A blank limit is OFF.
 *  - Kill switch: stops enabled bots, rejects the queue, cancels open orders and
 *    optionally flattens live positions. Needs KILL plus each account label.
 *  - Event log: the safety events the sidecar recorded.
 *
 * Read data comes from the ORDQ snapshot (`useFunction`, live cadence owned by the
 * shared policy). Working orders poll the broker routes from this pane, because they
 * are per account. Every mutation calls the typed-confirmation sidecar routes.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { sidecarFetch } from "@/lib/sidecar";
import { formatMissing } from "@/lib/format";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";
import {
  KILL_CONFIRMATION,
  ORDER_TYPES,
  accountsFromCredentials,
  approveReady,
  describeEvent,
  formatCountdown,
  formatLatencyMs,
  labelFor,
  latencyFor,
  limitsToForm,
  killReady,
  parseLimitsForm,
  rejectReasonOk,
  secondsUntil,
  type AccountRef,
  type CredentialRecord,
  type LatencyRow,
  type LimitsForm,
  type LimitsFormErrors,
  type OrderTypeName,
  type QueueItem,
  type RiskLimitsPayload,
  type SafetyEvent,
} from "./ordq-model";
import "./ORDQ.css";

/** Working orders refresh on the pane's own timer (per-account broker reads, not ORDQ). */
const ORDQ_WORKING_REFRESH_MS = 10_000;
/** Countdown tick for pending approvals. Display only; no data is fetched on it. */
const COUNTDOWN_TICK_MS = 1_000;

type Tab = "queue" | "working" | "limits" | "kill" | "events";

interface OrdqSource {
  name: string;
  status: "ok" | "error" | string;
  detail?: string;
}

interface OrdqLatency {
  stats: Record<string, unknown>;
  recent: LatencyRow[];
  window_hours: number;
  basis: string;
}

interface OrdqPayload {
  as_of: string;
  queue: { pending: QueueItem[]; recent: QueueItem[]; pending_count: number } | null;
  risk_limits: RiskLimitsPayload | null;
  events: SafetyEvent[] | null;
  latency: OrdqLatency | null;
  sources: OrdqSource[];
  methodology?: string;
}

interface WorkingOrder {
  account: string;
  broker: string;
  order_id: string | null;
  symbol: string | null;
  side: string | null;
  quantity: number | null;
  price: number | null;
  type: string | null;
  status: string | null;
  created_at: string | null;
}

interface AccountOrders {
  status: "ok" | "error";
  error?: string;
  rows: WorkingOrder[];
  as_of: string;
}

/** Read-only kill-switch preview: what the switch would do right now (GET /api/trading/kill-switch/preview). */
interface KillPreviewAccount {
  account: string;
  paper: boolean;
  pending_orders: number;
  positions: number | null;
  will_close: number | null;
  error: string | null;
}

interface KillPreview {
  accounts: KillPreviewAccount[];
  positions_to_close: number | null;
  /** Store-wide count of enabled bots (the switch stops all of them); null when the bot store is unreadable. */
  bots_to_stop: number | null;
  bots_error: string | null;
  as_of: string;
}

interface KillAccountStep {
  step: string;
  status: string;
  detail?: string;
}

interface KillAccountResult {
  account: string;
  steps: KillAccountStep[];
}

interface KillResult {
  accounts: KillAccountResult[];
  started_at?: string;
  finished_at?: string;
  bots?: { stopped?: unknown[] };
}

const TABS: { id: Tab; label: string }[] = [
  { id: "queue", label: "Queue" },
  { id: "working", label: "Working orders" },
  { id: "limits", label: "Risk limits" },
  { id: "kill", label: "Kill switch" },
  { id: "events", label: "Event log" },
];

const EMPTY_FORM_ERRORS: LimitsFormErrors = {};

function utcClock(iso: string | null | undefined): string {
  if (!iso) return formatMissing;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return formatMissing;
  return new Date(t).toISOString().slice(11, 19);
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function textOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Normalises one `/api/broker/orders` row. Missing fields stay null. */
function toWorkingOrder(
  account: string,
  broker: string,
  raw: Record<string, unknown>,
): WorkingOrder {
  const id = raw.order_id ?? raw.id;
  return {
    account,
    broker,
    order_id: id == null ? null : String(id),
    symbol: textOrNull(raw.symbol),
    side: textOrNull(raw.side),
    quantity: numberOrNull(raw.quantity ?? raw.qty),
    price: numberOrNull(raw.price ?? raw.limit_price),
    type: textOrNull(raw.type ?? raw.order_type),
    status: textOrNull(raw.status),
    created_at: textOrNull(raw.created_at),
  };
}

function formatQty(n: number | null): string {
  if (n == null) return formatMissing;
  return Number.isInteger(n)
    ? String(n)
    : n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function formatPrice(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return formatMissing;
  if (n >= 1) return n.toFixed(2);
  // toPrecision switches to exponent notation below 1e-6; keep tiny prices readable.
  return n >= 1e-4 ? n.toPrecision(4) : n.toFixed(8).replace(/0+$/, "");
}

/** Reads the open orders of each named account. A failed account is named, never shown as empty. */
async function fetchAccountOrders(names: string[]): Promise<Record<string, AccountOrders>> {
  const results = await Promise.all(
    names.map(async (name): Promise<[string, AccountOrders]> => {
      const asOf = new Date().toISOString();
      try {
        const body = await sidecarFetch<{
          broker: string;
          rows: Record<string, unknown>[];
        }>(`/api/broker/orders?name=${encodeURIComponent(name)}&status=open&limit=100`);
        const broker = body.broker ?? name;
        return [
          name,
          {
            status: "ok",
            rows: (body.rows ?? []).map((r) => toWorkingOrder(name, broker, r)),
            as_of: asOf,
          },
        ];
      } catch (err) {
        return [
          name,
          {
            status: "error",
            error: err instanceof Error ? err.message : String(err),
            rows: [],
            as_of: asOf,
          },
        ];
      }
    }),
  );
  return Object.fromEntries(results);
}

export function ORDQPane({ code }: FunctionPaneProps) {
  const { state, data, error, refetch } = useFunction<OrdqPayload>({ code });
  const payload = data?.data;
  const queue = payload?.queue ?? null;
  const pending = useMemo(() => queue?.pending ?? [], [queue]);
  const recent = useMemo(() => queue?.recent ?? [], [queue]);
  const serverLimits = payload?.risk_limits ?? null;
  const latencyRows = useMemo<LatencyRow[]>(
    () => payload?.latency?.recent ?? [],
    [payload],
  );
  const sources = payload?.sources ?? [];
  const events = useMemo<SafetyEvent[]>(() => payload?.events ?? [], [payload]);
  const asOf = payload?.as_of ?? data?.fetched_at ?? null;

  const [tab, setTab] = useState<Tab>("queue");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [creds, setCreds] = useState<CredentialRecord[]>([]);
  const [credsError, setCredsError] = useState<string | null>(null);
  const accounts = useMemo<AccountRef[]>(() => accountsFromCredentials(creds), [creds]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);

  // Pending countdown ticks only while something is waiting.
  useEffect(() => {
    if (pending.length === 0) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), COUNTDOWN_TICK_MS);
    return () => window.clearInterval(timer);
  }, [pending.length]);

  // Accounts (labels for approve and kill) and working orders share one pane-owned timer:
  // the broker reads are per account, so they are not part of the ORDQ snapshot.
  const [working, setWorking] = useState<Record<string, AccountOrders>>({});
  useEffect(() => {
    let cancelled = false;
    async function tick() {
      let records: CredentialRecord[] = [];
      try {
        const body = await sidecarFetch<{ records: CredentialRecord[] }>(
          "/api/exchange/credentials",
        );
        records = body.records ?? [];
        if (!cancelled) {
          setCreds(records);
          setCredsError(null);
        }
      } catch (err) {
        if (!cancelled) setCredsError(err instanceof Error ? err.message : String(err));
      }
      const names = accountsFromCredentials(records).map((a) => a.name);
      const next = await fetchAccountOrders(names);
      if (!cancelled) setWorking(next);
    }
    void tick();
    const timer = window.setInterval(() => void tick(), ORDQ_WORKING_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const workingRows = useMemo(
    () => accounts.flatMap((a) => working[a.name]?.rows ?? []),
    [accounts, working],
  );
  const workingErrors = accounts.filter((a) => working[a.name]?.status === "error");
  const workingCount = workingRows.length;

  // ---- queue decisions (approve / reject) -----------------------------------
  const [decision, setDecision] = useState<{
    mode: "approve" | "reject";
    id: string;
  } | null>(null);
  const [typedLabel, setTypedLabel] = useState("");
  const [rejectText, setRejectText] = useState("");
  const [busy, setBusy] = useState(false);

  function openDecision(mode: "approve" | "reject", id: string) {
    setDecision({ mode, id });
    setTypedLabel("");
    setRejectText("");
    setActionError(null);
    setActionNote(null);
  }

  function closeDecision() {
    setDecision(null);
    setTypedLabel("");
    setRejectText("");
  }

  async function submitApprove(item: QueueItem) {
    const label = labelFor(item.broker, accounts);
    if (!approveReady(typedLabel, label)) return;
    setBusy(true);
    setActionError(null);
    try {
      await sidecarFetch(`/api/trading/queue/${encodeURIComponent(item.id)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation_token: typedLabel.trim() }),
      });
      setActionNote(
        `Approved ${item.side.toUpperCase()} ${item.quantity} ${item.symbol} on ${item.broker}.`,
      );
      closeDecision();
      refetch();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      refetch();
    } finally {
      setBusy(false);
    }
  }

  async function submitReject(item: QueueItem) {
    if (!rejectReasonOk(rejectText)) return;
    setBusy(true);
    setActionError(null);
    try {
      await sidecarFetch(`/api/trading/queue/${encodeURIComponent(item.id)}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: rejectText.trim() }),
      });
      setActionNote(`Rejected ${item.symbol} from ${item.broker}.`);
      closeDecision();
      refetch();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  // ---- inline cancel of a working order -------------------------------------
  const [cancelKey, setCancelKey] = useState<string | null>(null);

  async function cancelOrder(order: WorkingOrder) {
    if (!order.order_id) return;
    setBusy(true);
    setActionError(null);
    try {
      const body = await sidecarFetch<{ ok?: boolean }>(
        `/api/broker/orders/${encodeURIComponent(order.order_id)}?name=${encodeURIComponent(order.broker)}`,
        { method: "DELETE" },
      );
      setCancelKey(null);
      if (body.ok === false) {
        setActionError(
          `${order.broker} did not confirm the cancel of ${order.symbol ?? order.order_id}. It may already be filled; the list below shows what is still open.`,
        );
      } else {
        setActionNote(`Cancel accepted by ${order.broker} for ${order.symbol ?? order.order_id}.`);
      }
      setWorking(await fetchAccountOrders(accounts.map((x) => x.name)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  // ---- risk limits form ------------------------------------------------------
  const [form, setForm] = useState<LimitsForm | null>(null);
  const [limitsErrors, setLimitsErrors] = useState<LimitsFormErrors>(EMPTY_FORM_ERRORS);
  const [limitsNote, setLimitsNote] = useState<string | null>(null);
  const [limitsServerError, setLimitsServerError] = useState<string | null>(null);
  const lastLoaded = useRef<LimitsForm | null>(null);

  useEffect(() => {
    if (!serverLimits) return;
    const fresh = limitsToForm(serverLimits);
    setForm((cur) => {
      // Keep what the user is typing; take the server value when the form still matches the last load.
      if (cur === null || JSON.stringify(cur) === JSON.stringify(lastLoaded.current))
        return fresh;
      return cur;
    });
    lastLoaded.current = fresh;
  }, [serverLimits]);

  async function saveLimits() {
    if (!form) return;
    const parsed = parseLimitsForm(form);
    if (!parsed.ok) {
      setLimitsErrors(parsed.errors);
      setLimitsNote(null);
      return;
    }
    setBusy(true);
    setLimitsErrors(EMPTY_FORM_ERRORS);
    setLimitsServerError(null);
    try {
      const body = await sidecarFetch<{ limits: RiskLimitsPayload }>(
        "/api/trading/risk-limits",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(parsed.payload),
        },
      );
      const fresh = limitsToForm(body.limits);
      lastLoaded.current = fresh;
      setForm(fresh);
      setLimitsNote("Saved. Blank limits stay off.");
      refetch();
    } catch (err) {
      setLimitsNote(null);
      setLimitsServerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  // ---- kill switch -----------------------------------------------------------
  const [killSelected, setKillSelected] = useState<Record<string, boolean>>({});
  const [killWord, setKillWord] = useState("");
  const [killLabels, setKillLabels] = useState<Record<string, string>>({});
  const [stopBots, setStopBots] = useState(true);
  const [flatten, setFlatten] = useState(false);
  const [killResult, setKillResult] = useState<KillResult | null>(null);
  const [killError, setKillError] = useState<string | null>(null);

  const killSelectedNames = accounts.filter((a) => killSelected[a.name]).map((a) => a.name);
  const killCheck = killReady(killSelectedNames, killWord, killLabels, accounts);
  // The preview counts what the switch would close before the KILL word can be typed.
  // It is read-only and runs only while the kill tab is open and the selection changes.
  const [killPreview, setKillPreview] = useState<KillPreview | null>(null);
  const [killPreviewState, setKillPreviewState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [killPreviewError, setKillPreviewError] = useState<string | null>(null);
  const [killPreviewNonce, setKillPreviewNonce] = useState(0);
  const killKey = JSON.stringify(killSelectedNames);
  const previewSettled = killPreviewState === "ready" || killPreviewState === "error";

  useEffect(() => {
    if (tab !== "kill") return undefined;
    const names = JSON.parse(killKey) as string[];
    if (names.length === 0) {
      setKillPreview(null);
      setKillPreviewError(null);
      setKillPreviewState("idle");
      return undefined;
    }
    let cancelled = false;
    setKillPreviewState("loading");
    const query = names.map((n) => "accounts=" + encodeURIComponent(n)).join("&");
    sidecarFetch<KillPreview>("/api/trading/kill-switch/preview?" + query)
      .then((body) => {
        if (cancelled) return;
        setKillPreview(body);
        setKillPreviewError(null);
        setKillPreviewState("ready");
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setKillPreview(null);
        setKillPreviewError(err instanceof Error ? err.message : String(err));
        setKillPreviewState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [tab, killKey, killPreviewNonce]);

  async function runKill() {
    if (!killCheck.ok) return;
    setBusy(true);
    setKillError(null);
    setKillResult(null);
    try {
      const body = await sidecarFetch<KillResult>("/api/trading/kill-switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accounts: killSelectedNames,
          confirmation: KILL_CONFIRMATION,
          account_labels: Object.fromEntries(
            killSelectedNames.map((n) => [n, (killLabels[n] ?? "").trim()]),
          ),
          flatten,
          stop_bots: stopBots,
        }),
      });
      setKillResult(body);
      setKillWord("");
      setKillLabels({});
      refetch();
      setKillPreviewNonce((n) => n + 1);
    } catch (err) {
      setKillError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  // ---- columns ---------------------------------------------------------------
  const pendingColumns: DataGridColumn<QueueItem>[] = [
    { key: "created", header: "Queued", width: 84, render: (r) => utcClock(r.created_at) },
    { key: "broker", header: "Account", render: (r) => r.broker },
    { key: "origin", header: "Origin", width: 90, render: (r) => r.origin },
    { key: "symbol", header: "Symbol", width: 90, render: (r) => r.symbol },
    { key: "side", header: "Side", width: 60, render: (r) => r.side.toUpperCase() },
    {
      key: "qty",
      header: "Qty",
      align: "right",
      numeric: true,
      width: 80,
      render: (r) => formatQty(r.quantity),
    },
    { key: "type", header: "Type", width: 90, render: (r) => r.order_type },
    {
      key: "ref",
      header: "Reference",
      align: "right",
      numeric: true,
      width: 100,
      render: (r) => formatPrice(r.reference_price),
    },
    {
      key: "expires",
      header: "Expires",
      align: "right",
      numeric: true,
      width: 90,
      render: (r) => formatCountdown(secondsUntil(r.expires_at, nowMs)),
    },
  ];

  const recentColumns: DataGridColumn<QueueItem>[] = [
    { key: "decided", header: "Decided", width: 84, render: (r) => utcClock(r.decided_at) },
    { key: "broker", header: "Account", render: (r) => r.broker },
    { key: "symbol", header: "Symbol", width: 90, render: (r) => r.symbol },
    { key: "side", header: "Side", width: 60, render: (r) => r.side.toUpperCase() },
    {
      key: "qty",
      header: "Qty",
      align: "right",
      numeric: true,
      width: 80,
      render: (r) => formatQty(r.quantity),
    },
    { key: "status", header: "Status", width: 100, render: (r) => r.status },
    {
      key: "reason",
      header: "Reason / order",
      render: (r) => r.decision_reason ?? r.order_id ?? formatMissing,
    },
  ];

  const workingColumns: DataGridColumn<WorkingOrder>[] = [
    { key: "account", header: "Account", render: (r) => r.account },
    {
      key: "symbol",
      header: "Symbol",
      width: 90,
      render: (r) => r.symbol ?? formatMissing,
    },
    {
      key: "side",
      header: "Side",
      width: 60,
      render: (r) => (r.side ?? formatMissing).toUpperCase(),
    },
    {
      key: "qty",
      header: "Qty",
      align: "right",
      numeric: true,
      width: 80,
      render: (r) => formatQty(r.quantity),
    },
    {
      key: "price",
      header: "Price",
      align: "right",
      numeric: true,
      width: 100,
      render: (r) => formatPrice(r.price),
    },
    { key: "type", header: "Type", width: 90, render: (r) => r.type ?? formatMissing },
    {
      key: "status",
      header: "Status",
      width: 100,
      render: (r) => r.status ?? formatMissing,
    },
    {
      key: "latency",
      header: "Round-trip",
      align: "right",
      numeric: true,
      width: 100,
      render: (r) => formatLatencyMs(latencyFor(r, latencyRows)),
    },
    {
      key: "cancel",
      header: "",
      width: 180,
      render: (r) => {
        const key = `${r.broker}|${r.order_id ?? ""}`;
        if (cancelKey !== key) {
          return (
            <button
              type="button"
              className="btn"
              onClick={() => setCancelKey(key)}
              disabled={busy || !r.order_id}
              aria-label={`Cancel ${r.symbol ?? "order"} on ${r.broker}`}
            >
              Cancel
            </button>
          );
        }
        return (
          <span className="ordq-row-actions">
            <button
              type="button"
              className="btn ordq-btn-danger"
              onClick={() => void cancelOrder(r)}
              disabled={busy}
            >
              Confirm cancel
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setCancelKey(null)}
              disabled={busy}
            >
              Keep
            </button>
          </span>
        );
      },
    },
  ];

  const eventColumns: DataGridColumn<SafetyEvent>[] = [
    {
      key: "ts",
      header: "Time (UTC)",
      width: 150,
      render: (r) => r.ts.replace("T", " ").slice(0, 19),
    },
    { key: "kind", header: "Event", width: 140, render: (r) => r.kind },
    { key: "detail", header: "Detail", render: (r) => describeEvent(r) },
  ];

  const killRows = killResult?.accounts ?? [];

  const pendingCount = queue?.pending_count ?? 0;
  const subtitle = [
    `${pendingCount} pending`,
    `${workingCount} working`,
    accounts.length > 0
      ? `${accounts.length} account${accounts.length === 1 ? "" : "s"}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const limitsUnreadable = state === "ok" && payload != null && serverLimits == null;

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Order queue & kill switch"
        subtitle={subtitle}
        trailing={
          <FunctionControlGroup>
            <Pill tone={pendingCount > 0 ? "warn" : "muted"} variant="soft" withDot={false}>
              {pendingCount} pending
            </Pill>
            <Pill tone="accent" variant="soft" withDot={false}>
              {asOf ? `As of ${utcClock(asOf)} UTC` : "As of —"}
            </Pill>
            <LoadStatePill state={state} />
          </FunctionControlGroup>
        }
      />
      <div className="ordq-tabbar">
        <Tabs
          variant="segmented"
          ariaLabel="Order queue sections"
          items={TABS.map((t) => ({
            id: t.id,
            label: t.label,
            badge:
              t.id === "queue"
                ? pendingCount
                : t.id === "working"
                  ? workingCount
                  : undefined,
          }))}
          active={tab}
          onChange={(id) => setTab(id as Tab)}
        />
      </div>
      <PaneBody>
        {(state === "loading" || state === "idle") && !payload ? (
          <div role="status" aria-live="polite" aria-busy="true" className="ordq-muted">
            Loading the queue, limits and events…
          </div>
        ) : state === "error" && !payload ? (
          <Empty
            title="Order queue unavailable"
            body={
              error instanceof Error
                ? error.message
                : "The ORDQ snapshot could not be read."
            }
            icon="!"
            action={
              <button type="button" className="btn" onClick={refetch}>
                Retry
              </button>
            }
          />
        ) : (
          <>
            {actionNote && (
              <div role="status" className="ordq-note ordq-note--ok">
                {actionNote}
              </div>
            )}
            {actionError && (
              <div role="alert" className="ordq-note ordq-note--error">
                {actionError}
              </div>
            )}

            {tab === "queue" && (
              <section aria-label="Pending approvals" className="ordq-section">
                <p className="ordq-muted ordq-lede">
                  Bot, agent and workflow orders wait here until a person approves or
                  rejects them. Approve re-types the account label and re-checks the live
                  price. Items expire after their window.
                </p>
                {!payload || !queue ? (
                  <p className="ordq-muted">
                    The queue is unreadable. See the sources in the footer.
                  </p>
                ) : (
                  <DataGrid<QueueItem>
                    columns={pendingColumns}
                    rows={pending}
                    rowKey={(r) => r.id}
                    ariaLabel="Pending approvals"
                    rowActionsHeader="Decision"
                    rowActions={[
                      {
                        label: "Approve",
                        ariaLabel: (r) => `Approve ${r.side} ${r.symbol} on ${r.broker}`,
                        // Opens the DecisionPanel: approval still needs the typed account label.
                        onClick: (r) => openDecision("approve", r.id),
                        disabled: (r) => busy || !labelFor(r.broker, accounts),
                      },
                      {
                        label: "Reject",
                        ariaLabel: (r) => `Reject ${r.side} ${r.symbol} on ${r.broker}`,
                        onClick: (r) => openDecision("reject", r.id),
                        disabled: busy,
                      },
                    ]}
                    empty={
                      <Empty
                        title="Nothing waiting"
                        body="Automated orders appear here when queued automated orders is on in Risk limits."
                      />
                    }
                  />
                )}
                {decision && (
                  <DecisionPanel
                    decision={decision}
                    item={pending.find((p) => p.id === decision.id) ?? null}
                    accounts={accounts}
                    typedLabel={typedLabel}
                    onTypedLabel={setTypedLabel}
                    rejectText={rejectText}
                    onRejectText={setRejectText}
                    busy={busy}
                    onApprove={(item) => void submitApprove(item)}
                    onReject={(item) => void submitReject(item)}
                    onCancel={closeDecision}
                  />
                )}
                <h3 className="ordq-subhead">Recent decisions</h3>
                <DataGrid<QueueItem>
                  columns={recentColumns}
                  rows={recent}
                  rowKey={(r) => r.id}
                  ariaLabel="Recent approval decisions"
                  density="compact"
                  empty={
                    <Empty
                      title="No decisions yet"
                      body="Approved, rejected, expired and failed items are listed here."
                    />
                  }
                />
              </section>
            )}

            {tab === "working" && (
              <section aria-label="Working orders" className="ordq-section">
                <p className="ordq-muted ordq-lede">
                  Open orders read from each selected account every 10 seconds. Round-trip
                  latency is the broker call only (sent to acknowledged), kept in memory
                  since this app started. A dash means no sample.
                </p>
                {credsError && (
                  <p className="ordq-note ordq-note--error" role="alert">
                    Live accounts could not be listed, so their open orders are not shown: {credsError}
                  </p>
                )}
                {workingErrors.length > 0 && (
                  <ul className="ordq-errors" aria-label="Accounts that could not be read">
                    {workingErrors.map((a) => (
                      <li key={a.name}>
                        {a.name}: {working[a.name]?.error ?? "unavailable"}
                      </li>
                    ))}
                  </ul>
                )}
                <DataGrid<WorkingOrder>
                  columns={workingColumns}
                  rows={workingRows}
                  rowKey={(r) =>
                    `${r.broker}|${r.order_id ?? r.created_at ?? r.symbol ?? ""}`
                  }
                  ariaLabel="Working orders"
                  empty={
                    <Empty
                      title="No open orders"
                      body="Every selected account reports no working orders."
                    />
                  }
                />
              </section>
            )}

            {tab === "limits" && (
              <section aria-label="Pre-trade risk limits" className="ordq-section">
                {limitsUnreadable ? (
                  <Empty
                    title="Risk limits unreadable"
                    body="The saved limits file cannot be read, so every new order is blocked. Save the limits below to replace it."
                  />
                ) : null}
                {form ? (
                  <LimitsEditor
                    form={form}
                    onChange={(next) => {
                      setForm(next);
                      setLimitsNote(null);
                    }}
                    errors={limitsErrors}
                    busy={busy}
                    onSave={() => void saveLimits()}
                    note={limitsNote}
                    serverError={limitsServerError}
                  />
                ) : (
                  <p className="ordq-muted">Risk limits are not available yet.</p>
                )}
              </section>
            )}

            {tab === "kill" && (
              <section aria-label="Kill switch" className="ordq-section">
                <p className="ordq-muted ordq-lede">
                  Stops every enabled bot on all accounts, rejects the pending queue and cancels
                  open orders on the accounts you select and, if you choose, flattens their
                  live positions with market orders. Paper accounts are never flattened. Each
                  step is reported per account.
                </p>
                <fieldset className="ordq-fieldset" aria-label="Accounts to act on">
                  <legend>Accounts</legend>
                  {accounts.map((a) => (
                    <label key={a.name} className="ordq-check">
                      <input
                        type="checkbox"
                        checked={!!killSelected[a.name]}
                        onChange={(e) =>
                          setKillSelected((cur) => ({ ...cur, [a.name]: e.target.checked }))
                        }
                      />
                      <span>
                        {a.name}
                        {a.kind === "paper" ? " (paper)" : ""}
                      </span>
                    </label>
                  ))}
                  {credsError && (
                    <p className="ordq-note ordq-note--error">
                      Accounts unreadable: {credsError}
                    </p>
                  )}
                  {accounts.length === 1 && (
                    <p className="ordq-muted">
                      No live accounts are connected. Only the paper account can be
                      selected.
                    </p>
                  )}
                </fieldset>
                <div className="ordq-options">
                  <label className="ordq-check">
                    <input
                      type="checkbox"
                      checked={stopBots}
                      onChange={(e) => setStopBots(e.target.checked)}
                    />
                    <span>Stop every enabled bot (all accounts)</span>
                  </label>
                  <label className="ordq-check">
                    <input
                      type="checkbox"
                      checked={flatten}
                      onChange={(e) => setFlatten(e.target.checked)}
                    />
                    <span>Flatten live positions with market orders</span>
                  </label>
                </div>
                {flatten && (
                  <p className="ordq-note ordq-note--warn" role="note">
                    Flatten sends market orders to close every open position on the selected
                    live accounts.
                  </p>
                )}
                {killSelectedNames.length > 0 && (
                  <div className="ordq-kill-confirm">
                    <label className="ordq-field">
                      <span>Type {KILL_CONFIRMATION} to enable the kill switch</span>
                      <input
                        className="ordq-input"
                        value={killWord}
                        onChange={(e) => setKillWord(e.target.value)}
                        autoComplete="off"
                        disabled={!previewSettled}
                        aria-label={`Type ${KILL_CONFIRMATION} to confirm`}
                      />
                    </label>
                    {killSelectedNames.map((name) => {
                      const label = labelFor(name, accounts);
                      return (
                        <label key={name} className="ordq-field">
                          <span>
                            Type the label of {name}: <strong>{label ?? "unknown"}</strong>
                          </span>
                          <input
                            className="ordq-input"
                            value={killLabels[name] ?? ""}
                            onChange={(e) =>
                              setKillLabels((cur) => ({ ...cur, [name]: e.target.value }))
                            }
                            autoComplete="off"
                            disabled={!label}
                            aria-label={`Label for ${name}`}
                          />
                        </label>
                      );
                    })}
                    <div className="ordq-kill-preview" role="status" aria-live="polite" aria-label="Kill switch preview">
                      {killPreviewState === "loading" && (
                        <p className="ordq-muted">Counting open positions and enabled bots before you confirm.</p>
                      )}
                      {killPreviewState === "error" && (
                        <p className="ordq-note ordq-note--warn">
                          Preview unavailable ({killPreviewError}). Position counts are unknown; the kill switch still runs when confirmed.
                        </p>
                      )}
                      {killPreviewState === "ready" && killPreview && (
                        <>
                          <p>
                            {flatten ? (
                              <>
                                <strong>{killPreview.positions_to_close ?? "Unknown"}</strong> open position(s) will be closed at market.
                              </>
                            ) : (
                              <>Open positions are left as they are (flatten is off).</>
                            )}{" "}
                            {stopBots ? (
                              <>
                                {killPreview.bots_to_stop == null
                                  ? "The enabled bots cannot be counted (bot store unreadable)."
                                  : `${killPreview.bots_to_stop} enabled bot(s) will be stopped.`}
                              </>
                            ) : (
                              <>Bots keep running (stop bots is off).</>
                            )}{" "}
                            {killPreview.accounts.reduce((n, a) => n + a.pending_orders, 0)} queued order(s) will be rejected.
                          </p>
                          <ul className="ordq-muted" aria-label="Kill switch counts per account">
                            {killPreview.accounts.map((a) => (
                              <li key={a.account}>
                                {a.account}:{" "}
                                {a.error
                                  ? `positions unknown (${a.error})`
                                  : a.paper
                                    ? `paper account, ${a.positions ?? 0} position(s) never flattened`
                                    : `${a.positions ?? 0} open position(s)`}
                              </li>
                            ))}
                          </ul>
                          {killPreview.bots_error && (
                            <p className="ordq-note ordq-note--warn">Bot store unreadable: {killPreview.bots_error}</p>
                          )}
                        </>
                      )}
                    </div>
                    {!killCheck.ok && <p className="ordq-muted">{killCheck.reason}</p>}
                    <button
                      type="button"
                      className="btn ordq-btn-danger"
                      onClick={() => void runKill()}
                      disabled={busy || !killCheck.ok || !previewSettled}
                    >
                      Run kill switch on {killSelectedNames.length} account
                      {killSelectedNames.length === 1 ? "" : "s"}
                    </button>
                  </div>
                )}
                {killError && (
                  <p role="alert" className="ordq-note ordq-note--error">
                    {killError}
                  </p>
                )}
                {killResult && (
                  <div className="ordq-kill-result" aria-label="Kill switch result">
                    <h3 className="ordq-subhead">
                      Result · stopped bots: {killResult.bots?.stopped?.length ?? 0}
                    </h3>
                    <DataGrid<{
                      account: string;
                      step: string;
                      status: string;
                      detail: string;
                    }>
                      columns={[
                        { key: "account", header: "Account", render: (r) => r.account },
                        { key: "step", header: "Step", render: (r) => r.step },
                        { key: "status", header: "Status", render: (r) => r.status },
                        { key: "detail", header: "Detail", render: (r) => r.detail },
                      ]}
                      rows={killRows.flatMap((a) =>
                        a.steps.map((s) => ({
                          account: a.account,
                          step: s.step,
                          status: s.status,
                          detail: s.detail ?? "",
                        })),
                      )}
                      rowKey={(r) => `${r.account}|${r.step}`}
                      ariaLabel="Kill switch steps per account"
                      density="compact"
                    />
                  </div>
                )}
              </section>
            )}

            {tab === "events" && (
              <section aria-label="Safety event log" className="ordq-section">
                {payload != null && payload.events == null ? (
                  <p className="ordq-note ordq-note--error" role="alert">
                    The safety event log cannot be read. See the sources in the footer.
                  </p>
                ) : (
                  <DataGrid<SafetyEvent>
                    columns={eventColumns}
                    rows={events}
                    rowKey={(r, i) => `${r.ts}|${r.kind}|${i}`}
                    ariaLabel="Safety events"
                    density="compact"
                    empty={
                      <Empty
                        title="No safety events"
                        body="Risk rejections, queue decisions and kill switch runs are logged here."
                      />
                    }
                  />
                )}
              </section>
            )}
          </>
        )}
      </PaneBody>
      <PaneFooter>
        <StatusSection label="queue" value={pendingCount} />
        <StatusDivider />
        <StatusSection label="working" value={workingCount} />
        <StatusDivider />
        <StatusSection
          label="sources"
          value={
            sources.length === 0
              ? formatMissing
              : sources.map((s) => `${s.name}:${s.status}`).join(" · ")
          }
          tone={sources.some((s) => s.status !== "ok") ? "negative" : "muted"}
        />
        <StatusDivider />
        <StatusSection
          label="as of"
          value={asOf ? `${utcClock(asOf)} UTC` : formatMissing}
        />
      </PaneFooter>
    </Pane>
  );
}

function DecisionPanel({
  decision,
  item,
  accounts,
  typedLabel,
  onTypedLabel,
  rejectText,
  onRejectText,
  busy,
  onApprove,
  onReject,
  onCancel,
}: {
  decision: { mode: "approve" | "reject"; id: string };
  item: QueueItem | null;
  accounts: AccountRef[];
  typedLabel: string;
  onTypedLabel: (v: string) => void;
  rejectText: string;
  onRejectText: (v: string) => void;
  busy: boolean;
  onApprove: (item: QueueItem) => void;
  onReject: (item: QueueItem) => void;
  onCancel: () => void;
}) {
  if (!item) {
    return (
      <p className="ordq-note ordq-note--warn" role="status">
        That item is no longer pending. It may have expired or been decided elsewhere.
      </p>
    );
  }
  const label = labelFor(item.broker, accounts);
  const summary = `${item.side.toUpperCase()} ${formatQty(item.quantity)} ${item.symbol} on ${item.broker} (${item.origin})`;
  if (decision.mode === "approve") {
    const ready = approveReady(typedLabel, label);
    return (
      <div className="ordq-decision" role="group" aria-label="Approve order">
        <p>
          Approve {summary}. This sends the order to the broker. Type the account label
          {label ? (
            <>
              {" "}
              <strong>{label}</strong>
            </>
          ) : (
            " (unknown: reconnect the credential)"
          )}{" "}
          to confirm.
        </p>
        <label className="ordq-field">
          <span>Account label</span>
          <input
            className="ordq-input"
            value={typedLabel}
            onChange={(e) => onTypedLabel(e.target.value)}
            autoComplete="off"
            aria-label="Account label to confirm approval"
          />
        </label>
        <div className="ordq-row-actions">
          <button
            type="button"
            className="btn ordq-btn-approve"
            disabled={busy || !ready}
            onClick={() => onApprove(item)}
          >
            Approve and send
          </button>
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
    );
  }
  const ready = rejectReasonOk(rejectText);
  return (
    <div className="ordq-decision" role="group" aria-label="Reject order">
      <p>Reject {summary}. Give a reason of at least 3 characters.</p>
      <label className="ordq-field">
        <span>Reason</span>
        <input
          className="ordq-input"
          value={rejectText}
          onChange={(e) => onRejectText(e.target.value)}
          aria-label="Reason for rejecting"
        />
      </label>
      <div className="ordq-row-actions">
        <button
          type="button"
          className="btn ordq-btn-danger"
          disabled={busy || !ready}
          onClick={() => onReject(item)}
        >
          Reject order
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function LimitsEditor({
  form,
  onChange,
  errors,
  busy,
  onSave,
  note,
  serverError,
}: {
  serverError: string | null;
  form: LimitsForm;
  onChange: (next: LimitsForm) => void;
  errors: LimitsFormErrors;
  busy: boolean;
  onSave: () => void;
  note: string | null;
}) {
  const set = <K extends keyof LimitsForm>(key: K, value: LimitsForm[K]) =>
    onChange({ ...form, [key]: value });
  const numberField = (
    key: "max_order_notional" | "max_position_notional" | "max_daily_loss",
    label: string,
    hint: string,
  ) => (
    <label className="ordq-field">
      <span>{label}</span>
      <input
        className="ordq-input ordq-num"
        inputMode="decimal"
        value={form[key]}
        placeholder="off"
        onChange={(e) => set(key, e.target.value)}
        aria-invalid={errors[key] ? true : undefined}
        aria-describedby={`${key}-hint`}
      />
      <small id={`${key}-hint`} className="ordq-muted">
        {errors[key] ?? hint}
      </small>
    </label>
  );
  const typeLabel: Record<OrderTypeName, string> = {
    market: "Market",
    limit: "Limit",
    stop: "Stop",
    stop_limit: "Stop limit",
  };
  return (
    <form
      className="ordq-limits"
      aria-label="Pre-trade risk limits form"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      <p className="ordq-muted ordq-lede">
        Checked on every order before it leaves the app, including bots and workflows. A
        blank limit is off. An unreadable limits file blocks new orders.
      </p>
      <div className="ordq-grid">
        {numberField(
          "max_order_notional",
          "Max order notional",
          "Largest single order value, in account currency.",
        )}
        {numberField(
          "max_position_notional",
          "Max position notional per symbol",
          "Largest held value in one symbol.",
        )}
        {numberField(
          "max_daily_loss",
          "Daily loss limit",
          "Stops new risk once the account is this far below its day-start equity.",
        )}
      </div>
      <label className="ordq-field">
        <span>Blocked symbols</span>
        <input
          className="ordq-input"
          value={form.blocked_symbols}
          placeholder="e.g. GME, AMC"
          onChange={(e) => set("blocked_symbols", e.target.value)}
          aria-invalid={errors.blocked_symbols ? true : undefined}
        />
        <small className="ordq-muted">
          Separate with commas or spaces. Orders in these symbols are rejected.
        </small>
      </label>
      <fieldset className="ordq-fieldset" aria-describedby="ordq-types-hint">
        <legend>Allowed order types</legend>
        {ORDER_TYPES.map((t) => (
          <label key={t} className="ordq-check">
            <input
              type="checkbox"
              checked={form.order_types[t]}
              onChange={(e) =>
                set("order_types", { ...form.order_types, [t]: e.target.checked })
              }
            />
            <span>{typeLabel[t]}</span>
          </label>
        ))}
        <small id="ordq-types-hint" className="ordq-muted">
          {errors.order_types ?? "All four ticked means every type is allowed."}
        </small>
      </fieldset>
      <fieldset className="ordq-fieldset">
        <legend>Approval queue</legend>
        <label className="ordq-check">
          <input
            type="checkbox"
            checked={form.queue_automated_orders}
            onChange={(e) => set("queue_automated_orders", e.target.checked)}
          />
          <span>Queue automated orders for approval (bots, agents, workflows)</span>
        </label>
        <div className="ordq-grid">
          <label className="ordq-field">
            <span>Expiry (seconds)</span>
            <input
              className="ordq-input ordq-num"
              inputMode="numeric"
              value={form.queue_expiry_seconds}
              onChange={(e) => set("queue_expiry_seconds", e.target.value)}
              aria-invalid={errors.queue_expiry_seconds ? true : undefined}
            />
            <small className="ordq-muted">
              {errors.queue_expiry_seconds ?? "30 to 86400. Prices move, so items expire."}
            </small>
          </label>
          <label className="ordq-field">
            <span>Price tolerance at approval (%)</span>
            <input
              className="ordq-input ordq-num"
              inputMode="decimal"
              value={form.approval_price_tolerance_pct}
              onChange={(e) => set("approval_price_tolerance_pct", e.target.value)}
              aria-invalid={errors.approval_price_tolerance_pct ? true : undefined}
            />
            <small className="ordq-muted">
              {errors.approval_price_tolerance_pct ??
                "Approval is refused when the live price moved more than this."}
            </small>
          </label>
        </div>
      </fieldset>
      <div className="ordq-row-actions">
        <button type="submit" className="btn ordq-btn-approve" disabled={busy}>
          Save limits
        </button>
        {note && (
          <span role="status" className="ordq-muted">
            {note}
          </span>
        )}
      </div>
      {serverError && (
        <p className="ordq-note ordq-note--error" role="alert">
          {serverError}
        </p>
      )}
    </form>
  );
}

export default ORDQPane;
