/**
 * Trade-desk home tiles: the approval queue, the kill switch and the working
 * orders list. They are thin views over the ORDQ routes and reuse their
 * typed-confirmation gates (ordq-model): an approve needs the account label,
 * a reject needs a reason, the kill switch needs KILL plus every selected
 * account's label. Nothing runs on render or on a timer; every write needs a
 * click and a typed confirmation.
 *
 * The data is read by one shared poller (trade-desk-store). Each read names
 * its source and as-of time. A failed read is shown as unavailable, never as
 * an empty queue or zero orders.
 */
import { useEffect, useMemo, useState } from "react";
import { Empty } from "@/design-system";
import { sidecarFetch } from "@/lib/sidecar";
import { formatMissing, formatPrice } from "@/lib/format";
import {
  KILL_CONFIRMATION,
  approveReady,
  formatCountdown,
  killReady,
  labelFor,
  rejectReasonOk,
  secondsUntil,
} from "@/functions/ordq-model";
import { TileFooter } from "./TileParts";
import {
  deskAsOf,
  killPreviewTotals,
  killStepLabel,
  pendingByExpiry,
  workingOrderKey,
  type KillPreviewCount,
  type WorkingOrder,
} from "./trade-desk-model";
import { previewKillAccount, refreshTradeDesk, useTradeDesk } from "./trade-desk-store";

const SOURCE_QUEUE = "trading safety queue (local)";
const SOURCE_ORDERS = "broker open orders (per account)";
/** Page size of the open-orders read; a full page may hide more orders. */
const ORDERS_PAGE = 100;

/** Ticks once a second while `active`, for countdown display only. Fetches nothing. */
function useNowTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function qtyText(n: number | null): string {
  if (n == null) return formatMissing;
  return Number.isInteger(n)
    ? String(n)
    : n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

// ---------------------------------------------------------------- approval queue

type Decision = { mode: "approve" | "reject"; id: string } | null;

export function ApprovalQueueTile() {
  const desk = useTradeDesk();
  const pending = useMemo(() => pendingByExpiry(desk.queue?.items ?? []), [desk.queue]);
  const now = useNowTick(pending.length > 0);
  const [decision, setDecision] = useState<Decision>(null);
  const [typed, setTyped] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const open = (mode: "approve" | "reject", id: string) => {
    setDecision({ mode, id });
    setTyped("");
    setReason("");
    setError(null);
    setNote(null);
  };
  const close = () => {
    setDecision(null);
    setTyped("");
    setReason("");
  };

  const item = decision ? (pending.find((p) => p.id === decision.id) ?? null) : null;
  const itemLabel = item ? labelFor(item.broker, desk.accounts) : null;

  async function approve() {
    if (!item || !approveReady(typed, itemLabel)) return;
    setBusy(true);
    setError(null);
    try {
      await sidecarFetch(`/api/trading/queue/${encodeURIComponent(item.id)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation_token: typed.trim() }),
      });
      setNote(
        `Approved ${item.side.toUpperCase()} ${qtyText(item.quantity)} ${item.symbol} on ${item.broker}.`,
      );
      close();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
      void refreshTradeDesk();
    }
  }

  async function reject() {
    if (!item || !rejectReasonOk(reason)) return;
    setBusy(true);
    setError(null);
    try {
      await sidecarFetch(`/api/trading/queue/${encodeURIComponent(item.id)}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reason.trim() }),
      });
      setNote(`Rejected ${item.symbol} from ${item.broker}.`);
      close();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
      void refreshTradeDesk();
    }
  }

  const queueError = desk.queue?.status === "error" ? (desk.queue.error ?? "error") : null;

  return (
    <div className="wgt" data-testid="widget-approval-queue">
      {desk.queue === null ? (
        <p className="wgt__muted">Loading the approval queue</p>
      ) : queueError ? (
        <Empty title="Approval queue unavailable" body={queueError} />
      ) : pending.length === 0 ? (
        <Empty
          title="Nothing waiting"
          body="Orders raised by bots or agents stop here and never send before you approve them."
        />
      ) : (
        <>
          <p className="wgt__caption">
            {pending.length} pending {pending.length === 1 ? "order" : "orders"}
          </p>
          <table className="wgt__table" data-testid="approval-queue-rows">
            <caption className="wgt__sr">Orders waiting for approval</caption>
            <thead>
              <tr>
                <th scope="col">Symbol</th>
                <th scope="col">Side</th>
                <th scope="col" className="wgt__num">
                  Qty
                </th>
                <th scope="col" className="wgt__num">
                  Expires
                </th>
                <th scope="col">
                  <span className="wgt__sr">Decision</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pending.map((r) => (
                <tr key={r.id}>
                  <td>
                    <span className="wgt__sym">{r.symbol}</span>
                    <div className="wgt__muted">{r.broker}</div>
                  </td>
                  <td>{r.side.toUpperCase()}</td>
                  <td className="wgt__num">{qtyText(r.quantity)}</td>
                  <td className="wgt__num">
                    {formatCountdown(secondsUntil(r.expires_at, now))}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="wgt__btn"
                      aria-label={`Approve ${r.symbol} from ${r.broker}`}
                      onClick={() => open("approve", r.id)}
                    >
                      Approve
                    </button>{" "}
                    <button
                      type="button"
                      className="wgt__btn"
                      aria-label={`Reject ${r.symbol} from ${r.broker}`}
                      onClick={() => open("reject", r.id)}
                    >
                      Reject
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {item && decision ? (
            <div
              className="wgt__editor"
              role="group"
              aria-label={`${decision.mode} ${item.symbol}`}
            >
              {decision.mode === "approve" ? (
                itemLabel ? (
                  <>
                    <label className="wgt__muted" htmlFor="desk-approve-label">
                      Type {itemLabel} to approve {item.side.toUpperCase()}{" "}
                      {qtyText(item.quantity)} {item.symbol}
                    </label>
                    <input
                      id="desk-approve-label"
                      className="wgt__input"
                      value={typed}
                      onChange={(e) => setTyped(e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="wgt__btn"
                      disabled={busy || !approveReady(typed, itemLabel)}
                      onClick={() => void approve()}
                    >
                      Confirm approve
                    </button>
                  </>
                ) : (
                  <p className="wgt__error">
                    The account label for {item.broker} is unknown. Reconnect the credential
                    first.
                  </p>
                )
              ) : (
                <>
                  <label className="wgt__muted" htmlFor="desk-reject-reason">
                    Reason for rejecting {item.symbol} (at least 3 characters)
                  </label>
                  <input
                    id="desk-reject-reason"
                    className="wgt__input"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={200}
                  />
                  <button
                    type="button"
                    className="wgt__btn"
                    disabled={busy || !rejectReasonOk(reason)}
                    onClick={() => void reject()}
                  >
                    Confirm reject
                  </button>
                </>
              )}
              <button type="button" className="wgt__btn" onClick={close} disabled={busy}>
                Cancel
              </button>
            </div>
          ) : null}
        </>
      )}
      {error ? (
        <p className="wgt__error" role="alert">
          {error}
        </p>
      ) : null}
      {note ? (
        <p className="wgt__muted" role="status">
          {note}
        </p>
      ) : null}
      <TileFooter
        source={SOURCE_QUEUE}
        asOf={deskAsOf(desk.queue?.as_of ?? null)}
        note="Automated orders never send before approval"
      />
    </div>
  );
}

// ---------------------------------------------------------------- kill switch

interface KillStep {
  step: string;
  status: string;
  detail?: string;
}
interface KillResultBody {
  accounts?: { account: string; steps?: KillStep[] }[];
}

export function KillSwitchTile() {
  const desk = useTradeDesk();
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [word, setWord] = useState("");
  const [stopBots, setStopBots] = useState(true);
  const [flatten, setFlatten] = useState(false);
  const [preview, setPreview] = useState<Record<string, KillPreviewCount | undefined>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<KillResultBody | null>(null);

  const names = desk.accounts.filter((a) => selected[a.name]).map((a) => a.name);
  const namesKey = names.join("|");
  const check = killReady(names, word, labels, desk.accounts);

  // Preview counts for the selected accounts. Read on selection, never on a timer.
  useEffect(() => {
    let cancelled = false;
    const list = namesKey ? namesKey.split("|") : [];
    for (const n of list) {
      setPreview((p) => ({ ...p, [n]: undefined }));
      void previewKillAccount(n).then((c) => {
        if (!cancelled) setPreview((p) => ({ ...p, [n]: c }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [namesKey]);

  const totals = killPreviewTotals(names, preview);

  async function run() {
    if (!check.ok) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const body = await sidecarFetch<KillResultBody>("/api/trading/kill-switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accounts: names,
          confirmation: KILL_CONFIRMATION,
          account_labels: Object.fromEntries(
            names.map((n) => [n, (labels[n] ?? "").trim()]),
          ),
          flatten,
          stop_bots: stopBots,
        }),
      });
      setResult(body);
      setWord("");
      setLabels({});
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
      void refreshTradeDesk();
    }
  }

  return (
    <div className="wgt" data-testid="widget-kill-switch">
      {desk.accountsError ? (
        <Empty title="Accounts unavailable" body={desk.accountsError} />
      ) : desk.accounts.length === 0 ? (
        <Empty title="No accounts loaded yet" body="The paper account is always listed." />
      ) : (
        <fieldset className="wgt__list">
          <legend className="wgt__caption">Accounts to stop</legend>
          {desk.accounts.map((a) => (
            <div key={a.name} className="wgt__row">
              <label>
                <input
                  type="checkbox"
                  checked={!!selected[a.name]}
                  onChange={(e) =>
                    setSelected((s) => ({ ...s, [a.name]: e.target.checked }))
                  }
                />{" "}
                <span className="wgt__sym">{a.name}</span>{" "}
                <span className="wgt__muted">
                  {a.kind === "paper" ? "paper" : "live credential"}
                </span>
              </label>
              {selected[a.name] ? (
                <input
                  className="wgt__input"
                  aria-label={`Type the label of ${a.name}`}
                  placeholder={a.label ?? "label unknown"}
                  value={labels[a.name] ?? ""}
                  onChange={(e) => setLabels((l) => ({ ...l, [a.name]: e.target.value }))}
                  autoComplete="off"
                  spellCheck={false}
                />
              ) : null}
            </div>
          ))}
        </fieldset>
      )}

      {names.length > 0 ? (
        <div className="wgt__editor" aria-label="Kill switch preview">
          <p className="wgt__muted" data-testid="kill-preview">
            {totals.accounts} {totals.accounts === 1 ? "account" : "accounts"}:{" "}
            {totals.orders == null
              ? "open orders unknown"
              : `${totals.orders} open orders to cancel`}
            ,{" "}
            {totals.positions == null
              ? "positions unknown"
              : flatten
                ? `${totals.positions} open positions to close`
                : `${totals.positions} open positions (kept unless closing is on)`}
          </p>
          <label className="wgt__muted">
            <input
              type="checkbox"
              checked={stopBots}
              onChange={(e) => setStopBots(e.target.checked)}
            />{" "}
            Stop enabled bots
          </label>{" "}
          <label className="wgt__muted">
            <input
              type="checkbox"
              checked={flatten}
              onChange={(e) => setFlatten(e.target.checked)}
            />{" "}
            Close open positions
          </label>
          <label className="wgt__muted" htmlFor="desk-kill-word">
            Type {KILL_CONFIRMATION} to enable the kill switch
          </label>
          <input
            id="desk-kill-word"
            className="wgt__input"
            value={word}
            onChange={(e) => setWord(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            className="wgt__btn"
            disabled={busy || !check.ok}
            onClick={() => void run()}
          >
            Run kill switch on {names.length} {names.length === 1 ? "account" : "accounts"}
          </button>
          {!check.ok && check.reason ? <p className="wgt__muted">{check.reason}</p> : null}
        </div>
      ) : null}

      {error ? (
        <p className="wgt__error" role="alert">
          {error}
        </p>
      ) : null}
      {result ? (
        <ul className="wgt__list" aria-label="Kill switch result">
          {(result.accounts ?? []).map((a) => (
            <li key={a.account}>
              <span className="wgt__sym">{a.account}</span>{" "}
              {(a.steps ?? [])
                .map((s) => `${killStepLabel(s.step)}: ${s.status}`)
                .join(" · ")}
            </li>
          ))}
        </ul>
      ) : null}
      <TileFooter
        source="broker adapters and bot store"
        asOf={deskAsOf(desk.as_of)}
        note="Runs only after typed confirmation, never automatically"
      />
    </div>
  );
}

// ---------------------------------------------------------------- working orders

export function WorkingOrdersTile() {
  const desk = useTradeDesk();
  const rows = useMemo<WorkingOrder[]>(
    () => desk.accounts.flatMap((a) => desk.orders[a.name]?.rows ?? []),
    [desk.accounts, desk.orders],
  );
  const failed = desk.accounts.filter((a) => desk.orders[a.name]?.status === "error");
  const truncatedAccounts = desk.accounts.filter((a) => desk.orders[a.name]?.truncated);
  const [cancelKey, setCancelKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function cancel(order: WorkingOrder) {
    if (!order.order_id) return;
    setBusy(true);
    setError(null);
    try {
      // The account name is the broker registry key the orders were read with.
      // order.broker is the adapter's display name (e.g. "ccxt:binance"), which
      // get_broker does not resolve for credential accounts.
      const body = await sidecarFetch<{ ok?: boolean }>(
        `/api/broker/orders/${encodeURIComponent(order.order_id)}?name=${encodeURIComponent(order.account)}`,
        { method: "DELETE" },
      );
      setCancelKey(null);
      if (body.ok === false) {
        setError(
          `${order.broker} did not confirm the cancel of ${order.symbol ?? order.order_id}. It may already be filled.`,
        );
      } else {
        setNote(
          `Cancel accepted by ${order.broker} for ${order.symbol ?? order.order_id}.`,
        );
      }
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
      void refreshTradeDesk();
    }
  }

  return (
    <div className="wgt" data-testid="widget-working-orders">
      {desk.as_of === null ? (
        <p className="wgt__muted">Loading working orders</p>
      ) : rows.length === 0 && failed.length === 0 && !desk.accountsError ? (
        <Empty title="No working orders" body="Every account reports no open orders." />
      ) : rows.length > 0 ? (
        <table className="wgt__table" data-testid="working-order-rows">
          <caption className="wgt__sr">Open orders across accounts</caption>
          <thead>
            <tr>
              <th scope="col">Symbol</th>
              <th scope="col" className="wgt__num">
                Qty
              </th>
              <th scope="col" className="wgt__num">
                Price
              </th>
              <th scope="col">Account</th>
              <th scope="col">
                <span className="wgt__sr">Cancel</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const key = workingOrderKey(r);
              const label = `${r.symbol ?? "order"} on ${r.broker}`;
              return (
                <tr key={key}>
                  <td>
                    <span className="wgt__sym">{r.symbol ?? formatMissing}</span>{" "}
                    <span className="wgt__muted">{r.side ? r.side.toUpperCase() : ""}</span>
                  </td>
                  <td className="wgt__num">{qtyText(r.quantity)}</td>
                  <td className="wgt__num">
                    {r.price == null ? formatMissing : formatPrice(r.price)}
                  </td>
                  <td>{r.account}</td>
                  <td>
                    {cancelKey === key ? (
                      <>
                        <button
                          type="button"
                          className="wgt__btn"
                          disabled={busy}
                          onClick={() => void cancel(r)}
                          aria-label={`Confirm cancel ${label}`}
                        >
                          Confirm cancel
                        </button>{" "}
                        <button
                          type="button"
                          className="wgt__btn"
                          disabled={busy}
                          onClick={() => setCancelKey(null)}
                        >
                          Keep
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="wgt__btn"
                        disabled={busy || !r.order_id}
                        onClick={() => {
                          setError(null);
                          setNote(null);
                          setCancelKey(key);
                        }}
                        aria-label={`Cancel ${label}`}
                      >
                        Cancel
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
      {desk.accountsError ? (
        <p className="wgt__error" role="status">
          Saved accounts unavailable, so their orders are not shown: {desk.accountsError}
        </p>
      ) : null}
      {failed.length > 0 ? (
        <p className="wgt__error" role="status">
          Unavailable:{" "}
          {failed
            .map((a) => `${a.name} (${desk.orders[a.name]?.error ?? "error"})`)
            .join("; ")}
        </p>
      ) : null}
      {truncatedAccounts.length > 0 ? (
        <p className="wgt__muted" role="status">
          Showing the first {ORDERS_PAGE} open orders for{" "}
          {truncatedAccounts.map((a) => a.name).join(", ")}; more may exist.
        </p>
      ) : null}
      {error ? (
        <p className="wgt__error" role="alert">
          {error}
        </p>
      ) : null}
      {note ? (
        <p className="wgt__muted" role="status">
          {note}
        </p>
      ) : null}
      <TileFooter source={SOURCE_ORDERS} asOf={deskAsOf(desk.as_of)} />
    </div>
  );
}
