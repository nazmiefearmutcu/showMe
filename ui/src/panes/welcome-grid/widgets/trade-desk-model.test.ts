import { describe, expect, it } from "vitest";
import type { QueueItem } from "@/functions/ordq-model";
import {
  deskAsOf,
  killPreviewTotals,
  killStepLabel,
  pendingByExpiry,
  toWorkingOrder,
  workingOrderKey,
} from "./trade-desk-model";

function item(id: string, status: QueueItem["status"], expires: string): QueueItem {
  return {
    id,
    created_at: "2026-11-29T10:00:00+00:00",
    expires_at: expires,
    broker: "paper",
    origin: "bot",
    symbol: "AAPL",
    side: "buy",
    quantity: 1,
    order_type: "market",
    time_in_force: "day",
    limit_price: null,
    stop_price: null,
    notes: "",
    reference_price: null,
    status,
    decided_at: null,
    decision_reason: null,
    order_id: null,
  };
}

describe("toWorkingOrder", () => {
  it("keeps missing broker fields null instead of zero", () => {
    const row = toWorkingOrder("paper", "paper", { order_id: 42, symbol: "MSFT" });
    expect(row.order_id).toBe("42");
    expect(row.symbol).toBe("MSFT");
    expect(row.quantity).toBeNull();
    expect(row.price).toBeNull();
    expect(row.side).toBeNull();
  });

  it("accepts the qty and limit_price aliases", () => {
    const row = toWorkingOrder("a", "b", { id: "x", qty: 2.5, limit_price: 10 });
    expect(row.quantity).toBe(2.5);
    expect(row.price).toBe(10);
    expect(workingOrderKey(row)).toBe("b:x");
  });
});

describe("pendingByExpiry", () => {
  it("keeps only pending items, soonest expiry first, unparseable last", () => {
    const rows = pendingByExpiry([
      item("late", "pending", "2026-11-29T12:00:00Z"),
      item("done", "approved", "2026-11-29T09:00:00Z"),
      item("bad", "pending", "not a date"),
      item("soon", "pending", "2026-11-29T11:00:00Z"),
    ]);
    expect(rows.map((r) => r.id)).toEqual(["soon", "late", "bad"]);
  });
});

describe("killPreviewTotals", () => {
  it("sums known counts over the selected accounts", () => {
    const totals = killPreviewTotals(["a", "b"], {
      a: { orders: 2, positions: 1 },
      b: { orders: 0, positions: 3 },
    });
    expect(totals).toEqual({ accounts: 2, orders: 2, positions: 4 });
  });

  it("returns null for a total while any selected account is unknown", () => {
    const totals = killPreviewTotals(["a", "b"], {
      a: { orders: 2, positions: null, error: "offline" },
      b: undefined,
    });
    expect(totals.orders).toBeNull();
    expect(totals.positions).toBeNull();
    expect(totals.accounts).toBe(2);
  });

  it("ignores accounts that are not selected", () => {
    const totals = killPreviewTotals(["a"], {
      a: { orders: 1, positions: 1 },
      b: { orders: null, positions: null },
    });
    expect(totals).toEqual({ accounts: 1, orders: 1, positions: 1 });
  });
});

describe("killStepLabel and deskAsOf", () => {
  it("labels known kill steps and keeps unknown ones raw", () => {
    expect(killStepLabel("cancel_open_orders")).toBe("Cancel open orders");
    expect(killStepLabel("flatten")).toBe("Close positions");
    expect(killStepLabel("something_new")).toBe("something_new");
  });

  it("says not loaded for a missing or invalid time", () => {
    expect(deskAsOf(null)).toBe("not loaded yet");
    expect(deskAsOf("nope")).toBe("not loaded yet");
    expect(deskAsOf("2026-11-29T10:05:09Z")).toBe("10:05:09 UTC");
  });
});
