/**
 * OMON paper option ticket: gates, premium and max loss, and the confirm step.
 *
 * `useFunction` is mocked for the PAPR portfolio read. The trading store is real, so
 * the confirm step is exercised end to end up to the typed-name check; nothing is sent
 * (no network). Pins:
 *  - with no PAPER portfolio the ticket says "No broker linked, paper only" and offers no submit;
 *  - a bought option's max loss is the premium paid, a sold option is a naked short with an
 *    unbounded loss and no broker margin estimate;
 *  - a market order needs a chain mid; lots must be a whole number;
 *  - Review stages a paper order (paper: broker, lot size, MIS/NRML) shown by ConfirmModal,
 *    and the typed portfolio name must match before Submit is enabled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  OmonOrderTicket,
  buildOptionSymbol,
  estimateOption,
  midPremium,
  type OmonTicketContract,
} from "./OMON-ticket";
import { useTradingStore } from "@/lib/trading-store";

interface CallState {
  state: "idle" | "loading" | "ok" | "error";
  data?: { data?: unknown } | undefined;
}

const paperCall: CallState = { state: "idle", data: undefined };
const seen: { params?: Record<string, unknown>; code?: string } = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code?: string; params?: Record<string, unknown> }) => {
    seen.params = args.params;
    seen.code = args.code;
    return {
      state: paperCall.state,
      data: paperCall.data,
      error: null,
      refetch: vi.fn(),
    };
  },
}));

const PORTFOLIO = { portfolio_id: "pf_0123456789ab", name: "Options desk" };

function setPortfolios(list: { portfolio_id: string; name: string }[] | null) {
  paperCall.state = list == null ? "error" : "ok";
  paperCall.data = list == null ? undefined : { data: { portfolios: list } };
}

const CONTRACT: OmonTicketContract = {
  underlier: "AAPL",
  expiry: "2026-12-18",
  strike: 200,
  optionType: "CALL",
  bid: 2.4,
  ask: 2.6,
  spot: 195,
};

function renderTicket(overrides: Partial<OmonTicketContract> = {}, onClose = vi.fn()) {
  return render(
    <OmonOrderTicket contract={{ ...CONTRACT, ...overrides }} onClose={onClose} />,
  );
}

beforeEach(() => {
  setPortfolios([PORTFOLIO]);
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

describe("contract symbol, mid and premium helpers", () => {
  it("builds the listed-option symbol from underlier, expiry, side and strike", () => {
    expect(buildOptionSymbol("aapl", "2026-12-18", "CALL", 200)).toBe(
      "AAPL261218C00200000",
    );
    expect(buildOptionSymbol("AAPL", "2026-12-18", "PUT", 152.5)).toBe(
      "AAPL261218P00152500",
    );
  });

  it("returns no symbol when the expiry or strike cannot be used", () => {
    expect(buildOptionSymbol("AAPL", null, "CALL", 200)).toBeNull();
    expect(buildOptionSymbol("AAPL", "18/12/2026", "CALL", 200)).toBeNull();
    expect(buildOptionSymbol("AAPL", "2026-12-18", "CALL", 0)).toBeNull();
  });

  it("uses the chain mid only when both sides are quoted", () => {
    expect(midPremium(2.4, 2.6)).toBeCloseTo(2.5, 10);
    expect(midPremium(null, 2.6)).toBeNull();
    expect(midPremium(2.4, 0)).toBeNull();
  });

  it("states the premium estimate and the max loss for a bought option", () => {
    const est = estimateOption("buy", 1, 2.5);
    expect(est.quantity).toBe(100);
    expect(est.premiumTotal).toBeCloseTo(250, 10);
    expect(est.maxLoss).toMatchObject({ bounded: true, value: 250 });
  });

  it("states a naked short with an unbounded loss and no margin estimate", () => {
    const est = estimateOption("sell", 2, 2.5);
    expect(est.quantity).toBe(200);
    expect(est.maxLoss.bounded).toBe(false);
    if (!est.maxLoss.bounded) {
      expect(est.maxLoss.text).toMatch(/loss is not bounded/);
      expect(est.maxLoss.text).toMatch(/broker margin is not estimated/);
    }
  });
});

describe("OmonOrderTicket gates", () => {
  it("reads PAPR for paper portfolios and says no broker is linked when there are none", () => {
    setPortfolios([]);
    renderTicket();
    expect(seen.code).toBe("PAPR");
    expect(screen.getByTestId("omon-ticket-gate").textContent).toMatch(
      /No broker linked, paper only/,
    );
    expect(screen.queryByTestId("omon-ticket-review")).toBeNull();
  });

  it("shows no submit when the portfolio read fails", () => {
    setPortfolios(null);
    renderTicket();
    expect(screen.getByTestId("omon-ticket-gate").textContent).toMatch(
      /No broker linked, paper only/,
    );
    expect(screen.queryByTestId("omon-ticket-review")).toBeNull();
  });

  it("is labelled PAPER ONLY and names the contract", () => {
    renderTicket();
    expect(screen.getByTestId("omon-ticket-mode").textContent).toBe("PAPER ONLY");
    expect(screen.getByTestId("omon-ticket-symbol").textContent).toBe(
      "AAPL261218C00200000",
    );
  });
});

describe("OmonOrderTicket premium and max loss", () => {
  it("fills the market premium with the chain mid and states the max loss of a purchase", () => {
    renderTicket();
    expect(screen.getByText(/Premium per unit/).nextElementSibling?.textContent).toMatch(
      /2\.50/,
    );
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).toMatch(
      /Max loss is the premium paid/,
    );
    expect(screen.getByTestId("omon-ticket-review")).toHaveProperty("disabled", false);
  });

  it("switches to a naked short statement when the side is sell", () => {
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).toMatch(
      /loss is not bounded/,
    );
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).toMatch(
      /broker margin is not estimated/,
    );
  });

  it("refuses a market order when the strike has no bid and ask", () => {
    renderTicket({ bid: null, ask: null });
    expect(screen.getByTestId("omon-ticket-review")).toHaveProperty("disabled", true);
    expect(screen.getByText(/No bid and ask for this strike/)).toBeTruthy();
  });

  it("allows a limit order without a chain quote once a limit premium is typed", () => {
    renderTicket({ bid: null, ask: null });
    fireEvent.click(screen.getByRole("button", { name: "Limit" }));
    expect(screen.getByTestId("omon-ticket-review")).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Limit premium"), { target: { value: "1.75" } });
    expect(screen.getByTestId("omon-ticket-review")).toHaveProperty("disabled", false);
  });

  it("requires a whole number of lots", () => {
    renderTicket();
    fireEvent.change(screen.getByLabelText("Lots"), { target: { value: "1.5" } });
    expect(screen.getByTestId("omon-ticket-review")).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Lots"), { target: { value: "3" } });
    expect(screen.getByTestId("omon-ticket-review")).toHaveProperty("disabled", false);
    expect(screen.getByTestId("omon-ticket-estimate").textContent).toMatch(
      /300 units \(3 lots\)/,
    );
  });
});

describe("OmonOrderTicket confirm step", () => {
  it("stages a paper order into the trading store with the lot size and product", () => {
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "MIS" }));
    fireEvent.click(screen.getByTestId("omon-ticket-review"));
    const pending = useTradingStore.getState().pendingConfirm;
    expect(pending).not.toBeNull();
    expect(pending?.kind).toBe("submit");
    expect(pending?.brokerName).toBe(`paper:${PORTFOLIO.portfolio_id}`);
    expect(pending?.brokerName.startsWith("paper:")).toBe(true);
    expect(pending?.accountLabel).toBe(PORTFOLIO.name);
    expect(pending?.payload).toMatchObject({
      broker: `paper:${PORTFOLIO.portfolio_id}`,
      symbol: "AAPL261218C00200000",
      side: "buy",
      quantity: 100,
      order_type: "market",
      time_in_force: "day",
      product: "MIS",
      lot_size: 100,
      limit_price: 2.5,
    });
  });

  it("shows the contract symbol, lot size and premium in the confirmation", () => {
    renderTicket();
    fireEvent.click(screen.getByTestId("omon-ticket-review"));
    const details = screen.getByTestId("confirm-modal-details").textContent ?? "";
    expect(details).toMatch(/Contract: AAPL261218C00200000/);
    expect(details).toMatch(/Lot size: 100 units per lot/);
    expect(details).toMatch(/Premium: 2\.50 per unit/);
    expect(screen.getByText(/in the PAPER portfolio/)).toBeTruthy();
  });

  it("keeps Submit disabled until the portfolio name is typed exactly", () => {
    renderTicket();
    fireEvent.click(screen.getByTestId("omon-ticket-review"));
    const submit = screen.getByTestId("confirm-modal-confirm-btn") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const input = screen.getByTestId("confirm-modal-typed-input");
    fireEvent.change(input, { target: { value: "options desk" } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(input, { target: { value: PORTFOLIO.name } });
    expect(submit.disabled).toBe(false);
  });

  it("cancelling the confirmation stages nothing further", () => {
    renderTicket();
    fireEvent.click(screen.getByTestId("omon-ticket-review"));
    fireEvent.click(screen.getByTestId("confirm-modal-cancel-btn"));
    expect(useTradingStore.getState().pendingConfirm).toBeNull();
  });
});
