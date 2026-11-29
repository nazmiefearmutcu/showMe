import { beforeEach, describe, expect, it } from "vitest";
import { useTradingStore } from "./trading-store";

beforeEach(() => {
  useTradingStore.setState({
    ticket: null,
    pendingConfirm: null,
    submitting: false,
    lastResult: null,
  });
});

function stage(brokerName: string, symbol: string, extra: Record<string, unknown> = {}) {
  const store = useTradingStore.getState();
  store.openTicket("cred", brokerName, "label");
  store.setTicketField("symbol", symbol);
  store.setTicketField("quantity", 0.1);
  for (const [k, v] of Object.entries(extra)) {
    store.setTicketField(k as "leverage", v as never);
  }
  store.requestSubmit("label");
  return useTradingStore.getState().pendingConfirm?.payload ?? {};
}

describe("trading-store margin body", () => {
  it("keeps the plain order body when margin fields are at their defaults", () => {
    const body = stage("binance:cred", "BTC/USDT", {
      leverage: 1,
      marginMode: "cross",
      reduceOnly: false,
    });
    expect(Object.keys(body).sort()).toEqual(
      [
        "broker",
        "idempotency_key",
        "limit_price",
        "notes",
        "order_type",
        "quantity",
        "side",
        "stop_price",
        "symbol",
        "time_in_force",
      ].sort(),
    );
  });

  it("adds leverage, margin_mode and reduce_only only when they are set", () => {
    const body = stage("paper:pf_0123456789ab", "ETH/USDT", {
      leverage: 3,
      marginMode: "isolated",
      reduceOnly: true,
    });
    expect(body.leverage).toBe(3);
    expect(body.margin_mode).toBe("isolated");
    expect(body.reduce_only).toBe(true);
  });
});
