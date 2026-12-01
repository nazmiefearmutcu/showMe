/**
 * Client for the manual ledger (local tax-lot journal) and dividend income.
 *
 * Every write goes through sidecarFetch so the auth token and sidecar discovery
 * apply. Writes accept `dry_run`: the ticket asks for the lot impact first and
 * only saves what was previewed. Errors surface the backend message (400 = invalid
 * input, 409 = the book would break, e.g. a sale larger than the open lot).
 */
import { sidecarFetch } from "@/lib/sidecar";

export type LedgerKind = "buy" | "sell" | "close" | "split";

export interface LedgerEntry {
  id: number;
  kind: LedgerKind;
  date: string;
  symbol: string;
  account: string;
  quantity: number | null;
  price: number | null;
  ratio: number | null;
  lot_id: string | null;
  group_id: string | null;
  notes: string;
  source: string;
  open_remaining: number | null;
  realized_pnl: number | null;
  holding_days: number | null;
  term: "long" | "short" | null;
  lot_price: number | null;
  /** Journal rows that share this row's group_id (a sale spread over several lots). */
  group_size?: number;
}

/** A paper-book position the journal does not fully hold yet (read-only check). */
export interface PaperGapRow {
  symbol: string;
  account: string;
  paper_quantity: number;
  ledger_quantity: number;
  missing_quantity: number;
  avg_cost: number;
  opened_at: string | null;
  opened_at_known: boolean;
}

export interface PaperGapListing {
  ok: boolean;
  rows: PaperGapRow[];
  total: number;
  degraded: boolean;
  degraded_reason: string | null;
  source: string;
  as_of: string;
}

export interface PaperSyncResult {
  ok: boolean;
  dry_run: boolean;
  imported: {
    symbol: string;
    account: string;
    quantity: number;
    avg_cost: number;
    lot_id: string | null;
    dry_run: boolean;
    impact: LedgerImpact | null;
  }[];
  total: number;
  source: string;
}

export interface LedgerListing {
  ok: boolean;
  rows: LedgerEntry[];
  total: number;
  source?: string;
  as_of?: string;
}

export interface LedgerOpenLot {
  lot_id: string;
  quantity_open: number;
  price: number;
  opened_at: string;
  account: string;
}

export interface LedgerSymbolImpact {
  before: { open_quantity: number; open_cost: number; open_lots: LedgerOpenLot[] };
  after: { open_quantity: number; open_cost: number; open_lots: LedgerOpenLot[] };
}

export interface LedgerImpact {
  symbols: Record<string, LedgerSymbolImpact>;
  realized_pnl_delta: number;
  new_sales: {
    symbol: string;
    lot_id: string;
    qty: number;
    sale_price: number;
    realized_pnl: number;
    term: "long" | "short";
    holding_days: number;
  }[];
}

/** How the PORT paper book moved after a journal write (the journal is the source). */
export interface PaperBookChange {
  symbol: string;
  account: string;
  action: "added" | "updated" | "removed";
  quantity: number;
  avg_cost?: number;
}

export interface PaperBookSync {
  status: "synced" | "unchanged" | "degraded" | "error";
  reason?: string | null;
  changes: PaperBookChange[];
}

export interface LedgerWriteResult {
  ok: boolean;
  dry_run: boolean;
  kind?: LedgerKind;
  rows: Record<string, unknown>[];
  deleted: number[];
  updated: number[];
  impact: LedgerImpact | null;
  lot_id?: string;
  qty_filled?: number;
  qty_short?: number;
  method?: string;
  paper_book?: PaperBookSync | null;
}

/** Form values as the ticket holds them (strings from inputs). */
export interface LedgerTicketForm {
  kind: LedgerKind;
  symbol: string;
  date: string;
  quantity: string;
  price: string;
  ratio: string;
  method: string;
  lot_ids: string;
  account: string;
  notes: string;
}

export interface ManualDividend {
  id: number;
  symbol: string;
  ex_date: string;
  amount_per_share: number;
  shares: number | null;
  source: string;
  account: string;
  notes: string;
  fetched_at: number | null;
}

export interface DividendIncomeMonth {
  month: string;
  income: number | null;
  payments: number;
}

export interface DividendIncomeSymbol {
  symbol: string;
  status: "live" | "cached" | "unavailable";
  reason: string | null;
  fetched_at: string | null;
  shares_now: number;
  cost_basis: number | null;
  ttm_income: number | null;
  payments_ttm: number;
  sources: string[];
}

export interface DividendIncomeEvent {
  symbol: string;
  ex_date: string;
  amount_per_share: number;
  shares: number;
  income: number;
  source: "manual" | "yfinance" | "cached";
}

export interface DividendIncomeReport {
  as_of: string;
  ttm_from: string;
  ttm_to: string;
  basis: string;
  currency_note: string;
  income_ttm: number | null;
  yield_on_cost_pct: number | null;
  yield_on_market_pct: number | null;
  yield_basis: {
    symbols: string[];
    cost_basis: number | null;
    market_value: number | null;
    market_value_missing: string[];
  };
  monthly: DividendIncomeMonth[];
  by_symbol: DividendIncomeSymbol[];
  events: DividendIncomeEvent[];
  missing_symbols: string[];
  stale_symbols: string[];
  complete: boolean;
  reason: string | null;
  sources: string[];
}

const JSON_HEADERS = { "content-type": "application/json" };

export const listLedger = (params?: {
  symbol?: string;
  limit?: number;
}): Promise<LedgerListing> => {
  const qs = new URLSearchParams();
  if (params?.symbol) qs.set("symbol", params.symbol.toUpperCase());
  if (params?.limit != null) qs.set("limit", String(params.limit));
  return sidecarFetch<LedgerListing>(`/api/ledger/transactions${qs.size ? `?${qs}` : ""}`);
};

export const submitLedgerTicket = (
  body: Record<string, unknown>,
  dryRun: boolean,
): Promise<LedgerWriteResult> =>
  sidecarFetch<LedgerWriteResult>("/api/ledger/transactions", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...body, dry_run: dryRun }),
  });

export const updateLedgerRow = (
  id: number,
  body: Record<string, unknown>,
  dryRun: boolean,
): Promise<LedgerWriteResult> =>
  sidecarFetch<LedgerWriteResult>(`/api/ledger/transactions/${id}`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...body, dry_run: dryRun }),
  });

export const deleteLedgerRow = (id: number, dryRun: boolean): Promise<LedgerWriteResult> =>
  sidecarFetch<LedgerWriteResult>(
    `/api/ledger/transactions/${id}?dry_run=${dryRun ? "true" : "false"}`,
    {
      method: "DELETE",
    },
  );

export const listPaperGap = (): Promise<PaperGapListing> =>
  sidecarFetch<PaperGapListing>("/api/ledger/paper-gap");

/** Books paper-only quantity into the journal. Preview with dryRun first; the pane confirms before the real run. */
export const syncPaperBook = (dryRun: boolean): Promise<PaperSyncResult> =>
  sidecarFetch<PaperSyncResult>("/api/ledger/paper-sync", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ dry_run: dryRun }),
  });

export const listManualDividends = (): Promise<{ rows: ManualDividend[]; total: number }> =>
  sidecarFetch<{ rows: ManualDividend[]; total: number }>("/api/ledger/dividends");

export const recordDividend = (
  body: Record<string, unknown>,
): Promise<{ row: ManualDividend }> =>
  sidecarFetch<{ row: ManualDividend }>("/api/ledger/dividends", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });

export const deleteDividend = (id: number): Promise<unknown> =>
  sidecarFetch<unknown>(`/api/ledger/dividends/${id}`, { method: "DELETE" });

export const fetchDividendIncome = (): Promise<DividendIncomeReport> =>
  sidecarFetch<DividendIncomeReport>("/api/ledger/income");
