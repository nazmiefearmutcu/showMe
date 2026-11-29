/**
 * DVD portfolio income panel — honesty and recording contracts.
 *
 * Pins: an unknown income renders "—", never 0; a partial total names the missing symbol;
 * the yield cards show the backend percentages; recording validates the amount before any
 * write and sends only the typed fields (no source tag from the client); a manual row is
 * deleted only after confirmation.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DividendIncomeReport, ManualDividend } from "@/lib/ledger";

const fetchIncomeMock = vi.fn();
const listManualMock = vi.fn();
const recordMock = vi.fn();
const deleteMock = vi.fn();
const confirmMock = vi.fn();

vi.mock("@/lib/ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ledger")>();
  return {
    ...actual,
    fetchDividendIncome: (...args: unknown[]) => fetchIncomeMock(...args),
    listManualDividends: (...args: unknown[]) => listManualMock(...args),
    recordDividend: (...args: unknown[]) => recordMock(...args),
    deleteDividend: (...args: unknown[]) => deleteMock(...args),
  };
});

vi.mock("@/lib/confirm", () => ({
  confirmAction: (...args: unknown[]) => confirmMock(...args),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return { ...actual, BarChart: () => null };
});

import { DividendIncomePanel } from "./DVD.income";

function report(overrides: Partial<DividendIncomeReport> = {}): DividendIncomeReport {
  return {
    as_of: "2026-11-29T10:00:00+00:00",
    ttm_from: "2025-11-29",
    ttm_to: "2026-11-29",
    basis: "Dividends per share x units held before each ex-date.",
    currency_note: "Amounts are summed as recorded.",
    income_ttm: 75,
    yield_on_cost_pct: 2.5,
    yield_on_market_pct: 1.25,
    yield_basis: {
      symbols: ["AAPL"],
      cost_basis: 3000,
      market_value: 6000,
      market_value_missing: [],
    },
    monthly: [{ month: "2026-11", income: 75, payments: 1 }],
    by_symbol: [
      {
        symbol: "AAPL",
        status: "live",
        reason: null,
        fetched_at: null,
        shares_now: 10,
        cost_basis: 1000,
        ttm_income: 75,
        payments_ttm: 3,
        sources: ["yfinance"],
      },
    ],
    events: [
      {
        symbol: "AAPL",
        ex_date: "2026-11-01",
        amount_per_share: 0.25,
        shares: 10,
        income: 2.5,
        source: "yfinance",
      },
    ],
    missing_symbols: [],
    stale_symbols: [],
    complete: true,
    reason: null,
    sources: ["local_tax_lot_ledger", "manual", "yfinance"],
    ...overrides,
  };
}

const MANUAL: ManualDividend = {
  id: 4,
  symbol: "MSFT",
  ex_date: "2026-08-10",
  amount_per_share: 0.75,
  shares: null,
  source: "manual",
  account: "main",
  notes: "",
  fetched_at: null,
};

beforeEach(() => {
  fetchIncomeMock.mockReset().mockResolvedValue(report());
  listManualMock.mockReset().mockResolvedValue({ rows: [MANUAL], total: 1 });
  recordMock.mockReset().mockResolvedValue({ row: MANUAL });
  deleteMock.mockReset().mockResolvedValue({ ok: true });
  confirmMock.mockReset().mockResolvedValue(true);
});

afterEach(() => cleanup());

describe("DividendIncomePanel", () => {
  it("renders the income and yields from the report with their basis", async () => {
    render(<DividendIncomePanel />);
    expect(await screen.findByLabelText("Dividend income summary")).toBeTruthy();
    expect(screen.getAllByText("75").length).toBeGreaterThan(0);
    expect(screen.getByText("2.50%")).toBeTruthy();
    expect(screen.getByText("1.25%")).toBeTruthy();
    expect(screen.getByTestId("dividend-income-basis").textContent).toContain(
      "Sources: local_tax_lot_ledger",
    );
    expect(screen.getByLabelText("Dividend income by symbol")).toBeTruthy();
  });

  it("shows an unknown income as a dash and names the missing history instead of a zero", async () => {
    fetchIncomeMock.mockResolvedValueOnce(
      report({
        income_ttm: null,
        yield_on_cost_pct: null,
        yield_on_market_pct: null,
        complete: false,
        missing_symbols: ["AAPL"],
        reason: "no dividend history for AAPL; their income is left out of the totals",
        by_symbol: [
          {
            symbol: "AAPL",
            status: "unavailable",
            reason: "yfinance down",
            fetched_at: null,
            shares_now: 10,
            cost_basis: 1000,
            ttm_income: null,
            payments_ttm: 0,
            sources: [],
          },
        ],
      }),
    );
    render(<DividendIncomePanel />);
    expect(
      await screen.findByText(
        /no dividend history for AAPL; their income is left out of the totals/,
      ),
    ).toBeTruthy();
    const summary = screen.getByLabelText("Dividend income summary");
    expect(summary.textContent).toContain("—");
    expect(summary.textContent).not.toContain("$0");
  });

  it("refuses to record a dividend without a positive amount and never calls the API", async () => {
    render(<DividendIncomePanel />);
    await screen.findByLabelText("Dividend income summary");
    fireEvent.click(screen.getByRole("tab", { name: /Record dividend/ }));
    fireEvent.change(screen.getByLabelText("Symbol"), { target: { value: "msft" } });
    fireEvent.click(screen.getByRole("button", { name: "Record dividend" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Amount per share must be greater than zero",
    );
    expect(recordMock).not.toHaveBeenCalled();
  });

  it("records a manual dividend with the typed fields and leaves shares empty for the ledger", async () => {
    render(<DividendIncomePanel />);
    await screen.findByLabelText("Dividend income summary");
    fireEvent.click(screen.getByRole("tab", { name: /Record dividend/ }));
    fireEvent.change(screen.getByLabelText("Symbol"), { target: { value: "msft" } });
    fireEvent.change(screen.getByLabelText("Ex-dividend date"), {
      target: { value: "2026-08-10" },
    });
    fireEvent.change(screen.getByLabelText("Amount per share"), {
      target: { value: "0.75" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record dividend" }));
    await waitFor(() => expect(recordMock).toHaveBeenCalledTimes(1));
    const body = recordMock.mock.calls[0][0] as Record<string, unknown>;
    expect(body).toMatchObject({
      symbol: "MSFT",
      ex_date: "2026-08-10",
      amount_per_share: 0.75,
    });
    expect(body.shares).toBeUndefined();
    expect(body).not.toHaveProperty("source");
    expect(await screen.findByText("Recorded MSFT dividend for 2026-08-10.")).toBeTruthy();
  });

  it("deletes a manual dividend only after the user confirms", async () => {
    confirmMock.mockResolvedValueOnce(false);
    render(<DividendIncomePanel />);
    await screen.findByLabelText("Dividend income summary");
    fireEvent.click(screen.getByRole("tab", { name: /Record dividend/ }));
    const del = await screen.findByRole("button", {
      name: "Delete manual MSFT dividend 2026-08-10",
    });
    fireEvent.click(del);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(deleteMock).not.toHaveBeenCalled();
    fireEvent.click(del);
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith(4));
  });
});
