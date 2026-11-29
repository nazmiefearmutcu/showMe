/**
 * OrderTicket margin + book controls.
 *
 * Leverage, margin mode and reduce-only exist only on PAPER portfolio tickets
 * for crypto symbols, because the live order route refuses them. The limit
 * price can be filled from the live best bid or ask, but never from the
 * offline template quote, whose bid and ask are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OrderTicket, isCryptoSymbolShape, isPaperPortfolioBroker } from "./OrderTicket";
import { useTradingStore } from "@/lib/trading-store";

const mockQuote = vi.hoisted(() => ({
  snapshot: null as null | { bid: number | null; ask: number | null; source: string },
}));

vi.mock("@/lib/market-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/market-data")>();
  return {
    ...actual,
    useQuote: () => ({ snapshot: mockQuote.snapshot }),
  };
});

const PAPER = {
  credentialId: "pf_0123456789ab",
  brokerName: "paper:pf_0123456789ab",
  accountLabel: "paper",
};
const LIVE = { credentialId: "abc", brokerName: "binance:abc", accountLabel: "main" };

beforeEach(() => {
  mockQuote.snapshot = null;
  useTradingStore.setState({
    ticket: null,
    pendingConfirm: null,
    submitting: false,
    lastResult: null,
  });
});

afterEach(() => {
  cleanup();
});

function openOn(props: typeof PAPER) {
  useTradingStore
    .getState()
    .openTicket(props.credentialId, props.brokerName, props.accountLabel);
  return render(<OrderTicket {...props} />);
}

function setSymbol(v: string) {
  fireEvent.change(screen.getByLabelText(/symbol/i), { target: { value: v } });
}

describe("OrderTicket margin controls", () => {
  it("shows leverage, margin mode and reduce-only on a PAPER crypto ticket", () => {
    openOn(PAPER);
    setSymbol("BTC/USDT");
    expect(screen.getByTestId("order-ticket-leverage")).toBeInTheDocument();
    expect(screen.getByTestId("order-ticket-margin-mode")).toBeInTheDocument();
    expect(screen.getByTestId("order-ticket-reduce-only")).toBeInTheDocument();
  });

  it("hides margin controls for an equity symbol on a PAPER ticket", () => {
    openOn(PAPER);
    setSymbol("AAPL");
    expect(screen.queryByTestId("order-ticket-leverage")).toBeNull();
  });

  it("hides margin controls on a live venue and says the live order is sent without them", () => {
    openOn(LIVE);
    setSymbol("BTC/USDT");
    expect(screen.queryByTestId("order-ticket-leverage")).toBeNull();
    expect(screen.getByTestId("order-ticket-margin-note")).toHaveTextContent(/PAPER-only/);
  });

  it("sends leverage, margin mode and reduce-only in the confirm payload when set", () => {
    openOn(PAPER);
    setSymbol("BTC/USDT");
    fireEvent.change(screen.getByLabelText(/quantity/i), { target: { value: "0.1" } });
    fireEvent.change(screen.getByTestId("order-ticket-leverage"), {
      target: { value: "5" },
    });
    fireEvent.change(screen.getByTestId("order-ticket-margin-mode"), {
      target: { value: "isolated" },
    });
    fireEvent.click(screen.getByTestId("order-ticket-reduce-only"));
    fireEvent.click(screen.getByTestId("order-ticket-continue-btn"));
    const payload = useTradingStore.getState().pendingConfirm?.payload ?? {};
    expect(payload.leverage).toBe(5);
    expect(payload.margin_mode).toBe("isolated");
    expect(payload.reduce_only).toBe(true);
    expect(payload.broker).toBe("paper:pf_0123456789ab");
  });

  it("leaves margin keys out of the body at the defaults", () => {
    openOn(PAPER);
    setSymbol("BTC/USDT");
    fireEvent.change(screen.getByLabelText(/quantity/i), { target: { value: "0.1" } });
    fireEvent.click(screen.getByTestId("order-ticket-continue-btn"));
    const payload = useTradingStore.getState().pendingConfirm?.payload ?? {};
    expect("leverage" in payload).toBe(false);
    expect("margin_mode" in payload).toBe(false);
    expect("reduce_only" in payload).toBe(false);
  });

  it("drops a margin value when the symbol leaves crypto, so it cannot be sent", () => {
    openOn(PAPER);
    setSymbol("BTC/USDT");
    fireEvent.change(screen.getByTestId("order-ticket-leverage"), {
      target: { value: "10" },
    });
    expect(useTradingStore.getState().ticket?.leverage).toBe(10);
    setSymbol("AAPL");
    expect(useTradingStore.getState().ticket?.leverage ?? 1).toBe(1);
  });
});

describe("OrderTicket limit from book", () => {
  it("fills the limit price from the live best bid", () => {
    mockQuote.snapshot = { bid: 77990, ask: 78010, source: "binance" };
    openOn(LIVE);
    setSymbol("BTC/USDT");
    fireEvent.change(screen.getByLabelText(/^type$/i), { target: { value: "limit" } });
    fireEvent.click(screen.getByTestId("order-ticket-book-bid"));
    expect(useTradingStore.getState().ticket?.limitPrice).toBe(77990);
    expect((screen.getByLabelText(/limit price/i) as HTMLInputElement).value).toBe("77990");
  });

  it("fills the limit price from the live best ask", () => {
    mockQuote.snapshot = { bid: 77990, ask: 78010, source: "binance" };
    openOn(LIVE);
    setSymbol("BTC/USDT");
    fireEvent.change(screen.getByLabelText(/^type$/i), { target: { value: "limit" } });
    fireEvent.click(screen.getByTestId("order-ticket-book-ask"));
    expect(useTradingStore.getState().ticket?.limitPrice).toBe(78010);
  });

  it("never offers the synthetic template quote as a book price", () => {
    mockQuote.snapshot = { bid: 77922, ask: 78078, source: "showme_quote_template" };
    openOn(LIVE);
    setSymbol("BTC/USDT");
    fireEvent.change(screen.getByLabelText(/^type$/i), { target: { value: "limit" } });
    expect(
      (screen.getByTestId("order-ticket-book-bid") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId("order-ticket-book-ask") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText(/No live bid or ask/)).toBeInTheDocument();
  });
});

describe("OrderTicket scope helpers", () => {
  it("recognises crypto symbol shapes and PAPER broker names", () => {
    expect(isCryptoSymbolShape("BTC/USDT")).toBe(true);
    expect(isCryptoSymbolShape("BTC/USDT:USDT")).toBe(true);
    expect(isCryptoSymbolShape("BTC-PERP")).toBe(true);
    expect(isCryptoSymbolShape("AAPL")).toBe(false);
    expect(isPaperPortfolioBroker("paper:pf_0123456789ab")).toBe(true);
    expect(isPaperPortfolioBroker("binance:abc")).toBe(false);
  });
});
