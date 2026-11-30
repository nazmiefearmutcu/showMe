/**
 * PORT: an amount with no declared currency is an unverified unit. It is shown as a plain number,
 * never converted or labelled as dollars, and it makes the view total unlabelled as well.
 */
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PORTPane } from "./PORT";
import { usePortfolioStore } from "@/lib/portfolio-store";
import { useExchangeStore } from "@/lib/exchange-store";
import * as useFunctionModule from "@/lib/useFunction";

function mockFunction(data: unknown) {
  vi.spyOn(useFunctionModule, "useFunction").mockReturnValue({
    state: "ok",
    data: data as never,
    error: null,
    refetch: () => {},
  } as never);
}

function bookWithRow(rowCurrency: string | undefined) {
  return {
    status: "ready",
    ccy: "EUR",
    positions: [
      {
        symbol: "XYZ",
        asset_class: "EQUITY",
        quantity: 10,
        avg_cost: 100,
        last: 90,
        market_value: 4321,
        unrealized_pnl: -100,
        weight: 1,
        ...(rowCurrency === undefined ? {} : { currency: rowCurrency }),
      },
    ],
    totals: {
      market_value: 4321,
      cost_basis: 1000,
      unrealized_pnl: -100,
      n_positions: 1,
      cash: 0,
      total_equity: 4321,
    },
    by_asset_class: { EQUITY: 4321 },
  };
}

beforeEach(() => {
  usePortfolioStore.setState({
    groups: [],
    totals: {},
    loading: false,
    error: null,
    lastFetchedAt: null,
    selectedCredentialIds: null,
    includeOrders: false,
  });
  useExchangeStore.setState({
    catalog: [],
    credentials: [],
    selectedExchangeId: null,
    catalogLoading: false,
    credentialsLoading: false,
    error: null,
  });
  vi.restoreAllMocks();
});

describe("PORT unverified position units", () => {
  it("shows a row with no declared currency as a plain number, never with a dollar sign", () => {
    mockFunction({ data: bookWithRow(undefined), sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    const text = container.textContent ?? "";
    // The row amount is a bare number after its neighbouring cell's em-dash, with no symbol.
    expect(text).toMatch(/—4\.32K/);
    expect(text).not.toMatch(/\$4\.32K/);
  });

  it("shows the same row in its declared currency when a code is present", () => {
    mockFunction({ data: bookWithRow("GBP"), sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    expect(container.textContent ?? "").toMatch(/£4.32K/);
  });
});
