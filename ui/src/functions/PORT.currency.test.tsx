/**
 * PORT currency: every total in the local book is shown in the book's base currency
 * (the payload ccy). It is never converted as USD, and an undeclared unit has no symbol.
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

const POSITIONS = [
  {
    symbol: "AAPL",
    asset_class: "EQUITY",
    quantity: 10,
    avg_cost: 100,
    last: 90,
    market_value: 900,
    unrealized_pnl: -100,
    weight: 1,
    currency: "EUR",
  },
];

function book(ccy: string | undefined) {
  return {
    status: "ready",
    ...(ccy === undefined ? {} : { ccy }),
    positions: POSITIONS,
    totals: {
      market_value: 900,
      cost_basis: 1000,
      unrealized_pnl: -100,
      n_positions: 1,
      cash: 220,
      total_equity: 1120,
    },
    by_asset_class: { EQUITY: 900 },
  };
}

function headline(container: HTMLElement): string {
  return (
    container.querySelector(".port-terminal-summary__primary strong")?.textContent ?? ""
  );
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

describe("PORT totals currency", () => {
  it("shows the headline in the base currency, not as dollars", () => {
    mockFunction({ data: book("EUR"), sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    expect(headline(container)).toMatch(/€/);
    expect(headline(container)).not.toMatch(/\$/);
  });

  it("treats a book without a base currency as USD", () => {
    mockFunction({ data: book(undefined), sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    expect(headline(container)).toMatch(/\$/);
  });

  it("writes cost basis and cash in the base currency", () => {
    mockFunction({ data: book("EUR"), sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    const text = container.textContent ?? "";
    expect(text).toMatch(/Cost basis/);
    expect(text).not.toMatch(/\$1(\.\d+)?K/);
  });
});

describe("PORT command bar currency", () => {
  function account(currency: string | undefined, equity: number) {
    return {
      credential_id: `cred-${equity}`,
      exchange_id: "ibkr",
      account_label: "main",
      permissions: ["read"],
      error: null,
      account: { equity, cash: 0, buying_power: 0, ...(currency === undefined ? {} : { currency }) },
      positions: [],
      orders: [],
    };
  }

  it("shows broker equity in the account's declared currency", () => {
    useExchangeStore.setState({ credentials: [{ id: "c1" }] as never });
    usePortfolioStore.setState({ groups: [account("EUR", 1000)] as never });
    mockFunction({ data: book("EUR"), sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    expect(container.textContent ?? "").toMatch(/Broker equity\s*€1K/);
  });

  it("never assumes dollars for an account with no declared currency", () => {
    useExchangeStore.setState({ credentials: [{ id: "c1" }] as never });
    usePortfolioStore.setState({ groups: [account(undefined, 1000)] as never });
    mockFunction({ data: book("EUR"), sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    const text = container.textContent ?? "";
    expect(text).toMatch(/Broker equity\s*1K/);
    expect(text).not.toMatch(/Broker equity\s*\$/);
  });

  it("shows a gap, not a zero, for broker equity when no account is connected", () => {
    useExchangeStore.setState({ credentials: [{ id: "c1" }] as never });
    usePortfolioStore.setState({ groups: [] });
    mockFunction({ data: book("EUR"), sources: ["portfolio_state"] });
    const { container } = render(<PORTPane code="PORT" />);
    expect(container.textContent ?? "").toMatch(/Broker equity\s*—/);
  });
});
