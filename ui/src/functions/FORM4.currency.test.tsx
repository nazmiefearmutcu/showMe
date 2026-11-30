/**
 * FORM4 currency labels: insider amounts are shown in the unit the backend declares
 * (payload `currency`). A declared non-USD unit is shown in that unit; a missing declaration
 * is a plain number, never dollars.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FORM4Pane, planSummary } from "./FORM4";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

vi.mock("@/shell/SymbolBar", () => ({
  SymbolBar: () => null,
}));

function payload(currency: string | null | undefined) {
  const body: Record<string, unknown> = {
    status: "ok",
    data_mode: "live_official",
    symbol: "ASML",
    n: 2,
    rows: [
      {
        filingDate: "2026-09-03",
        insider: "Chief Executive",
        role: "CEO",
        transaction_type: "sell",
        shares: 1000,
        price: 100,
        filing_url: "https://www.sec.gov/Archives/edgar/data/1/f1.xml",
        source_mode: "yfinance_insider_transactions",
      },
      {
        filingDate: "2026-09-01",
        insider: "Chief Financial",
        role: "CFO",
        transaction_type: "buy",
        shares: 500,
        price: 80,
        filing_url: "https://www.sec.gov/Archives/edgar/data/1/f2.xml",
        source_mode: "yfinance_insider_transactions",
      },
    ],
    filings: [],
    by_month: [{ month: "2026-09", count: 2 }],
  };
  if (currency !== undefined) body.currency = currency;
  return { data: body };
}

function render4(currency: string | null | undefined) {
  mockFn.state = "ok";
  mockFn.data = payload(currency);
  mockFn.error = null;
  return render(<FORM4Pane code="FORM4" symbol="ASML" />);
}

afterEach(() => {
  cleanup();
  mockFn.state = "idle";
  mockFn.data = undefined;
});

describe("FORM4 pane: amounts use the declared currency", () => {
  it("labels monthly flow in the declared non-USD unit, never in dollars", () => {
    const { container } = render4("EUR");
    const text = container.textContent ?? "";
    expect(text).toContain("€");
    expect(text).not.toContain("$");
  });

  it("shows a USD declaration with the dollar symbol", () => {
    const { container } = render4("USD");
    expect(container.textContent ?? "").toContain("$");
  });

  it("shows an undeclared unit as a plain number with no symbol", () => {
    const { container } = render4(null);
    const text = container.textContent ?? "";
    expect(text).not.toContain("$");
    expect(text).not.toContain("€");
  });
});

describe("planSummary currency", () => {
  const p = {
    sales_count: 2,
    sales_value: 100000,
    sales_value_10b5_1: 40000,
    plan_share_pct: 40,
    flag_unknown_count: 0,
    unpriced_sales_count: 0,
  };

  it("names the declared unit", () => {
    expect(planSummary(p, "EUR")).toContain("€");
    expect(planSummary(p, "USD")).toContain("$");
  });

  it("never assumes dollars when the unit is undeclared", () => {
    const text = planSummary(p, null);
    expect(text).toContain("40.0% of sold value");
    expect(text).not.toContain("$");
  });
});
