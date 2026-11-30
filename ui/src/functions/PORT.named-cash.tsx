/**
 * Cash ledger of one named portfolio, shown inside "Portfolio tools".
 *
 * Each row is a dated cash movement (deposit, withdrawal, dividend, interest or
 * fee). The balance per currency is the sum of those rows, and PORT adds the
 * converted balance to total equity. Nothing is estimated: with no row recorded the
 * panel says so, and total equity stays unknown.
 */
import { useCallback, useEffect, useState } from "react";
import { DataGrid, Pill, type DataGridColumn } from "@/design-system";
import { confirmAction } from "@/lib/confirm";
import { formatNumberFixed } from "@/lib/format";
import {
  addNamedCash,
  CASH_KIND_LABEL,
  CASH_KIND_SIGN,
  CASH_NOTES_MAX,
  cashInputProblem,
  deleteNamedCash,
  listNamedCash,
  type CashEntry,
  type CashKind,
  type CashLedger,
} from "./PORT.named-portfolios-model";

export interface NamedCashPanelProps {
  portfolioId: string;
  baseCcy: string;
  /** Called after a cash row is added or removed, so PORT can re-value the book. */
  onChanged?: () => void;
}

const KINDS = Object.keys(CASH_KIND_LABEL) as CashKind[];

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "The request failed.";
}

function balanceLine(balances: Record<string, number>): string {
  const parts = Object.entries(balances).sort(([a], [b]) => a.localeCompare(b));
  if (parts.length === 0)
    return "No cash recorded. Total equity stays unknown until a cash entry is added.";
  return parts
    .map(([ccy, amount]) => `${ccy} ${formatNumberFixed(amount, 2)}`)
    .join("  ·  ");
}

export function NamedCashPanel({ portfolioId, baseCcy, onChanged }: NamedCashPanelProps) {
  const [ledger, setLedger] = useState<CashLedger | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [date, setDate] = useState(todayUtc());
  const [kind, setKind] = useState<CashKind>("deposit");
  const [currency, setCurrency] = useState(baseCcy);
  const [amountText, setAmountText] = useState("");
  const [notes, setNotes] = useState("");

  useEffect(() => {
    let live = true;
    setLedger(null);
    setLoadError(null);
    listNamedCash(portfolioId)
      .then((next) => {
        if (live) setLedger(next);
      })
      .catch((err: unknown) => {
        if (live) setLoadError(errorText(err));
      });
    return () => {
      live = false;
    };
  }, [portfolioId]);

  useEffect(() => {
    setCurrency(baseCcy);
  }, [baseCcy]);

  const record = useCallback(async () => {
    const amount = Number(amountText);
    const input = {
      date,
      currency: currency.trim().toUpperCase(),
      kind,
      amount,
      notes: notes.trim(),
    };
    const problem = cashInputProblem(input, todayUtc());
    if (problem) {
      setMessage(problem);
      return;
    }
    setBusy(true);
    try {
      setLedger(await addNamedCash(portfolioId, input));
      setAmountText("");
      setNotes("");
      setMessage(
        `Recorded ${CASH_KIND_LABEL[kind].toLowerCase()} of ${formatNumberFixed(amount, 2)} ${input.currency}.`,
      );
      onChanged?.();
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  }, [amountText, currency, date, kind, notes, onChanged, portfolioId]);

  const remove = useCallback(
    async (entry: CashEntry) => {
      const ok = await confirmAction({
        title: `Delete this ${CASH_KIND_LABEL[entry.kind].toLowerCase()}?`,
        body: `${entry.currency} ${formatNumberFixed(entry.amount, 2)} on ${entry.date} is removed from this portfolio cash. This cannot be undone.`,
        primary: "Delete entry",
        destructive: true,
      });
      if (!ok) return;
      setBusy(true);
      try {
        setLedger(await deleteNamedCash(portfolioId, entry.id));
        setMessage("Cash entry deleted.");
        onChanged?.();
      } catch (err) {
        setMessage(errorText(err));
      } finally {
        setBusy(false);
      }
    },
    [onChanged, portfolioId],
  );

  const columns: DataGridColumn<CashEntry>[] = [
    { key: "date", header: "Date", render: (e) => e.date },
    { key: "kind", header: "Kind", render: (e) => CASH_KIND_LABEL[e.kind] ?? e.kind },
    { key: "currency", header: "Ccy", render: (e) => e.currency },
    {
      key: "signed_amount",
      header: "Amount",
      align: "right",
      numeric: true,
      render: (e) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {formatNumberFixed(e.signed_amount, 2)}
        </span>
      ),
    },
    { key: "notes", header: "Notes", sortable: false, render: (e) => e.notes || "—" },
    {
      key: "actions",
      header: "",
      sortable: false,
      render: (e) => (
        <button
          type="button"
          aria-label={`Delete ${CASH_KIND_LABEL[e.kind].toLowerCase()} on ${e.date}`}
          disabled={busy}
          onClick={() => void remove(e)}
        >
          Delete
        </button>
      ),
    },
  ];

  const entries = ledger?.entries ?? [];

  return (
    <section aria-label="Cash ledger" style={{ display: "grid", gap: 8 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <strong>Cash ledger</strong>
        {loadError ? (
          <span role="alert" style={{ color: "var(--negative)" }}>
            Cash unavailable: {loadError}
          </span>
        ) : ledger ? (
          <Pill tone="neutral" variant="soft" withDot={false}>
            {balanceLine(ledger.balances)}
          </Pill>
        ) : (
          <span style={{ color: "var(--text-mute)" }}>Loading cash…</span>
        )}
      </div>
      <p style={{ margin: 0, color: "var(--text-mute)" }}>
        Buys and sells move cash only when you record them here. Amounts are entered
        positive; the kind sets the sign.
      </p>

      <form
        aria-label="Record cash entry"
        noValidate
        style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "end" }}
        onSubmit={(e) => {
          e.preventDefault();
          void record();
        }}
      >
        <label style={{ display: "grid", gap: 4 }}>
          <span>Date</span>
          <input
            aria-label="Cash date"
            type="date"
            value={date}
            max={todayUtc()}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Kind</span>
          <select
            aria-label="Cash kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as CashKind)}
          >
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {CASH_KIND_LABEL[k]} ({CASH_KIND_SIGN[k] > 0 ? "in" : "out"})
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Currency</span>
          <input
            aria-label="Cash currency"
            type="text"
            maxLength={3}
            size={4}
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
          />
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Amount</span>
          <input
            aria-label="Cash amount"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            value={amountText}
            onChange={(e) => setAmountText(e.target.value)}
            style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}
          />
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Notes</span>
          <input
            aria-label="Cash notes"
            type="text"
            maxLength={CASH_NOTES_MAX}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
        <button type="submit" disabled={busy || ledger === null}>
          Record cash
        </button>
      </form>

      {message ? (
        <p role="status" style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
          {message}
        </p>
      ) : null}

      <DataGrid
        ariaLabel="Cash entries"
        columns={columns}
        rows={entries}
        rowKey={(e) => e.id}
        empty="No cash entries yet."
      />
    </section>
  );
}

export default NamedCashPanel;
