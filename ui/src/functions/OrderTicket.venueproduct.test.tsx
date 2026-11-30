import { render, screen, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OrderTicket } from "./OrderTicket";
import { useTradingStore } from "@/lib/trading-store";
import type { VenueProductType } from "@/lib/venue-product-types";

// The venue's declared product types come from the server; here they are fixed per test.
let declared: VenueProductType[] = ["delivery"];
vi.mock("@/lib/venue-product-types", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/venue-product-types")>();
  return {
    ...actual,
    useVenueProductTypes: () => ({
      status: "ready" as const,
      types: declared,
      source: "declared by the test venue",
    }),
  };
});

const PROPS = { credentialId: "cred-9", brokerName: "samco:cred-9", accountLabel: "main" };

beforeEach(() => {
  useTradingStore.setState({
    ticket: null,
    pendingConfirm: null,
    submitting: false,
    lastResult: null,
  });
});

describe("OrderTicket venue product types", () => {
  it("a venue that places one type gets that type and shows no product select", () => {
    declared = ["intraday"];
    useTradingStore.getState().openTicket("cred-9", "samco:cred-9", "main");
    render(<OrderTicket {...PROPS} />);
    expect(useTradingStore.getState().ticket?.productType).toBe("intraday");
    expect(screen.queryByTestId("venue-product-type")).toBeNull();
  });

  it("a venue that places several types shows a select limited to them", () => {
    declared = ["delivery", "intraday"];
    useTradingStore.getState().openTicket("cred-9", "samco:cred-9", "main");
    render(<OrderTicket {...PROPS} />);
    const select = screen.getByTestId("venue-product-type") as HTMLSelectElement;
    const options = Array.from(select.options).map((o) => o.value);
    expect(options).toEqual(["delivery", "intraday"]);
    fireEvent.change(select, { target: { value: "intraday" } });
    expect(useTradingStore.getState().ticket?.productType).toBe("intraday");
  });
});
