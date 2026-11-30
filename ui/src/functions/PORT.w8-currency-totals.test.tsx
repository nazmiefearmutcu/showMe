/**
 * PORT wave 8: connected-broker totals never add rows in different currencies.
 * A mixed-currency surfaced book withholds its money totals (the missing mark, not a bare
 * sum) and hides the class breakdown. A single-currency book still shows its total in that
 * currency.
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

function group(currency: string | undefined, symbol: string, quantity: number) {
  return {
    credential_id: `cred-${symbol}`,
    exchange_id: "ibkr",
    account_label: `acct-${symbol}`,
    permissions: ["read"],
    error: null,
    orders: [],
    account: {
      equity: 1000,
      cash: 0,
      buying_power: 0,
      ...(currency === undefined ? {} : { currency }),
    },
    positions: [{ symbol, side: "long", quantity, entry_price: 100, current_price: 110 }],
  };
}

function headline(container: HTMLElement): string {
  return (
    container.querySelector(".port-terminal-summary__primary strong")?.textContent ?? ""
  );
}

// A local book with no positions, so the view surfaces the connected-broker rows.
const EMPTY_BOOK = { status: "ready", ccy: "USD", positions: [], totals: {} };

beforeEach(() => {
  usePortfolioStore.setState({
    groups: [],
    totals: {},
    loading: false,
    error: null,
    lastFetchedAt: null,
    selectedCredentialIds: null,
    includeOrders: false,
  } as never);
  useExchangeStore.setState({
    catalog: [],
    credentials: [{ id: "c1" }] as never,
    selectedExchangeId: null,
    catalogLoading: false,
    credentialsLoading: false,
    error: null,
  });
  vi.restoreAllMocks();
});

describe("PORT surfaced broker totals across currencies", () => {
  it("withholds the headline total when broker rows mix currencies", () => {
    usePortfolioStore.setState({
      groups: [group("EUR", "SAP", 2), group("USD", "AAPL", 3)] as never,
    });
    mockFunction({ data: EMPTY_BOOK, sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    const value = headline(container);
    expect(value).not.toMatch(/\d/);
    expect(value).not.toMatch(/[€$]/);
  });

  it("withholds cost basis and cash when broker rows mix currencies", () => {
    usePortfolioStore.setState({
      groups: [group("EUR", "SAP", 2), group("USD", "AAPL", 3)] as never,
    });
    mockFunction({ data: EMPTY_BOOK, sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    const text = container.textContent ?? "";
    expect(text).toMatch(/Cost basis\s*—/);
    expect(text).toMatch(/Cash\s*—/);
  });

  it("hides the class breakdown and states why when currencies mix", () => {
    usePortfolioStore.setState({
      groups: [group("EUR", "SAP", 2), group("USD", "AAPL", 3)] as never,
    });
    mockFunction({ data: EMPTY_BOOK, sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    expect(container.querySelectorAll(".port-class-card").length).toBe(0);
    expect(
      container.querySelector('[data-testid="port-broker-surfaced-note"]')?.textContent ??
        "",
    ).toMatch(/several currencies/);
  });

  it("shows the headline total in the shared currency when every broker row uses one currency", () => {
    usePortfolioStore.setState({
      groups: [group("EUR", "SAP", 2), group("EUR", "BMW", 3)] as never,
    });
    mockFunction({ data: EMPTY_BOOK, sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    // Market value 2 * 110 + 3 * 110 = 550 EUR.
    expect(headline(container)).toMatch(/€550/);
    expect(headline(container)).not.toMatch(/\$/);
  });

  it("withholds the total and weights when a surfaced row has no live price", () => {
    // SAP has an entry price but no live price: its market value is unknown, not its cost.
    const unpriced = {
      ...group("EUR", "SAP", 2),
      positions: [{ symbol: "SAP", side: "long", quantity: 2, entry_price: 100 }],
    };
    usePortfolioStore.setState({
      groups: [group("EUR", "BMW", 3), unpriced] as never,
    });
    mockFunction({ data: EMPTY_BOOK, sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    expect(headline(container)).not.toMatch(/\d/);
    const text = container.textContent ?? "";
    expect(text).toMatch(/Cost basis\s*—/);
    expect(text).not.toMatch(/Largest\s*BMW\s*\d/);
  });

  it("withholds the total when a broker row has no declared currency", () => {
    usePortfolioStore.setState({
      groups: [group(undefined, "SAP", 2)] as never,
    });
    mockFunction({ data: EMPTY_BOOK, sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    expect(headline(container)).not.toMatch(/\d/);
  });
});
