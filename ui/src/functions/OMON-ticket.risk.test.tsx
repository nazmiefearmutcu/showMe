/**
 * OMON paper option ticket: the holdings-aware reading of a sell (PAPR `option_risk`).
 *
 * `useFunction` is mocked and routed by action: the `option_risk` call gets its own
 * answer, the PAPR portfolio read gets the portfolio list. Pins:
 *  - the risk call asks only for the current side, size and contract, and places nothing;
 *  - a sell that closes a long is shown as closing, not as a naked short;
 *  - a naked short call shows an approximate margin and its unbounded loss;
 *  - an answer for another size is never shown (stale answers are ignored);
 *  - while holdings load, or if they cannot be read, a sell is shown as a naked short;
 *  - the confirmation summary carries the same holdings, max loss and margin;
 *  - a sold put's loss is bounded by its strike when the premium is known.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  OmonOrderTicket,
  estimateOption,
  type OmonTicketContract,
  type OptionRisk,
} from "./OMON-ticket";
import { useTradingStore } from "@/lib/trading-store";

type LoadState = "idle" | "loading" | "ok" | "error";

const portfolioCall: { state: LoadState; data?: { data?: unknown } } = {
  state: "ok",
  data: undefined,
};
const riskCall: { state: LoadState; data?: { data?: unknown } } = {
  state: "idle",
  data: undefined,
};
const seen: { riskParams?: Record<string, unknown>; riskEnabled?: boolean } = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    if (args.params?.action === "option_risk") {
      seen.riskParams = args.params;
      seen.riskEnabled = args.enabled;
      return { state: riskCall.state, data: riskCall.data, error: null, refetch: vi.fn() };
    }
    return {
      state: portfolioCall.state,
      data: portfolioCall.data,
      error: null,
      refetch: vi.fn(),
    };
  },
}));

const PORTFOLIO = { portfolio_id: "pf_0123456789ab", name: "Options desk" };

const CONTRACT: OmonTicketContract = {
  underlier: "AAPL",
  expiry: "2026-12-18",
  strike: 200,
  optionType: "CALL",
  bid: 2.4,
  ask: 2.6,
  spot: 195,
};

function riskOf(overrides: Partial<OptionRisk>): OptionRisk {
  return {
    side: "sell",
    option_type: "CALL",
    quantity: 100,
    held_units: 0,
    closing_units: 0,
    opening_units: 100,
    covered_units: 0,
    naked_units: 100,
    max_loss: {
      bounded: false,
      value: null,
      text: "Naked short call: the loss is not bounded, because the stock can rise without limit.",
    },
    margin: {
      method: "reg_t_approx",
      per_unit: 17,
      total: 1700,
      text: "Approximate Reg T initial margin for a naked short option.",
    },
    missing: [],
    premium: 2.5,
    ...overrides,
  };
}

function answerRisk(risk: OptionRisk) {
  riskCall.state = "ok";
  riskCall.data = {
    data: {
      status: "ok",
      action: "option_risk",
      portfolio_id: PORTFOLIO.portfolio_id,
      risk,
    },
  };
}

function renderTicket() {
  return render(<OmonOrderTicket contract={CONTRACT} onClose={vi.fn()} />);
}

beforeEach(() => {
  portfolioCall.state = "ok";
  portfolioCall.data = { data: { portfolios: [PORTFOLIO] } };
  riskCall.state = "idle";
  riskCall.data = undefined;
  seen.riskParams = undefined;
  seen.riskEnabled = undefined;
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

describe("holdings request", () => {
  it("asks PAPR for the current side, size and contract, and only when the order can be reviewed", () => {
    renderTicket();
    expect(seen.riskParams).toMatchObject({
      action: "option_risk",
      portfolio: PORTFOLIO.portfolio_id,
      symbol: "AAPL261218C00200000",
      side: "buy",
      quantity: 100,
      option_type: "CALL",
      underlier: "AAPL",
      lot_size: 100,
      strike: 200,
      spot: 195,
      premium: 2.5,
    });
    expect(seen.riskEnabled).toBe(true);
  });

  it("is not requested without a PAPER portfolio", () => {
    portfolioCall.data = { data: { portfolios: [] } };
    renderTicket();
    expect(seen.riskEnabled).toBe(false);
    expect(screen.getByTestId("omon-ticket-gate").textContent).toMatch(
      /No broker linked, paper only/,
    );
  });
});

describe("holdings-aware reading of a sell", () => {
  it("says when the shares are already promised to other short calls", () => {
    answerRisk(riskOf({ shares_committed_units: 100 }));
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    expect(screen.getByTestId("omon-ticket-holdings").textContent).toBe(
      "Closes 0 long · covered by shares 0 · naked 100 · 100 shares already cover other short calls",
    );
  });

  it("shows a sell that closes a long as closing, with no naked exposure and no margin", () => {
    answerRisk(
      riskOf({
        quantity: 200,
        held_units: 200,
        closing_units: 200,
        opening_units: 0,
        naked_units: 0,
        max_loss: {
          bounded: true,
          value: 0,
          text: "Closes 200 long units: no new short exposure.",
        },
        margin: {
          method: null,
          per_unit: null,
          total: 0,
          text: "No naked short, so no margin estimate applies.",
        },
      }),
    );
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    fireEvent.change(screen.getByLabelText("Lots"), { target: { value: "2" } });
    expect(screen.getByTestId("omon-ticket-holdings").textContent).toBe(
      "Closes 200 long · covered by shares 0 · naked 0",
    );
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).toMatch(
      /no new short exposure/,
    );
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).not.toMatch(
      /not bounded/,
    );
    expect(screen.getByTestId("omon-ticket-margin").textContent).toBe("0.00");
  });

  it("shows a naked short call with its Reg T margin estimate and an unbounded loss", () => {
    answerRisk(riskOf({}));
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    expect(screen.getByTestId("omon-ticket-holdings").textContent).toBe(
      "Closes 0 long · covered by shares 0 · naked 100",
    );
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).toMatch(
      /loss is not bounded/,
    );
    expect(screen.getByTestId("omon-ticket-margin").textContent).toBe("1,700.00");
    expect(screen.getByTestId("omon-ticket-margin-note").textContent).toMatch(/Reg T/);
  });

  it("ignores an answer for another size, so a stale reading never shows", () => {
    answerRisk(riskOf({ quantity: 100 }));
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    fireEvent.change(screen.getByLabelText("Lots"), { target: { value: "3" } });
    expect(screen.getByTestId("omon-ticket-holdings").textContent).toBe(
      "Holdings could not be read; shown as a naked short",
    );
    expect(screen.getByTestId("omon-ticket-margin").textContent).toBe("—");
  });

  it("shows the naked reading while holdings are loading", () => {
    riskCall.state = "loading";
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    expect(screen.getByTestId("omon-ticket-holdings").textContent).toBe(
      "Reading holdings…",
    );
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).toMatch(
      /loss is not bounded/,
    );
  });

  it("says holdings could not be read and keeps the naked reading when the call fails", () => {
    riskCall.state = "error";
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    expect(screen.getByTestId("omon-ticket-holdings").textContent).toBe(
      "Holdings could not be read; shown as a naked short",
    );
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).toMatch(
      /loss is not bounded/,
    );
  });

  it("shows a buy with no holdings effect: it opens a long", () => {
    answerRisk(
      riskOf({
        side: "buy",
        closing_units: 0,
        opening_units: 100,
        naked_units: 0,
        max_loss: {
          bounded: true,
          value: 250,
          text: "Buy: the max loss is the premium paid.",
        },
        margin: {
          method: null,
          per_unit: null,
          total: 0,
          text: "No margin: a bought option is paid in full.",
        },
      }),
    );
    renderTicket();
    expect(screen.getByTestId("omon-ticket-holdings").textContent).toBe(
      "Opens a long position",
    );
    expect(screen.getByTestId("omon-ticket-maxloss").textContent).toMatch(/premium paid/);
  });
});

describe("confirmation carries the holdings reading", () => {
  it("summarises the holdings, the unbounded loss and the margin estimate before confirm", () => {
    answerRisk(riskOf({}));
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    fireEvent.click(screen.getByTestId("omon-ticket-review"));
    const details = screen.getByTestId("omon-ticket-confirm-details").textContent ?? "";
    expect(details).toMatch(/Holdings: closes 0 · covered by shares 0 · naked 100/);
    expect(details).toMatch(/Max loss: not bounded\. Naked short call/);
    expect(details).toMatch(/Margin estimate: 1,700\.00\./);
  });
});

describe("stale holdings answers", () => {
  it("never shows a margin priced at another limit premium", () => {
    answerRisk(riskOf({}));
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    expect(screen.getByTestId("omon-ticket-margin").textContent).toBe("1,700.00");
    fireEvent.click(screen.getByRole("button", { name: "Limit" }));
    fireEvent.change(screen.getByLabelText("Limit premium"), { target: { value: "3" } });
    // The answer still in hand priced 2.5; at 3.00 it is stale and must not be shown.
    expect(screen.getByTestId("omon-ticket-margin").textContent).toBe("—");
    expect(screen.getByTestId("omon-ticket-holdings").textContent).not.toMatch(
      /covered by shares/,
    );
  });

  it("shows the answer again once it prices the limit premium on the ticket", () => {
    answerRisk(riskOf({ premium: 3 }));
    renderTicket();
    fireEvent.click(screen.getByRole("button", { name: "Sell" }));
    fireEvent.click(screen.getByRole("button", { name: "Limit" }));
    fireEvent.change(screen.getByLabelText("Limit premium"), { target: { value: "3" } });
    expect(screen.getByTestId("omon-ticket-margin").textContent).toBe("1,700.00");
  });
});

describe("confirmation fallback without a holdings answer", () => {
  it("reads a sold put as bounded by its strike, not as an unbounded call", () => {
    useTradingStore.setState({
      pendingConfirm: {
        kind: "submit",
        brokerName: `paper:${PORTFOLIO.portfolio_id}`,
        accountLabel: PORTFOLIO.name,
        payload: {
          symbol: "AAPL261218P00200000",
          side: "sell",
          quantity: 100,
          lot_size: 100,
          limit_price: 2.5,
        },
      },
    });
    render(
      <OmonOrderTicket
        contract={{ ...CONTRACT, optionType: "PUT", strike: 200 }}
        onClose={vi.fn()}
      />,
    );
    const details = screen.getByTestId("omon-ticket-confirm-details").textContent ?? "";
    expect(details).toMatch(/Max loss: 19,750\.00/);
    expect(details).not.toMatch(/not bounded/);
  });
});

describe("sold put loss", () => {
  it("is bounded by the strike less the premium when the premium is known", () => {
    const est = estimateOption("sell", 1, 2.5, 100, "PUT", 90);
    expect(est.maxLoss).toMatchObject({ bounded: true, value: 8750 });
    expect(est.maxLoss.text).toMatch(/bounded by the strike/);
  });

  it("is a bounded null, never a zero, when the premium is missing", () => {
    const est = estimateOption("sell", 1, null, 100, "PUT", 90);
    expect(est.maxLoss).toMatchObject({ bounded: true, value: null });
  });

  it("keeps a sold call unbounded in the fallback reading", () => {
    const est = estimateOption("sell", 1, 2.5, 100, "CALL", 90);
    expect(est.maxLoss.bounded).toBe(false);
  });
});
