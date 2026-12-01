/**
 * Equity submit gate in the trading store: a blocked or unverified lot check
 * refuses the submit before any confirmation is staged, and an Alpaca ticket
 * sends its product type in the body.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useTradingStore } from "./trading-store";

function openAlpacaTicket(): void {
  const s = useTradingStore.getState();
  s.openTicket("cred1", "alpaca:cred1", "label-1");
  s.setTicketField("symbol", "AAPL");
  s.setTicketField("quantity", 5);
}

beforeEach(() => {
  useTradingStore.setState({
    ticket: null,
    pendingConfirm: null,
    submitting: false,
    lastResult: null,
  });
});

describe("equity submit gate", () => {
  it("refuses submit while the lot gate is blocked and stages nothing", () => {
    openAlpacaTicket();
    useTradingStore.getState().setTicketField("lotGate", {
      status: "blocked",
      reason: "quantity 2.5 is not a multiple of the lot size 1",
    });
    useTradingStore.getState().requestSubmit("label-1");
    const s = useTradingStore.getState();
    expect(s.pendingConfirm).toBeNull();
    expect(s.lastResult).toMatchObject({
      ok: false,
      kind: "submit",
      error: "quantity 2.5 is not a multiple of the lot size 1",
    });
  });

  it("refuses submit while the lot gate is still pending", () => {
    openAlpacaTicket();
    useTradingStore.getState().setTicketField("lotGate", { status: "pending" });
    useTradingStore.getState().requestSubmit("label-1");
    expect(useTradingStore.getState().pendingConfirm).toBeNull();
    expect(useTradingStore.getState().lastResult?.ok).toBe(false);
  });

  it("fails closed on an Alpaca ticket whose preview has not run yet", () => {
    openAlpacaTicket();
    useTradingStore.getState().requestSubmit("label-1");
    expect(useTradingStore.getState().pendingConfirm).toBeNull();
    expect(useTradingStore.getState().lastResult?.ok).toBe(false);
  });

  it("stages the submit with the chosen product_type when the gate is ok", () => {
    openAlpacaTicket();
    const s = useTradingStore.getState();
    s.setTicketField("productType", "intraday");
    s.setTicketField("lotGate", { status: "ok" });
    useTradingStore.getState().requestSubmit("label-1");
    const pc = useTradingStore.getState().pendingConfirm;
    expect(pc?.kind).toBe("submit");
    expect(pc?.payload.product_type).toBe("intraday");
    expect(pc?.payload.quantity).toBe(5);
  });

  it("sends delivery by default on an Alpaca ticket", () => {
    openAlpacaTicket();
    useTradingStore.getState().setTicketField("lotGate", { status: "ok" });
    useTradingStore.getState().requestSubmit("label-1");
    expect(useTradingStore.getState().pendingConfirm?.payload.product_type).toBe(
      "delivery",
    );
  });

  it("leaves a non-Alpaca delivery ticket ungated and without a product_type", () => {
    useTradingStore.getState().openTicket("paper", "paper", "paper");
    useTradingStore.getState().setTicketField("symbol", "AAPL");
    useTradingStore.getState().setTicketField("quantity", 5);
    useTradingStore.getState().requestSubmit("paper");
    const pc = useTradingStore.getState().pendingConfirm;
    expect(pc?.kind).toBe("submit");
    expect(pc?.payload).not.toHaveProperty("product_type");
  });
});
