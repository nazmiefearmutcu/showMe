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

function stage(brokerName: string, productType?: "delivery" | "intraday" | "margin") {
  const store = useTradingStore.getState();
  store.openTicket("cred-7", brokerName, "label");
  store.setTicketField("symbol", "RELIANCE");
  store.setTicketField("quantity", 1);
  if (productType) store.setTicketField("productType", productType);
  store.requestSubmit("label");
  return useTradingStore.getState().pendingConfirm?.payload ?? {};
}

describe("trading-store venue product type", () => {
  it("sends a non-default product type to a live venue so the server can check it", () => {
    const body = stage("samco:cred-7", "intraday");
    expect(body.product_type).toBe("intraday");
  });

  it("keeps the delivery body of a live venue unchanged (absent means delivery on the server)", () => {
    const body = stage("kotak:cred-7", "delivery");
    expect(body).not.toHaveProperty("product_type");
  });
});
