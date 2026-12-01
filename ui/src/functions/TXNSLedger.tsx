/**
 * TXNS — manual ledger panel (buy, sell, close, split tickets; edit; delete; CSV).
 *
 * Honesty rules:
 *   - The ticket saves only the exact inputs it previewed. Any edit to the form
 *     clears the preview, so Save stays disabled until the lot impact is shown again.
 *   - Delete shows the same impact in its confirmation before anything is removed.
 *   - A sale spread over several lots is one row in the grid. Edit and delete act on
 *     the whole sale, and the confirmation says how many lots it touches.
 *   - Paper positions that the journal does not hold yet are listed with their
 *     quantity and average cost. Nothing is imported until the user confirms, after a
 *     dry-run preview of the rows that would be written.
 *   - Rows come from the local tax-lot journal (source column). Broker orders are
 *     not created here; they keep their confirmed path.
 *   - Refresh is automatic (the pane owns a 60 s tick while visible); there is no
 *     manual refresh button.
 *   - Keyboard inside the ledger: Ctrl+B starts a buy ticket, Ctrl+S previews the ticket
 *     and, once previewed, saves it. These keys are handled here so the app-wide Ctrl/⌘
 *     bindings (for example the sidebar toggle) do not fire while the ledger has focus.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Field,
  FieldRow,
  Pill,
} from "@/design-system";
import { Segmented, downloadCsv, fileSlug } from "@/viz";
import { confirmAction } from "@/lib/confirm";
import {
  deleteLedgerRow,
  listLedger,
  listPaperGap,
  submitLedgerTicket,
  syncPaperBook,
  updateLedgerRow,
  type LedgerEntry,
  type LedgerImpact,
  type LedgerKind,
  type LedgerTicketForm,
  type PaperGapRow,
} from "@/lib/ledger";
import { formatMissing } from "@/lib/format";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import {
  LEDGER_CSV_HEADER,
  TICKET_KINDS,
  collapseSaleGroups,
  describeImpact,
  describePaperBook,
  editBody,
  emptyTicket,
  ledgerCsvRows,
  methodsFor,
  ticketBody,
  ticketFromEntry,
  todayUtc,
  validateTicket,
  type LedgerDisplayRow,
  type TicketErrors,
} from "./TXNS.ledger";

const REFRESH_MS = 60_000;

interface Preview {
  key: string;
  impact: LedgerImpact | null;
}

/** Label used in aria-labels and confirmations: a single row, or a sale across its lots. */
function rowLabel(row: LedgerDisplayRow): string {
  return row.lots > 1 ? `${row.kind} across ${row.lots} lots` : `${row.kind} row ${row.id}`;
}

export function TXNSLedger() {
  const tick = useVisibilityTick(REFRESH_MS);
  const [entries, setEntries] = useState<LedgerEntry[] | null>(null);
  const [total, setTotal] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [paperGap, setPaperGap] = useState<PaperGapRow[] | null>(null);
  const [paperGapError, setPaperGapError] = useState<string | null>(null);
  const [form, setForm] = useState<LedgerTicketForm>(() => emptyTicket("buy"));
  const [editing, setEditing] = useState<{ id: number; label: string } | null>(null);
  const [errors, setErrors] = useState<TicketErrors>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(
    null,
  );
  const ticketRef = useRef<HTMLFormElement | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await listLedger();
      setEntries(res.rows);
      setTotal(res.total);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
    try {
      const gap = await listPaperGap();
      setPaperGap(gap.rows);
      setPaperGapError(null);
    } catch (err) {
      setPaperGap(null);
      setPaperGapError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, tick]);

  const displayRows = useMemo(() => (entries ? collapseSaleGroups(entries) : []), [entries]);

  const editingId = editing?.id ?? null;
  const requestKey = useMemo(
    () =>
      JSON.stringify({
        editingId,
        body: editingId != null ? editBody(form) : ticketBody(form),
      }),
    [form, editingId],
  );
  const previewFresh = preview != null && preview.key === requestKey;

  const update = (patch: Partial<LedgerTicketForm>) => {
    setForm((prev) => ({ ...prev, ...patch }));
    setPreview(null);
    setErrors({});
  };

  const changeKind = (kind: LedgerKind) => {
    if (editingId != null) return;
    // A SPECIFIC lot choice does not exist for a close; fall back to FIFO when switching.
    update(kind === "close" && form.method === "SPECIFIC" ? { kind, method: "FIFO" } : { kind });
  };

  const resetForm = () => {
    setForm(emptyTicket(form.kind));
    setEditing(null);
    setPreview(null);
    setErrors({});
  };

  const runWrite = async (dryRun: boolean) => {
    const found = validateTicket(form, todayUtc());
    setErrors(found);
    if (Object.keys(found).length > 0) return null;
    if (editingId != null) {
      return updateLedgerRow(editingId, editBody(form), dryRun);
    }
    return submitLedgerTicket(ticketBody(form), dryRun);
  };

  const onPreview = async (event?: FormEvent) => {
    event?.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const res = await runWrite(true);
      if (res) setPreview({ key: requestKey, impact: res.impact });
    } catch (err) {
      setPreview(null);
      setMessage({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const onSave = async () => {
    if (!previewFresh) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await runWrite(false);
      if (res) {
        setMessage({
          tone: "ok",
          text:
            editingId != null
              ? "Row updated. Lots and realized P&L were recalculated."
              : "Saved to the local ledger.",
        });
        const bookNote = describePaperBook(res.paper_book);
        if (bookNote) setMessage((prev) => (prev ? { ...prev, text: `${prev.text} ${bookNote}` } : prev));
        resetForm();
        await load();
      }
    } catch (err) {
      setMessage({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const onEdit = (row: LedgerDisplayRow) => {
    setEditing({
      id: row.id,
      label: row.lots > 1 ? `sale across ${row.lots} lots` : `row ${row.id}`,
    });
    setForm(ticketFromEntry(row));
    setPreview(null);
    setErrors({});
    setMessage(null);
  };

  const onDelete = async (row: LedgerDisplayRow) => {
    setMessage(null);
    try {
      const dry = await deleteLedgerRow(row.id, true);
      const lines = describeImpact(dry.impact);
      const scopeLine =
        row.lots > 1
          ? `This removes the whole sale: all ${row.lots} lot rows, as one action.`
          : null;
      const ok = await confirmAction({
        title: `Delete ${rowLabel(row)} for ${row.symbol}?`,
        body: [
          ...(scopeLine ? [scopeLine] : []),
          ...(lines.length ? lines : ["No other rows change."]),
          "Lots and realized P&L are recalculated. This cannot be undone.",
        ].join("\n"),
        primary: "Delete",
        destructive: true,
      });
      if (!ok) return;
      const deleted = await deleteLedgerRow(row.id, false);
      const bookNote = describePaperBook(deleted.paper_book);
      setMessage({ tone: "ok", text: `Deleted ${rowLabel(row)} for ${row.symbol}.${bookNote ? ` ${bookNote}` : ""}` });
      if (editingId === row.id) resetForm();
      await load();
    } catch (err) {
      setMessage({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const onImportPaper = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const dry = await syncPaperBook(true);
      if (dry.total === 0) {
        setMessage({ tone: "ok", text: "Nothing to import: the ledger already holds the paper book." });
        await load();
        return;
      }
      const lines = dry.imported.map(
        (row) =>
          `${row.symbol} (${row.account}): ${fmt(row.quantity)} units at average cost ${fmt(row.avg_cost)}`,
      );
      const ok = await confirmAction({
        title: `Import ${dry.total} paper position${dry.total === 1 ? "" : "s"} into the ledger?`,
        body: [
          ...lines,
          "Each becomes a buy row. Its trade date is the recorded open date, or today when none was recorded. Delete those rows in the ledger to reverse the import.",
        ].join("\n"),
        primary: "Import",
      });
      if (!ok) return;
      const res = await syncPaperBook(false);
      setMessage({ tone: "ok", text: `Imported ${res.total} paper position${res.total === 1 ? "" : "s"} into the ledger.` });
      await load();
    } catch (err) {
      setMessage({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key !== "s" && key !== "b") return;
    event.preventDefault();
    event.stopPropagation();
    if (key === "b") {
      if (editingId != null || busy) return;
      changeKind("buy");
      ticketRef.current?.querySelector<HTMLInputElement>("input")?.focus();
      return;
    }
    if (busy) return;
    if (previewFresh) void onSave();
    else void onPreview();
  };

  const exportCsv = async () => {
    try {
      const listing = await listLedger();
      const asOf = new Date().toISOString();
      downloadCsv(
        fileSlug("ledger", todayUtc()),
        [...LEDGER_CSV_HEADER],
        ledgerCsvRows(listing.rows),
        {
          source: "local_tax_lot_ledger",
          asOf,
          note: "Every journal row; amounts as recorded, no FX conversion.",
        },
      );
      setMessage({
        tone: "ok",
        text: `Exported ${listing.rows.length} of ${listing.total} ledger rows.`,
      });
    } catch (err) {
      setMessage({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const columns: DataGridColumn<LedgerDisplayRow>[] = [
    {
      key: "date",
      header: "Date",
      width: 110,
      render: (r) => <span className="mono">{r.date}</span>,
    },
    {
      key: "kind",
      header: "Kind",
      width: 120,
      render: (r) => (
        <Pill tone="muted" variant="soft" withDot={false}>
          {r.lots > 1 ? `${r.kind} · ${r.lots} lots` : r.kind}
        </Pill>
      ),
    },
    {
      key: "symbol",
      header: "Symbol",
      width: 96,
      render: (r) => <span className="mono">{r.symbol}</span>,
    },
    {
      key: "quantity",
      header: "Qty",
      numeric: true,
      align: "right",
      width: 96,
      render: (r) => (
        <span className="mono">{fmt(r.kind === "split" ? r.ratio : r.quantity)}</span>
      ),
    },
    {
      key: "price",
      header: "Price / ratio",
      numeric: true,
      align: "right",
      width: 110,
      render: (r) => (
        <span className="mono">
          {r.kind === "split" ? `×${fmt(r.ratio)}` : fmt(r.price)}
        </span>
      ),
    },
    {
      key: "realized_pnl",
      header: "Realized P&L",
      numeric: true,
      align: "right",
      width: 120,
      render: (r) => (
        <span className="mono">
          {r.realized_pnl == null ? formatMissing : fmt(r.realized_pnl)}
        </span>
      ),
    },
    {
      key: "open_remaining",
      header: "Open left",
      numeric: true,
      align: "right",
      width: 96,
      render: (r) => (
        <span className="mono">
          {r.open_remaining == null ? formatMissing : fmt(r.open_remaining)}
        </span>
      ),
    },
    {
      key: "source",
      header: "Source",
      width: 90,
      render: (r) => <span className="u-text-secondary">{r.source}</span>,
    },
    {
      key: "actions",
      header: "",
      width: 150,
      render: (r) => (
        <span className="u-row-gap">
          <button
            type="button"
            className="btn"
            aria-label={`Edit ${rowLabel(r)} for ${r.symbol}`}
            onClick={() => onEdit(r)}
          >
            Edit
          </button>
          <button
            type="button"
            className="btn"
            aria-label={`Delete ${rowLabel(r)} for ${r.symbol}`}
            onClick={() => void onDelete(r)}
          >
            Delete
          </button>
        </span>
      ),
    },
  ];

  const kindOptions = TICKET_KINDS.map((k) => ({ id: k.id, label: k.label }));
  const showQuantity = form.kind === "buy" || form.kind === "sell";
  const showPrice = form.kind === "buy" || form.kind === "sell" || form.kind === "close";
  const showRatio = form.kind === "split";
  const showMethod = form.kind === "sell" || form.kind === "close";
  const previewLines = previewFresh ? describeImpact(preview?.impact) : [];
  const isEditing = editing != null;

  return (
    <section
      aria-label="Manual ledger"
      className="txns-ledger u-grid-gap-12"
      onKeyDown={onKeyDown}
    >
      <form
        ref={ticketRef}
        className="txns-ledger__ticket u-grid-gap-8"
        aria-label={isEditing ? "Edit ledger row" : "Ledger ticket"}
        onSubmit={(e) => void onPreview(e)}
      >
        <div className="u-row-gap">
          <Segmented<LedgerKind>
            ariaLabel="Ticket type"
            options={kindOptions.map((o) => ({
              ...o,
              disabled: isEditing && o.id !== form.kind,
            }))}
            value={form.kind}
            onChange={changeKind}
          />
          {isEditing ? (
            <Pill tone="muted" variant="soft" withDot={false}>
              {`Editing ${editing.label}`}
            </Pill>
          ) : null}
        </div>
        <FieldRow>
          <Field
            label="Symbol"
            value={form.symbol}
            disabled={isEditing}
            onChange={(e) => update({ symbol: e.target.value.toUpperCase() })}
            aria-invalid={errors.symbol ? true : undefined}
          />
          <Field
            label="Trade date"
            type="date"
            max={todayUtc()}
            value={form.date}
            onChange={(e) => update({ date: e.target.value })}
            aria-invalid={errors.date ? true : undefined}
          />
          {showQuantity ? (
            <Field
              label="Quantity"
              inputMode="decimal"
              value={form.quantity}
              onChange={(e) => update({ quantity: e.target.value })}
              aria-invalid={errors.quantity ? true : undefined}
            />
          ) : null}
          {showPrice ? (
            <Field
              label={form.kind === "close" ? "Exit price" : "Price"}
              inputMode="decimal"
              value={form.price}
              onChange={(e) => update({ price: e.target.value })}
              aria-invalid={errors.price ? true : undefined}
            />
          ) : null}
          {showRatio ? (
            <Field
              label="Split ratio (new per old)"
              inputMode="decimal"
              hint="2 = two-for-one, 0.5 = one-for-two"
              value={form.ratio}
              onChange={(e) => update({ ratio: e.target.value })}
              aria-invalid={errors.ratio ? true : undefined}
            />
          ) : null}
        </FieldRow>
        <FieldRow>
          {showMethod && !isEditing ? (
            <label className="ds-field">
              <span className="ds-field__label">Lot method</span>
              <select
                className="ds-field__input"
                value={form.method}
                onChange={(e) => update({ method: e.target.value })}
              >
                {methodsFor(form.kind).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {form.kind === "sell" && form.method === "SPECIFIC" && !isEditing ? (
            <Field
              label="Lot ids (comma-separated)"
              value={form.lot_ids}
              onChange={(e) => update({ lot_ids: e.target.value })}
              aria-invalid={errors.lot_ids ? true : undefined}
            />
          ) : null}
          {!(isEditing && form.kind !== "buy") ? (
            <Field
              label="Account"
              value={form.account}
              onChange={(e) => update({ account: e.target.value })}
            />
          ) : null}
          <Field
            label="Notes"
            value={form.notes}
            onChange={(e) => update({ notes: e.target.value })}
          />
        </FieldRow>
        {Object.keys(errors).length > 0 ? (
          <ul className="txns-ledger__errors" role="alert" aria-label="Ticket problems">
            {Object.values(errors).map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        ) : null}
        {previewLines.length > 0 ? (
          <div className="txns-ledger__impact" aria-label="Lot impact preview">
            <strong>Lot impact (not saved yet)</strong>
            <ul>
              {previewLines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="u-row-gap">
          <button type="submit" className="btn" disabled={busy}>
            Preview impact
          </button>
          <button
            type="button"
            className="btn btn--accent"
            disabled={busy || !previewFresh}
            onClick={() => void onSave()}
          >
            {isEditing ? "Save changes" : "Save to ledger"}
          </button>
          {isEditing ? (
            <button type="button" className="btn" disabled={busy} onClick={resetForm}>
              Cancel edit
            </button>
          ) : null}
        </div>
        <p className="u-text-secondary">
          Broker orders are not created here and keep their confirmed path. This ticket
          writes only to the local ledger. Keys: Ctrl+B new buy, Ctrl+S preview, then
          Ctrl+S again to save.
        </p>
      </form>

      {message ? (
        <p
          role="status"
          className={message.tone === "error" ? "txns-ledger__error" : "txns-ledger__ok"}
        >
          {message.text}
        </p>
      ) : null}

      {paperGap && paperGap.length > 0 ? (
        <div className="txns-ledger__impact" aria-label="Paper positions not in the ledger">
          <strong>
            {paperGap.length} paper position{paperGap.length === 1 ? "" : "s"} not in the
            ledger yet
          </strong>
          <ul>
            {paperGap.map((row) => (
              <li key={`${row.symbol}-${row.account}`}>
                {`${row.symbol} (${row.account}): ${fmt(row.missing_quantity)} units at average cost ${fmt(row.avg_cost)}, ${row.opened_at_known && row.opened_at ? `opened ${row.opened_at}` : "open date not recorded"}`}
              </li>
            ))}
          </ul>
          <button type="button" className="btn" disabled={busy} onClick={() => void onImportPaper()}>
            Import at average cost
          </button>
        </div>
      ) : null}
      {paperGapError ? (
        <p className="u-text-secondary">Paper book check unavailable: {paperGapError}</p>
      ) : null}

      <div className="u-row-gap">
        <strong>Ledger rows</strong>
        <span className="u-text-secondary">{total} total</span>
        <button
          type="button"
          className="btn"
          aria-label="Export the full ledger as CSV"
          disabled={!entries || entries.length === 0}
          onClick={() => void exportCsv()}
        >
          Export ledger CSV
        </button>
      </div>
      {loadError ? (
        <p role="alert">Could not read the ledger: {loadError}</p>
      ) : entries == null ? (
        <p className="u-text-secondary">Loading ledger…</p>
      ) : entries.length === 0 ? (
        <Empty
          title="No manual ledger rows yet"
          body="Record a buy to open a lot. Sales, closes and splits consume or adjust the lots you recorded. Nothing is estimated."
          icon="⌗"
        />
      ) : (
        <DataGrid
          columns={columns}
          rows={displayRows}
          rowKey={(r) => r.id}
          density="compact"
          ariaLabel="Manual ledger rows"
        />
      )}
      <p className="u-text-secondary" data-testid="ledger-provenance">
        Source: local tax-lot ledger (runtime/tax_lots.sqlite). Amounts are in the trade
        currency as entered; no FX conversion.
      </p>
    </section>
  );
}

function fmt(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return formatMissing;
  return value.toLocaleString("en-US", { maximumFractionDigits: 6 });
}
