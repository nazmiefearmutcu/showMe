/**
 * PORT value unit: a local-book row keeps its own currency, but its market value and P&L are
 * expressed in the book's base currency (the backend's value_ccy, converted by fx_rate). The MV
 * cell and the live overlay must use that unit, never the row's native currency.
 */
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PORTPane, overlayLivePositions } from "./PORT";
import { usePortfolioStore } from "@/lib/portfolio-store";
import { useExchangeStore } from "@/lib/exchange-store";
import * as useFunctionModule from "@/lib/useFunction";

type Positions = Parameters<typeof overlayLivePositions>[0];

function mockFunction(data: unknown) {
  vi.spyOn(useFunctionModule, "useFunction").mockReturnValue({
    state: "ok",
    data: data as never,
    error: null,
    refetch: () => {},
  } as never);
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

/** A TRY holding in a EUR book: 10 units at 100 TRY, valued 30 EUR at 0.03 EUR per TRY. */
const TRY_ROW = {
  symbol: "BIST",
  asset_class: "EQUITY",
  quantity: 10,
  avg_cost: 100,
  last: 100,
  market_value: 30,
  unrealized_pnl: 0,
  weight: 1,
  currency: "TRY",
  value_ccy: "EUR",
  fx_rate: 0.03,
} as unknown as Positions[number];

describe("overlayLivePositions value unit", () => {
  it("converts a live price in the row's currency into the value currency", () => {
    const out = overlayLivePositions([TRY_ROW], { BIST: { price: 110, ts: 1 } }, undefined);
    const row = out[0];
    // 10 units * 110 TRY * 0.03 = 33 EUR; cost 10 * 100 TRY * 0.03 = 30 EUR; P&L 3 EUR.
    expect(row.market_value).toBeCloseTo(33, 10);
    expect(row.unrealized_pnl).toBeCloseTo(3, 10);
  });

  it("keeps the snapshot when the row has no FX rate, never mixing units", () => {
    const noRate = { ...TRY_ROW, fx_rate: null } as unknown as Positions[number];
    const out = overlayLivePositions([noRate], { BIST: { price: 110, ts: 1 } }, undefined);
    expect(out[0].market_value).toBe(30);
    expect(out[0].unrealized_pnl).toBe(0);
  });

  it("leaves a same-currency row's live value unchanged", () => {
    const usd = {
      ...TRY_ROW,
      currency: "USD",
      value_ccy: undefined,
      fx_rate: undefined,
    } as unknown as Positions[number];
    const out = overlayLivePositions([usd], { BIST: { price: 110, ts: 1 } }, undefined);
    expect(out[0].market_value).toBeCloseTo(1100, 10);
  });
});

describe("PORT row market value currency", () => {
  it("labels a row's market value in the base currency, not the native currency", () => {
    mockFunction({
      data: {
        status: "ready",
        ccy: "EUR",
        positions: [TRY_ROW],
        totals: {
          market_value: 30,
          cost_basis: 30,
          unrealized_pnl: 0,
          n_positions: 1,
          cash: 0,
        },
        by_asset_class: { EQUITY: 30 },
      },
      sources: ["portfolio_state"],
    });
    const { container } = render(<PORTPane code="PORT" />);
    const text = container.textContent ?? "";
    expect(text).toMatch(/€30/);
    expect(text).not.toMatch(/TRY\s*30/);
  });
});
