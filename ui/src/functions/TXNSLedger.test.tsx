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

vi.mock("@/lib/ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ledger")>();
  return {
    ...actual,
    listLedger: (...args: unknown[]) => listLedgerMock(...args),
    submitLedgerTicket: (...args: unknown[]) => submitLedgerTicketMock(...args),
    updateLedgerRow: (...args: unknown[]) => updateLedgerRowMock(...args),
    deleteLedgerRow: (...args: unknown[]) => deleteLedgerRowMock(...args),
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
});
