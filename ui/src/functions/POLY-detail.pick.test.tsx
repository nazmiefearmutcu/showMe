/**
 * POLY market detail — a price level picked on the Order book tab loads into
 * the trade ticket (snapped to the tick grid) and the ticket tab is shown.
 * Network is mocked; the book fixture carries the same shape the backend sends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { POLYMarketDetail } from "./POLY-detail";

const { fixtures } = vi.hoisted(() => ({
  fixtures: { current: {} as Record<string, unknown> },
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    const section = String(args.params?.section ?? "overview");
    if (args.enabled === false)
      return { state: "idle", data: undefined, error: undefined, refetch: vi.fn() };
    const payload = fixtures.current[section];
    return {
      state: "ok",
      data: payload === undefined ? undefined : { data: payload, sources: ["polymarket"] },
      error: undefined,
      refetch: vi.fn(),
    };
  },
}));

const AS_OF = "2026-09-11T12:00:00Z";

const OVERVIEW = {
  status: "ok",
  data_mode: "delayed_reference",
  as_of: AS_OF,
  market: { question: "Will the Fed cut?", slug: "fed-cut", order_min_size: 5 },
  outcomes: ["Yes", "No"],
  token_ids: ["tok-yes", "tok-no"],
  rows: [
    { outcome: "Yes", price: 0.62, implied_prob: 62 },
    { outcome: "No", price: 0.38, implied_prob: 38 },
  ],
  cards: [],
};

const BOOK = {
  status: "ok",
  data_mode: "live",
  as_of: AS_OF,
  book: {
    bids: [
      { price: 0.61, size: 100 },
      { price: 0.6, size: 50 },
    ],
    asks: [
      { price: 0.63, size: 80 },
      { price: 0.64, size: 40 },
    ],
    best_bid: 0.61,
    best_ask: 0.63,
    mid: 0.62,
    spread: 0.02,
    microprice: 0.623,
    imbalance_top10: 0.1,
    tick_size: 0.01,
    last_trade_price: 0.62,
    as_of: AS_OF,
  },
};

beforeEach(() => {
  fixtures.current = { overview: OVERVIEW, book: BOOK };
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function priceInput(): HTMLInputElement {
  const label = screen.getByText("Price (0 to 1)");
  return label.closest("label")!.querySelector("input") as HTMLInputElement;
}

describe("POLY market detail — book level picks", () => {
  it("loads a clicked ask level into the ticket and shows the Trade tab", () => {
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    fireEvent.click(screen.getByRole("button", { name: "Use ask price 0.64" }));
    expect(screen.getByRole("tab", { name: "Trade" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(priceInput().value).toBe("0.64");
  });

  it("reloads the ticket when the same level is picked again after an edit", () => {
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    fireEvent.click(screen.getByRole("button", { name: "Use bid price 0.61" }));
    expect(priceInput().value).toBe("0.61");
    fireEvent.change(priceInput(), { target: { value: "0.5" } });
    expect(priceInput().value).toBe("0.5");
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    fireEvent.click(screen.getByRole("button", { name: "Use bid price 0.61" }));
    expect(priceInput().value).toBe("0.61");
  });

  it("notifies the parent of a pick, so an external ticket can follow it", () => {
    const onPickPrice = vi.fn();
    render(<POLYMarketDetail slug="fed-cut" onPickPrice={onPickPrice} />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    fireEvent.click(screen.getByRole("button", { name: "Use ask price 0.63" }));
    expect(onPickPrice).toHaveBeenCalledWith(0.63, "ask");
  });
});
