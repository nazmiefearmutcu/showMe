import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { usePortfolioStore, type PortfolioGroup } from "@/lib/portfolio-store";
import { useTradingStore } from "@/lib/trading-store";
import { ChartTradeTicket, brokerSymbolFor, orderTypeForClick } from "./ChartTradeTicket";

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
  usePortfolioStore.setState({ groups: [] });
  useTradingStore.setState({ ticket: null, pendingConfirm: null, submitting: false, lastResult: null });
});

describe("helpers", () => {
  it("picks limit on the passive side and stop on the aggressive side", () => {
    expect(orderTypeForClick("buy", 95, 100)).toBe("limit");
    expect(orderTypeForClick("buy", 105, 100)).toBe("stop");
    expect(orderTypeForClick("sell", 105, 100)).toBe("limit");
    expect(orderTypeForClick("sell", 95, 100)).toBe("stop");
    expect(orderTypeForClick("buy", 105, null)).toBe("limit");
  });

  it("converts chart symbols to the broker's spelling", () => {
    expect(brokerSymbolFor("BTCUSDT", undefined)).toBe("BTC/USDT");
    expect(brokerSymbolFor("ETH-USD", undefined)).toBe("ETH/USD");
    expect(brokerSymbolFor("AAPL", undefined)).toBe("AAPL");
    expect(
      brokerSymbolFor("BTCUSDT", group({ positions: [{ symbol: "BTC/USDT:USDT", side: "long", quantity: 1 }] })),
    ).toBe("BTC/USDT:USDT");
  });
});

describe("ChartTradeTicket", () => {
  it("explains what is missing when no account can trade", () => {
    usePortfolioStore.setState({ groups: [group({ permissions: ["read"] })] });
    render(<ChartTradeTicket symbol="BTCUSDT" side="buy" price={60000} lastPrice={61000} onClose={vi.fn()} />);
    expect(screen.getByTestId("chart-ticket-no-account")).toBeInTheDocument();
  });

  it("stages a chart order behind the confirm modal and sends nothing by itself", () => {
    usePortfolioStore.setState({ groups: [group({})] });
    render(<ChartTradeTicket symbol="BTCUSDT" side="buy" price={60000} lastPrice={61000} onClose={vi.fn()} />);
    expect(screen.getByTestId("chart-ticket-type-limit")).toHaveAttribute("aria-checked", "true");
    const review = screen.getByTestId("chart-ticket-review");
    expect(review).toBeDisabled();
    fireEvent.change(screen.getByTestId("chart-ticket-qty"), { target: { value: "0.1" } });
    fireEvent.click(review);
    const pending = useTradingStore.getState().pendingConfirm;
    expect(pending).toMatchObject({ kind: "submit", origin: "chart", accountLabel: "main", brokerName: "binance:c1" });
    expect(pending?.payload).toMatchObject({
      symbol: "BTC/USDT",
      side: "buy",
      quantity: 0.1,
      order_type: "limit",
      limit_price: 60000,
      stop_price: null,
    });
    expect(screen.getByTestId("confirm-modal-body")).toBeInTheDocument();
    expect(useTradingStore.getState().submitting).toBe(false);
  });
});
