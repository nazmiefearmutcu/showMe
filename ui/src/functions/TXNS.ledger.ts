/**
 * Pure helpers for the manual ledger ticket and export (no React, no network).
 *
 * The validation mirrors backend/showme/engine/services/ledger.py so the form
 * explains a problem before the server refuses it. The server stays the authority:
 * every error here is re-checked there.
 */
import type {
  LedgerEntry,
  LedgerImpact,
  LedgerKind,
  LedgerTicketForm,
  PaperBookSync,
} from "@/lib/ledger";

export const TICKET_KINDS: { id: LedgerKind; label: string }[] = [
  { id: "buy", label: "Buy" },
  { id: "sell", label: "Sell" },
  { id: "close", label: "Close" },
  { id: "split", label: "Split" },
];

export const LEDGER_METHODS = ["FIFO", "LIFO", "HIFO", "LOFO", "SPECIFIC"] as const;

/** Lot methods a ticket of this kind can use. A close sells every open lot, so it has no SPECIFIC choice. */
export function methodsFor(kind: LedgerKind): readonly string[] {
  return kind === "close" ? LEDGER_METHODS.filter((m) => m !== "SPECIFIC") : LEDGER_METHODS;
}

const SYMBOL_RE = /^[A-Z0-9.^=-]{1,24}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type TicketErrors = Partial<Record<keyof LedgerTicketForm | "general", string>>;

/** Today's date in UTC as YYYY-MM-DD (the ledger stores trade dates at UTC midnight). */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function emptyTicket(
  kind: LedgerKind = "buy",
  today: string = todayUtc(),
): LedgerTicketForm {
  return {
    kind,
    symbol: "",
    date: today,
    quantity: "",
    price: "",
    ratio: "",
    method: "FIFO",
    lot_ids: "",
    account: "main",
    notes: "",
  };
}

function finiteNumber(raw: string): number | null {
  const text = raw.trim();
  if (text === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** Field-level problems for one ticket. An empty object means the form may be previewed. */
export function validateTicket(
  form: LedgerTicketForm,
  today: string = todayUtc(),
): TicketErrors {
  const errors: TicketErrors = {};
  const symbol = form.symbol.trim().toUpperCase();
  if (!SYMBOL_RE.test(symbol)) {
    errors.symbol =
      "Symbol is required (letters, digits and . ^ = -, up to 24 characters).";
  }
  if (!DATE_RE.test(form.date.trim())) {
    errors.date = "Trade date is required (YYYY-MM-DD).";
  } else if (form.date.trim() > today) {
    errors.date = "Trade date cannot be in the future.";
  }
  if (form.kind === "buy" || form.kind === "sell") {
    const qty = finiteNumber(form.quantity);
    if (qty == null || qty <= 0) errors.quantity = "Quantity must be greater than zero.";
  }
  if (form.kind === "buy" || form.kind === "sell" || form.kind === "close") {
    const price = finiteNumber(form.price);
    if (price == null || price < 0) errors.price = "Price must be zero or greater.";
  }
  if (form.kind === "split") {
    const ratio = finiteNumber(form.ratio);
    if (ratio == null || ratio <= 0 || ratio === 1) {
      errors.ratio =
        "Split ratio must be positive and not 1 (2 = two-for-one, 0.5 = one-for-two).";
    }
  }
  if (form.kind === "sell" && form.method === "SPECIFIC") {
    const ids = lotIdList(form.lot_ids);
    if (ids.length === 0) errors.lot_ids = "SPECIFIC needs at least one lot id.";
  }
  if (form.kind === "close" && form.method === "SPECIFIC") {
    errors.method =
      "A close sells every open lot of the symbol, so it cannot use SPECIFIC. Use a sell ticket to pick lots.";
  }
  if (form.notes.trim().length > 280)
    errors.notes = "Notes must be 280 characters or fewer.";
  if (form.account.trim().length > 32)
    errors.account = "Account must be 32 characters or fewer.";
  return errors;
}

export function lotIdList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Request body for POST /api/ledger/transactions (or the PUT body when editing). */
export function ticketBody(form: LedgerTicketForm): Record<string, unknown> {
  const body: Record<string, unknown> = {
    kind: form.kind,
    symbol: form.symbol.trim().toUpperCase(),
    date: form.date.trim(),
    account: form.account.trim() || "main",
    notes: form.notes.trim(),
  };
  if (form.kind === "buy" || form.kind === "sell")
    body.quantity = finiteNumber(form.quantity);
  if (form.kind === "buy" || form.kind === "sell" || form.kind === "close")
    body.price = finiteNumber(form.price);
  if (form.kind === "split") body.ratio = finiteNumber(form.ratio);
  if (form.kind === "sell") {
    body.method = form.method;
    body.lot_ids = form.method === "SPECIFIC" ? lotIdList(form.lot_ids) : undefined;
  }
  if (form.kind === "close") body.method = form.method;
  return body;
}

/**
 * Body for PUT /api/ledger/transactions/{id}: only the editable fields of the row kind.
 * A sale's account is fixed when it is recorded (its lots belong to that account), and a
 * split has none, so only buy edits send one. The backend refuses fields a kind does not own.
 */
export function editBody(form: LedgerTicketForm): Record<string, unknown> {
  const full = ticketBody(form);
  const picked: Record<string, unknown> = {
    date: full.date,
    notes: full.notes,
  };
  if (form.kind === "buy") picked.account = full.account;
  if (form.kind === "split") picked.ratio = full.ratio;
  else {
    if (full.quantity !== undefined) picked.quantity = full.quantity;
    picked.price = full.price;
  }
  return picked;
}

/**
 * A ledger row as the grid shows it. A sale spread over several lots is one row here:
 * quantity and realized P&L are summed across its journal rows, `lots` counts them and
 * `rowIds` lists them. Edit and delete act on the whole sale (the backend resolves the
 * group from any one of its rows).
 */
export interface LedgerDisplayRow extends LedgerEntry {
  lots: number;
  rowIds: number[];
}

function sumOrNull(a: number | null, b: number | null): number | null {
  return a == null || b == null ? null : a + b;
}

export function collapseSaleGroups(entries: LedgerEntry[]): LedgerDisplayRow[] {
  const out: LedgerDisplayRow[] = [];
  const byGroup = new Map<string, LedgerDisplayRow>();
  for (const entry of entries) {
    const isSale = (entry.kind === "sell" || entry.kind === "close") && !!entry.group_id;
    if (!isSale) {
      out.push({ ...entry, lots: 1, rowIds: [entry.id] });
      continue;
    }
    const groupId = entry.group_id as string;
    const existing = byGroup.get(groupId);
    if (!existing) {
      const row: LedgerDisplayRow = { ...entry, lots: 1, rowIds: [entry.id] };
      byGroup.set(groupId, row);
      out.push(row);
      continue;
    }
    existing.lots += 1;
    existing.rowIds.push(entry.id);
    existing.quantity = sumOrNull(existing.quantity, entry.quantity);
    existing.realized_pnl = sumOrNull(existing.realized_pnl, entry.realized_pnl);
    existing.open_remaining = null;
    existing.lot_price = null;
    existing.holding_days = null;
    existing.term = existing.term === entry.term ? existing.term : null;
  }
  return out;
}

/** Ledger row to ticket values, for the edit flow. */
export function ticketFromEntry(entry: LedgerEntry): LedgerTicketForm {
  return {
    kind: entry.kind,
    symbol: entry.symbol,
    date: entry.date,
    quantity: entry.quantity == null ? "" : String(entry.quantity),
    price: entry.price == null ? "" : String(entry.price),
    ratio: entry.ratio == null ? "" : String(entry.ratio),
    method: "FIFO",
    lot_ids: "",
    account: entry.account || "main",
    notes: entry.notes || "",
  };
}

/** Plain-language lines describing a previewed impact, for the ticket and the delete prompt. */
/**
 * One sentence on what the journal write did to the PORT paper book, or null when
 * there is nothing to say (no sync reported, or nothing changed).
 */
export function describePaperBook(sync: PaperBookSync | null | undefined): string | null {
  if (!sync) return null;
  if (sync.status === "degraded" || sync.status === "error") {
    return `PORT book not updated${sync.reason ? `: ${sync.reason}` : "."}`;
  }
  if (sync.status !== "synced" || sync.changes.length === 0) return null;
  const parts = sync.changes.map((change) => {
    const who = change.account && change.account !== "main" ? `${change.symbol} (${change.account})` : change.symbol;
    if (change.action === "removed") return `${who} closed`;
    return `${who} ${change.quantity.toLocaleString("en-US", { maximumFractionDigits: 6 })} units`;
  });
  return `PORT book updated: ${parts.join(", ")}.`;
}

export function describeImpact(impact: LedgerImpact | null | undefined): string[] {
  if (!impact) return [];
  const lines: string[] = [];
  for (const [symbol, pair] of Object.entries(impact.symbols)) {
    const before = pair.before.open_quantity;
    const after = pair.after.open_quantity;
    lines.push(`${symbol}: open quantity ${fmtQty(before)} → ${fmtQty(after)}`);
  }
  if (Number.isFinite(impact.realized_pnl_delta) && impact.realized_pnl_delta !== 0) {
    const sign = impact.realized_pnl_delta > 0 ? "+" : "";
    lines.push(`Realized P&L change: ${sign}${impact.realized_pnl_delta.toFixed(2)}`);
  }
  for (const sale of impact.new_sales) {
    lines.push(
      `Sells ${fmtQty(sale.qty)} from lot ${sale.lot_id} (${sale.term}-term, ${sale.holding_days} days)`,
    );
  }
  return lines;
}

function fmtQty(value: number): string {
  return Number.isFinite(value)
    ? value.toLocaleString("en-US", { maximumFractionDigits: 6 })
    : "—";
}

export const LEDGER_CSV_HEADER = [
  "id",
  "date",
  "kind",
  "symbol",
  "account",
  "quantity",
  "price",
  "ratio",
  "lot_id",
  "group_id",
  "open_remaining",
  "realized_pnl",
  "holding_days",
  "term",
  "source",
  "notes",
] as const;

/** Full-ledger CSV rows (one per journal row), oldest first, for downloadCsv. */
export function ledgerCsvRows(rows: LedgerEntry[]): (string | number | null)[][] {
  return [...rows]
    .sort((a, b) => (a.date === b.date ? a.id - b.id : a.date < b.date ? -1 : 1))
    .map((r) => [
      r.id,
      r.date,
      r.kind,
      r.symbol,
      r.account,
      r.quantity,
      r.price,
      r.ratio,
      r.lot_id,
      r.group_id,
      r.open_remaining,
      r.realized_pnl,
      r.holding_days,
      r.term,
      r.source,
      r.notes,
    ]);
}
