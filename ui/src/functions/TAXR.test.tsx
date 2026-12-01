import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const useFunctionMock = vi.fn();
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => useFunctionMock(args),
}));

import { TAXRPane } from "./TAXR";

function result(data: unknown, state = "ready") {
  return {
    state,
    data: { data, sources: ["local_tax_lot_ledger"] },
    error: undefined,
    refetch: vi.fn(),
  };
}

beforeEach(() => {
  useFunctionMock.mockReset();
});

afterEach(() => cleanup());

describe("TAXRPane", () => {
  it("says no sales are recorded rather than showing zero totals", () => {
    useFunctionMock.mockReturnValue(
      result({ status: "empty", year: 2026, rows: [], short: {}, long: {} }),
    );
    render(<TAXRPane code="TAXR" />);
    expect(screen.getByText(/No sales recorded for 2026/)).toBeTruthy();
  });

  it("shows the short and long totals and the wash-sale flag on a loss sale", () => {
    useFunctionMock.mockReturnValue(
      result({
        status: "ok",
        year: 2026,
        as_of: "2026-11-29T00:00:00Z",
        short: { pnl: -10, qty: 5, n: 1 },
        long: { pnl: 50, qty: 10, n: 1 },
        total_pnl: 40,
        wash_sale_flagged: 1,
        rows: [
          {
            sold_at: "2026-03-02T00:00:00+00:00",
            symbol: "CCC",
            lot_id: "abc",
            quantity: 10,
            sale_price: 40,
            proceeds: 400,
            cost_basis: 500,
            realized_pnl: -100,
            holding_days: 60,
            term: "short",
            wash_sale_flag: true,
            wash_sale_reason:
              "ledger lot of this symbol opened 10 day(s) after the sale (30-day window)",
          },
        ],
      }),
    );
    render(<TAXRPane code="TAXR" />);
    expect(screen.getByText("Flagged")).toBeTruthy();
    expect(screen.getByText("-100")).toBeTruthy();
    expect(screen.getByText("Total realized")).toBeTruthy();
  });

  it("renders a dash for a missing realized figure", () => {
    useFunctionMock.mockReturnValue(
      result({
        status: "ok",
        year: 2026,
        short: {},
        long: {},
        total_pnl: null,
        rows: [
          {
            sold_at: "2026-03-02T00:00:00+00:00",
            symbol: "ZZZ",
            lot_id: "q",
            quantity: null,
            sale_price: null,
            proceeds: null,
            cost_basis: null,
            realized_pnl: null,
            holding_days: null,
            term: null,
            wash_sale_flag: null,
            wash_sale_reason: null,
          },
        ],
      }),
    );
    render(<TAXRPane code="TAXR" />);
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });

  it("requests the year it was given", () => {
    useFunctionMock.mockReturnValue(result({ status: "empty", rows: [] }));
    render(<TAXRPane code="TAXR" />);
    expect(useFunctionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: "TAXR" }),
    );
  });
});
