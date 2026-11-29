/**
 * TXNS manual ledger panel — ticket, preview, save, edit, delete.
 *
 * Pins: Save stays disabled until the impact was previewed for the current inputs;
 * validation blocks the preview; edit writes through PUT semantics; delete previews
 * the impact inside its confirmation and only then removes the row.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LedgerEntry, LedgerWriteResult } from "@/lib/ledger";

const listLedgerMock = vi.fn();
const submitLedgerTicketMock = vi.fn();
const updateLedgerRowMock = vi.fn();
const deleteLedgerRowMock = vi.fn();
const confirmActionMock = vi.fn();
const listPaperGapMock = vi.fn();
const syncPaperBookMock = vi.fn();

vi.mock("@/lib/ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ledger")>();
  return {
    ...actual,
    listLedger: (...args: unknown[]) => listLedgerMock(...args),
    submitLedgerTicket: (...args: unknown[]) => submitLedgerTicketMock(...args),
    updateLedgerRow: (...args: unknown[]) => updateLedgerRowMock(...args),
    deleteLedgerRow: (...args: unknown[]) => deleteLedgerRowMock(...args),
    listPaperGap: (...args: unknown[]) => listPaperGapMock(...args),
    syncPaperBook: (...args: unknown[]) => syncPaperBookMock(...args),
  };
});

vi.mock("@/lib/confirm", () => ({
  confirmAction: (...args: unknown[]) => confirmActionMock(...args),
}));

import { TXNSLedger } from "./TXNSLedger";

const ENTRY: LedgerEntry = {
  id: 1,
  kind: "buy",
  date: "2024-01-15",
  symbol: "AAPL",
  account: "main",
  quantity: 10,
  price: 100,
  ratio: null,
  lot_id: "lot1",
  group_id: null,
  notes: "",
  source: "manual",
  open_remaining: 10,
  realized_pnl: null,
  holding_days: null,
  term: null,
  lot_price: null,
};

function previewResult(): LedgerWriteResult {
  return {
    ok: true,
    dry_run: true,
    rows: [],
    deleted: [],
    updated: [],
    impact: {
      symbols: {
        AAPL: {
          before: { open_quantity: 0, open_cost: 0, open_lots: [] },
          after: { open_quantity: 10, open_cost: 1000, open_lots: [] },
        },
      },
      realized_pnl_delta: 0,
      new_sales: [],
    },
  };
}

beforeEach(() => {
  listLedgerMock.mockReset().mockResolvedValue({ ok: true, rows: [ENTRY], total: 1 });
  submitLedgerTicketMock.mockReset().mockResolvedValue(previewResult());
  updateLedgerRowMock.mockReset().mockResolvedValue(previewResult());
  deleteLedgerRowMock.mockReset().mockResolvedValue({ ...previewResult(), impact: null });
  confirmActionMock.mockReset().mockResolvedValue(true);
  listPaperGapMock.mockReset().mockResolvedValue({
    ok: true, rows: [], total: 0, degraded: false, degraded_reason: null,
    source: "paper_book_vs_local_tax_lot_ledger", as_of: "2026-11-30T00:00:00Z",
  });
  syncPaperBookMock.mockReset();
});

afterEach(() => cleanup());

function fillBuy() {
  fireEvent.change(screen.getByLabelText("Symbol"), { target: { value: "aapl" } });
  fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "10" } });
  fireEvent.change(screen.getByLabelText("Price"), { target: { value: "100" } });
}

describe("TXNSLedger", () => {
  it("shows an honest empty state when the ledger has no rows", async () => {
    listLedgerMock.mockResolvedValueOnce({ ok: true, rows: [], total: 0 });
    render(<TXNSLedger />);
    expect(await screen.findByText("No manual ledger rows yet")).toBeTruthy();
  });

  it("lists rows and names the provenance of the book", async () => {
    render(<TXNSLedger />);
    expect(await screen.findByText("1 total")).toBeTruthy();
    expect(screen.getByLabelText("Manual ledger rows")).toBeTruthy();
    expect(screen.getByTestId("ledger-provenance").textContent).toContain(
      "local tax-lot ledger",
    );
    expect(screen.getByRole("button", { name: "Edit buy row 1 for AAPL" })).toBeTruthy();
  });

  it("blocks the preview with a visible problem when the ticket is invalid", async () => {
    render(<TXNSLedger />);
    await screen.findByText("1 total");
    fireEvent.click(screen.getByRole("button", { name: "Preview impact" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Symbol is required");
    expect(submitLedgerTicketMock).not.toHaveBeenCalled();
  });

  it("keeps Save disabled until the impact is previewed, then saves exactly the previewed ticket", async () => {
    render(<TXNSLedger />);
    await screen.findByText("1 total");
    fillBuy();
    const save = screen.getByRole("button", { name: "Save to ledger" });
    expect((save as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Preview impact" }));
    expect(await screen.findByLabelText("Lot impact preview")).toBeTruthy();
    expect(submitLedgerTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "buy", symbol: "AAPL", quantity: 10, price: 100 }),
      true,
    );
    expect(screen.getByText("AAPL: open quantity 0 → 10")).toBeTruthy();
    expect((save as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(save);
    await waitFor(() =>
      expect(submitLedgerTicketMock).toHaveBeenLastCalledWith(expect.anything(), false),
    );
    expect(await screen.findByText("Saved to the local ledger.")).toBeTruthy();
  });

  it("drops the preview as soon as an input changes", async () => {
    render(<TXNSLedger />);
    await screen.findByText("1 total");
    fillBuy();
    fireEvent.click(screen.getByRole("button", { name: "Preview impact" }));
    await screen.findByLabelText("Lot impact preview");
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "11" } });
    expect(screen.queryByLabelText("Lot impact preview")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Save to ledger" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("edits a row through the update path and keeps the kind locked", async () => {
    render(<TXNSLedger />);
    await screen.findByText("1 total");
    fireEvent.click(screen.getByRole("button", { name: "Edit buy row 1 for AAPL" }));
    expect(screen.getByText("Editing row 1")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Price"), { target: { value: "105" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview impact" }));
    await waitFor(() =>
      expect(updateLedgerRowMock).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ price: 105 }),
        true,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updateLedgerRowMock).toHaveBeenLastCalledWith(1, expect.anything(), false),
    );
  });

  it("previews a delete inside the confirmation and removes the row only after the user confirms", async () => {
    confirmActionMock.mockResolvedValueOnce(false);
    render(<TXNSLedger />);
    await screen.findByText("1 total");
    fireEvent.click(screen.getByRole("button", { name: "Delete buy row 1 for AAPL" }));
    await waitFor(() => expect(confirmActionMock).toHaveBeenCalledTimes(1));
    expect(deleteLedgerRowMock).toHaveBeenCalledWith(1, true);
    expect(deleteLedgerRowMock).not.toHaveBeenCalledWith(1, false);

    fireEvent.click(screen.getByRole("button", { name: "Delete buy row 1 for AAPL" }));
    await waitFor(() => expect(deleteLedgerRowMock).toHaveBeenCalledWith(1, false));
  });

  it("offers the full-ledger CSV export when rows exist", async () => {
    render(<TXNSLedger />);
    await screen.findByText("1 total");
    const exportButton = screen.getByRole("button", {
      name: "Export the full ledger as CSV",
    });
    expect((exportButton as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a sale spread over two lots as one row with summed quantity and P&L", async () => {
    const sale = (id: number, quantity: number, pnl: number): LedgerEntry => ({
      ...ENTRY, id, kind: "sell", date: "2025-03-03", quantity, price: 130, lot_id: `lot${id}`,
      group_id: "g1", open_remaining: null, realized_pnl: pnl, term: "long", lot_price: 100,
    });
    listLedgerMock.mockResolvedValueOnce({ ok: true, rows: [sale(3, 5, 150), sale(2, 10, 300), ENTRY], total: 3 });
    render(<TXNSLedger />);
    expect(await screen.findByText("3 total")).toBeTruthy();
    expect(screen.getByText("sell · 2 lots")).toBeTruthy();
    expect(screen.getByText("450")).toBeTruthy();
    expect(screen.getByText("15")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Edit sell across 2 lots for AAPL/ }).length).toBe(1);
  });

  it("deletes a whole sale in one confirmed action and says how many lots it touches", async () => {
    const sale = (id: number): LedgerEntry => ({
      ...ENTRY, id, kind: "sell", date: "2025-03-03", quantity: 5, price: 130, lot_id: `lot${id}`,
      group_id: "g1", open_remaining: null, realized_pnl: 10, term: "long", lot_price: 100,
    });
    listLedgerMock.mockResolvedValueOnce({ ok: true, rows: [sale(3), sale(2)], total: 2 });
    render(<TXNSLedger />);
    await screen.findByText("2 total");
    fireEvent.click(screen.getByRole("button", { name: "Delete sell across 2 lots for AAPL" }));
    await waitFor(() => expect(confirmActionMock).toHaveBeenCalledTimes(1));
    const body = String(confirmActionMock.mock.calls[0][0].body);
    expect(body).toContain("all 2 lot rows");
    expect(deleteLedgerRowMock).toHaveBeenCalledWith(3, true);
    await waitFor(() => expect(deleteLedgerRowMock).toHaveBeenCalledWith(3, false));
  });

  it("lists paper positions the ledger does not hold and imports them only after a confirmed dry run", async () => {
    const gap = {
      symbol: "LEGA", account: "main", paper_quantity: 4, ledger_quantity: 0, missing_quantity: 4,
      avg_cost: 10, opened_at: null, opened_at_known: false,
    };
    listPaperGapMock.mockResolvedValue({
      ok: true, rows: [gap], total: 1, degraded: false, degraded_reason: null,
      source: "paper_book_vs_local_tax_lot_ledger", as_of: "2026-11-30T00:00:00Z",
    });
    const imported = [{ symbol: "LEGA", account: "main", quantity: 4, avg_cost: 10, lot_id: null, dry_run: true, impact: null }];
    syncPaperBookMock
      .mockResolvedValueOnce({ ok: true, dry_run: true, imported, total: 1, source: "x" })
      .mockResolvedValueOnce({ ok: true, dry_run: false, imported, total: 1, source: "x" });
    render(<TXNSLedger />);
    expect(await screen.findByText("1 paper position not in the ledger yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Import at average cost" }));
    await waitFor(() => expect(confirmActionMock).toHaveBeenCalledTimes(1));
    expect(syncPaperBookMock).toHaveBeenNthCalledWith(1, true);
    expect(syncPaperBookMock).toHaveBeenNthCalledWith(2, false);
    expect(await screen.findByText("Imported 1 paper position into the ledger.")).toBeTruthy();
  });

  it("does not import paper positions when the confirmation is declined", async () => {
    listPaperGapMock.mockResolvedValue({
      ok: true, rows: [{ symbol: "LEGA", account: "main", paper_quantity: 4, ledger_quantity: 0, missing_quantity: 4, avg_cost: 10, opened_at: null, opened_at_known: false }],
      total: 1, degraded: false, degraded_reason: null, source: "x", as_of: "t",
    });
    syncPaperBookMock.mockResolvedValueOnce({ ok: true, dry_run: true, imported: [], total: 1, source: "x" });
    confirmActionMock.mockResolvedValueOnce(false);
    render(<TXNSLedger />);
    await screen.findByText("1 paper position not in the ledger yet");
    fireEvent.click(screen.getByRole("button", { name: "Import at average cost" }));
    await waitFor(() => expect(confirmActionMock).toHaveBeenCalledTimes(1));
    expect(syncPaperBookMock).toHaveBeenCalledTimes(1);
    expect(syncPaperBookMock).toHaveBeenCalledWith(true);
  });

  it("Ctrl+S previews the ticket first and then saves exactly that preview", async () => {
    render(<TXNSLedger />);
    await screen.findByText("1 total");
    fillBuy();
    const section = screen.getByLabelText("Manual ledger");
    fireEvent.keyDown(section, { key: "s", ctrlKey: true });
    expect(await screen.findByLabelText("Lot impact preview")).toBeTruthy();
    expect(submitLedgerTicketMock).toHaveBeenLastCalledWith(expect.anything(), true);
    fireEvent.keyDown(section, { key: "s", ctrlKey: true });
    await waitFor(() =>
      expect(submitLedgerTicketMock).toHaveBeenLastCalledWith(expect.anything(), false),
    );
  });

  it("Ctrl+B switches the ticket to a buy and moves focus to the symbol field", async () => {
    render(<TXNSLedger />);
    await screen.findByText("1 total");
    fireEvent.click(screen.getByRole("radio", { name: "Sell" }));
    expect(screen.getByLabelText("Lot method")).toBeTruthy();
    fireEvent.keyDown(screen.getByLabelText("Manual ledger"), { key: "b", ctrlKey: true });
    expect(screen.getByRole("radio", { name: "Buy" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByLabelText("Lot method")).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("Symbol"));
  });
});
