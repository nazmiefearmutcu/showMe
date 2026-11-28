import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { PortfolioGroup } from "@/lib/portfolio-store";
import { useTradingStore } from "@/lib/trading-store";
import { ChartPositionCard, positionPnl } from "./ChartPositionCard";

function group(partial: Partial<PortfolioGroup>): PortfolioGroup {
  return {
    credential_id: "c1",
    exchange_id: "binance",
    account_label: "main",
    permissions: ["read", "trade"],
    account: null,
    positions: [],
    orders: [],
    error: null,
    ...partial,
  };
}

afterEach(() => {
  useTradingStore.setState({
    ticket: null,
    pendingConfirm: null,
    submitting: false,
    lastResult: null,
  });
  window.localStorage.clear();
});

describe("positionPnl", () => {
  it("marks against the live price, then the broker mark, and says which", () => {
    const pos = {
      symbol: "BTC/USDT",
      side: "long",
      quantity: 2,
      entry_price: 100,
      current_price: 90,
    };
    expect(positionPnl(pos, 110)).toMatchObject({
      side: "long",
      pnl: 20,
      pct: 10,
      markSource: "live",
    });
    expect(positionPnl(pos, null)).toMatchObject({
      pnl: -20,
      pct: -10,
      markSource: "broker",
    });
    expect(positionPnl({ ...pos, current_price: null }, null)).toMatchObject({
      pnl: null,
      markSource: null,
    });
    expect(positionPnl({ ...pos, side: "short" }, 110)).toMatchObject({
      pnl: -20,
      pct: -10,
    });
    expect(positionPnl({ ...pos, entry_price: null }, 110)).toBeNull();
  });
});

describe("ChartPositionCard", () => {
  it("shows the position with live P&L and stages a close behind the confirm modal", () => {
    const g = group({
      positions: [{ symbol: "BTC/USDT", side: "long", quantity: 0.5, entry_price: 60000 }],
    });
    render(
      <ChartPositionCard
        scope="GP"
        positions={[{ group: g, position: g.positions[0] }]}
        livePrice={63000}
      />,
    );
    expect(screen.getByTestId("chart-position-total")).toHaveTextContent("+1,500.00");
    fireEvent.click(screen.getByTestId("chart-position-close"));
    expect(useTradingStore.getState().pendingConfirm).toMatchObject({
      kind: "close",
      origin: "chart",
      accountLabel: "main",
      payload: { symbol: "BTC/USDT", side: "sell", quantity: 0.5, order_type: "market" },
    });
    expect(screen.getByTestId("confirm-modal-body")).toBeInTheDocument();
  });

  it("offers no Close on a read-only connection and renders nothing without a priced position", () => {
    const ro = group({
      permissions: ["read"],
      positions: [{ symbol: "AAPL", side: "buy", quantity: 3, entry_price: 200 }],
    });
    const { rerender } = render(
      <ChartPositionCard
        scope="HP"
        positions={[{ group: ro, position: ro.positions[0] }]}
        livePrice={210}
      />,
    );
    expect(screen.queryByTestId("chart-position-close")).toBeNull();
    const unpriced = group({
      positions: [{ symbol: "AAPL", side: "buy", quantity: 3, entry_price: null }],
    });
    rerender(
      <ChartPositionCard
        scope="HP"
        positions={[{ group: unpriced, position: unpriced.positions[0] }]}
        livePrice={210}
      />,
    );
    expect(screen.queryByTestId("chart-position-card")).toBeNull();
  });
});
