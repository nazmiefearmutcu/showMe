import { describe, expect, it } from "vitest";
import { buildTradeCsv } from "./TXNS.csv";
import {
  collapseSaleGroups,
  describeImpact,
  editBody,
  emptyTicket,
  ledgerCsvRows,
  LEDGER_CSV_HEADER,
  methodsFor,
  ticketBody,
  ticketFromEntry,
  validateTicket,
} from "./TXNS.ledger";
import type { LedgerEntry, LedgerImpact } from "@/lib/ledger";
import type { StateTrade } from "@/lib/state";

const sample: StateTrade[] = [
  {
    id: 1,
    trade_id: "t1",
    symbol: "AAPL",
    side: "LONG",
    quantity: 10,
    entry_price: 180,
    exit_price: 195,
    realized_pnl: 150,
    opened_at: "2026-04-01T10:00:00Z",
    closed_at: "2026-04-15T16:00:00Z",
    mode: "read_only",
    source: "showme_import",
  },
  {
    id: 2,
    trade_id: "t,with,commas",
    symbol: "MSFT",
    side: "SHORT",
    quantity: 5,
    realized_pnl: -50,
    mode: "writable",
  },
];

describe("TXNS buildTradeCsv", () => {
  it("emits the canonical header row", () => {
    const lines = buildTradeCsv([]).split("\n");
    expect(lines[0]).toBe(
      "trade_id,symbol,side,quantity,entry_price,exit_price,realized_pnl,opened_at,closed_at,mode,source",
    );
  });

  it("renders a fully-populated row with raw numeric cells", () => {
    const lines = buildTradeCsv([sample[0]]).split("\n");
    expect(lines[1]).toBe(
      "t1,AAPL,LONG,10,180,195,150,2026-04-01T10:00:00Z,2026-04-15T16:00:00Z,read_only,showme_import",
    );
  });

  it("RFC4180 escapes commas inside trade_id", () => {
    const lines = buildTradeCsv([sample[1]]).split("\n");
    expect(lines[1].startsWith('"t,with,commas",MSFT,SHORT,5,,,-50,,,writable')).toBe(true);
  });
});

const TODAY = "2026-11-29";

describe("TXNS ledger ticket validation", () => {
  it("accepts a complete buy and produces the server body", () => {
    const form = { ...emptyTicket("buy", TODAY), symbol: " aapl ", quantity: "10", price: "0", date: "2024-01-15" };
    expect(validateTicket(form, TODAY)).toEqual({});
    expect(ticketBody(form)).toMatchObject({
      kind: "buy",
      symbol: "AAPL",
      date: "2024-01-15",
      quantity: 10,
      price: 0,
      account: "main",
    });
  });

  it("requires a positive quantity and a non-negative price", () => {
    const errors = validateTicket(
      { ...emptyTicket("sell", TODAY), symbol: "AAPL", date: "2025-01-01", quantity: "0", price: "-1" },
      TODAY,
    );
    expect(errors.quantity).toMatch(/greater than zero/);
    expect(errors.price).toMatch(/zero or greater/);
  });

  it("rejects a missing trade date and a future trade date", () => {
    expect(validateTicket({ ...emptyTicket("close", TODAY), symbol: "AAPL", price: "1", date: "" }, TODAY).date).toMatch(/required/);
    expect(
      validateTicket({ ...emptyTicket("close", TODAY), symbol: "AAPL", price: "1", date: "2026-12-01" }, TODAY).date,
    ).toMatch(/future/);
  });

  it("checks the split ratio and rejects ratio 1", () => {
    const base = { ...emptyTicket("split", TODAY), symbol: "NVDA", date: "2024-06-10" };
    expect(validateTicket({ ...base, ratio: "1" }, TODAY).ratio).toMatch(/not 1/);
    expect(validateTicket({ ...base, ratio: "0.5" }, TODAY)).toEqual({});
    expect(ticketBody({ ...base, ratio: "10" })).toMatchObject({ kind: "split", ratio: 10 });
  });

  it("needs lot ids for SPECIFIC sells and sends them as a list", () => {
    const base = { ...emptyTicket("sell", TODAY), symbol: "MSFT", date: "2025-01-02", quantity: "2", price: "5", method: "SPECIFIC" };
    expect(validateTicket(base, TODAY).lot_ids).toMatch(/at least one/);
    expect(ticketBody({ ...base, lot_ids: "a1, b2 ," })).toMatchObject({ method: "SPECIFIC", lot_ids: ["a1", "b2"] });
  });

  it("enforces the notes length cap", () => {
    const form = { ...emptyTicket("buy", TODAY), symbol: "AAPL", quantity: "1", price: "1", date: "2024-01-01", notes: "x".repeat(281) };
    expect(validateTicket(form, TODAY).notes).toMatch(/280/);
  });

  it("edits send only the fields that the row kind allows", () => {
    const entry: LedgerEntry = {
      id: 7, kind: "buy", date: "2024-01-15", symbol: "AAPL", account: "main", quantity: 10, price: 100,
      ratio: null, lot_id: "lot7", group_id: null, notes: "old", source: "manual", open_remaining: 10,
      realized_pnl: null, holding_days: null, term: null, lot_price: null,
    };
    const form = { ...ticketFromEntry(entry), price: "105" };
    expect(editBody(form)).toEqual({ date: "2024-01-15", notes: "old", account: "main", quantity: 10, price: 105 });
    const splitEntry = { ...entry, id: 8, kind: "split" as const, ratio: 2, quantity: null, price: null };
    // A split has no account in the journal, so the PUT must not send one (the backend refuses it).
    expect(editBody(ticketFromEntry(splitEntry))).toEqual({ date: "2024-01-15", notes: "old", ratio: 2 });
  });

  it("describes a previewed impact in plain lines", () => {
    const impact: LedgerImpact = {
      symbols: {
        AAPL: {
          before: { open_quantity: 10, open_cost: 1000, open_lots: [] },
          after: { open_quantity: 6, open_cost: 600, open_lots: [] },
        },
      },
      realized_pnl_delta: 80,
      new_sales: [{ symbol: "AAPL", lot_id: "lot1", qty: 4, sale_price: 120, realized_pnl: 80, term: "short", holding_days: 40 }],
    };
    const lines = describeImpact(impact);
    expect(lines[0]).toBe("AAPL: open quantity 10 → 6");
    expect(lines).toContain("Realized P&L change: +80.00");
    expect(lines.some((line) => line.includes("lot1"))).toBe(true);
    expect(describeImpact(null)).toEqual([]);
  });

  it("exports the full ledger with the canonical header and no invented values", () => {
    expect(LEDGER_CSV_HEADER[0]).toBe("id");
    const rows = ledgerCsvRows([
      {
        id: 2, kind: "sell", date: "2025-03-03", symbol: "AAPL", account: "main", quantity: 4, price: 120,
        ratio: null, lot_id: "lot1", group_id: "g1", notes: "", source: "manual", open_remaining: null,
        realized_pnl: 80, holding_days: 400, term: "long", lot_price: 100,
      },
      {
        id: 1, kind: "buy", date: "2024-01-15", symbol: "AAPL", account: "main", quantity: 10, price: 100,
        ratio: null, lot_id: "lot1", group_id: null, notes: "", source: "manual", open_remaining: 6,
        realized_pnl: null, holding_days: null, term: null, lot_price: null,
      },
    ]);
    expect(rows.map((r) => r[0])).toEqual([1, 2]);
    expect(rows[1][11]).toBe(80);
    expect(rows[0][11]).toBeNull();
  });

  it("collapses the journal rows of one sale into a single grid row with summed quantity and P&L", () => {
    const base: LedgerEntry = {
      id: 0, kind: "sell", date: "2025-03-03", symbol: "AAPL", account: "main", quantity: 0, price: 130,
      ratio: null, lot_id: null, group_id: null, notes: "", source: "manual", open_remaining: null,
      realized_pnl: 0, holding_days: 400, term: "long", lot_price: 100,
    };
    const rows = collapseSaleGroups([
      { ...base, id: 5, quantity: 6, lot_id: "b", group_id: "g1", realized_pnl: 180, lot_price: 110 },
      { ...base, id: 4, quantity: 4, lot_id: "a", group_id: "g1", realized_pnl: 120, lot_price: 100, term: "short", holding_days: 40 },
      { ...base, id: 1, kind: "buy", quantity: 10, price: 100, group_id: null, realized_pnl: null, lot_price: null, holding_days: null, term: null, open_remaining: 0 },
    ]);
    expect(rows).toHaveLength(2);
    const sale = rows[0];
    expect(sale.lots).toBe(2);
    expect(sale.rowIds).toEqual([5, 4]);
    expect(sale.quantity).toBe(10);
    expect(sale.realized_pnl).toBe(300);
    expect(sale.term).toBeNull();
    expect(sale.lot_price).toBeNull();
    expect(rows[1]).toMatchObject({ id: 1, lots: 1, rowIds: [1] });
  });

  it("keeps realized P&L missing when any journal row of a sale has none", () => {
    const base: LedgerEntry = {
      id: 0, kind: "close", date: "2025-03-03", symbol: "AAPL", account: "main", quantity: 1, price: 130,
      ratio: null, lot_id: null, group_id: "g2", notes: "", source: "manual", open_remaining: null,
      realized_pnl: null, holding_days: null, term: null, lot_price: null,
    };
    const [row] = collapseSaleGroups([{ ...base, id: 7 }, { ...base, id: 6, realized_pnl: 5 }]);
    expect(row.lots).toBe(2);
    expect(row.realized_pnl).toBeNull();
  });

  it("sale edits never send an account, because a sale's lots belong to the account it was recorded in", () => {
    const sale: LedgerEntry = {
      id: 9, kind: "sell", date: "2025-03-03", symbol: "AAPL", account: "main", quantity: 4, price: 120,
      ratio: null, lot_id: "lot1", group_id: "g1", notes: "old", source: "manual", open_remaining: null,
      realized_pnl: 80, holding_days: 400, term: "long", lot_price: 100,
    };
    const body = editBody({ ...ticketFromEntry(sale), price: "125" });
    expect(body).toEqual({ date: "2025-03-03", notes: "old", quantity: 4, price: 125 });
    expect("account" in body).toBe(false);
  });
});

describe("TXNS ledger close and split tickets (review fixes)", () => {
  const TODAY_ = "2025-06-01";

  it("a close offers no SPECIFIC method and a close with SPECIFIC is refused, not silently FIFO", () => {
    expect(methodsFor("close")).not.toContain("SPECIFIC");
    expect(methodsFor("sell")).toContain("SPECIFIC");
    const form = { ...emptyTicket("close", TODAY_), symbol: "AAPL", price: "130", date: "2025-03-03", method: "SPECIFIC" };
    expect(validateTicket(form, TODAY_).method).toMatch(/cannot use SPECIFIC/);
    expect(validateTicket({ ...form, method: "HIFO" }, TODAY_)).toEqual({});
    expect(ticketBody({ ...form, method: "HIFO" })).toMatchObject({ kind: "close", method: "HIFO" });
  });

  it("a split edit sends only the ratio, date and notes the journal lets a split change", () => {
    const form = { ...emptyTicket("split", TODAY_), symbol: "NVDA", ratio: "10", date: "2024-06-10", account: "other", notes: "n" };
    expect(editBody(form)).toEqual({ date: "2024-06-10", notes: "n", ratio: 10 });
  });
});
