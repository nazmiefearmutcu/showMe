import { render, screen, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OrderTicket } from "./OrderTicket";
import { useTradingStore } from "@/lib/trading-store";
import type { VenueProductTypes } from "@/lib/venue-product-types";

// An equity venue that places one product type: the selector still shows, with the
// other types disabled and the reason named, because the asset class is equity.
let answer: VenueProductTypes;
vi.mock("@/lib/venue-product-types", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/venue-product-types")>();
  return {
    ...actual,
    useVenueProductTypes: () => answer,
  };
});

const PROPS = { credentialId: "cred-7", brokerName: "samco:cred-7", accountLabel: "main" };

beforeEach(() => {
  useTradingStore.setState({
    ticket: null,
    pendingConfirm: null,
    submitting: false,
    lastResult: null,
  });
  answer = {
    status: "ready",
    types: ["intraday"],
    source: "declared by the samco adapter",
    selector: true,
    assetClasses: ["equity", "futures", "options"],
    options: [
      { value: "delivery", placed: false, reason: "samco does not place delivery orders" },
      { value: "intraday", placed: true, reason: null },
      { value: "margin", placed: false, reason: "samco does not place margin orders" },
    ],
  };
});

describe("OrderTicket product selector from asset-class metadata", () => {
  it("shows the selector for an equity venue with one placed type and disables the others", () => {
    useTradingStore.getState().openTicket("cred-7", "samco:cred-7", "main");
    render(<OrderTicket {...PROPS} />);
    const select = screen.getByTestId("venue-product-type") as HTMLSelectElement;
    const byValue = Object.fromEntries(Array.from(select.options).map((o) => [o.value, o]));
    expect(byValue.intraday.disabled).toBe(false);
    expect(byValue.delivery.disabled).toBe(true);
    expect(byValue.margin.disabled).toBe(true);
    expect(byValue.delivery.title).toContain("does not place delivery");
    expect(screen.getByTestId("venue-product-asset-classes").textContent).toContain(
      "equity, futures, options",
    );
    expect(useTradingStore.getState().ticket?.productType).toBe("intraday");
  });

  it("hides the selector for a non-equity venue with one placed type", () => {
    answer = { ...answer, selector: false, assetClasses: ["spot"], options: [] };
    useTradingStore.getState().openTicket("cred-7", "samco:cred-7", "main");
    render(<OrderTicket {...PROPS} />);
    expect(screen.queryByTestId("venue-product-type")).toBeNull();
  });

  it("a placed type can still be chosen from the enabled options", () => {
    answer = {
      ...answer,
      types: ["delivery", "intraday"],
      options: [
        { value: "delivery", placed: true, reason: null },
        { value: "intraday", placed: true, reason: null },
        { value: "margin", placed: false, reason: "not placed" },
      ],
    };
    useTradingStore.getState().openTicket("cred-7", "samco:cred-7", "main");
    render(<OrderTicket {...PROPS} />);
    const select = screen.getByTestId("venue-product-type") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "delivery" } });
    expect(useTradingStore.getState().ticket?.productType).toBe("delivery");
  });
});

describe("OrderTicket submit result states the lot-size check", () => {
  it("says the quantity went out unchecked when the venue published no lot size", () => {
    useTradingStore.getState().openTicket("cred-7", "samco:cred-7", "main");
    useTradingStore.setState({
      lastResult: {
        ok: true,
        kind: "submit",
        orderId: "o-9",
        symbol: "RELIANCE",
        productTypeStore: "local_order_meta",
        lotSizeNote: "samco publishes no lot size for RELIANCE; the quantity was submitted without a lot-size check",
      },
    });
    render(<OrderTicket {...PROPS} />);
    expect(screen.getByTestId("order-ticket-last-result").textContent).toContain(
      "submitted without a lot-size check",
    );
  });
});
