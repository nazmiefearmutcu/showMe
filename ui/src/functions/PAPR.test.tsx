/**
 * PAPR pane tests: honesty labels, unpriced symbols, empty states, the trade
 * payload, and the live-account confirmation gate on basket and target orders.
 *
 * useFunction and runFunction are mocked. No network call is made.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  PAPRPane,
  draftToLegs,
  describeResult,
  fmtSigned,
  isLiveAccount,
  liveAccountsIn,
  parseAccounts,
  statusTone,
  blankLeg,
  type PaperOverview,
} from "./PAPR";

const mockState = vi.hoisted(() => ({
  overview: undefined as undefined | { data?: PaperOverview },
  state: "ok" as "idle" | "loading" | "ok" | "error" | "refreshing",
  error: null as Error | null,
  refetch: () => {},
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockState.state,
    data: mockState.overview,
    error: mockState.error,
    refetch: mockState.refetch,
  }),
}));

const runFunctionMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/functions")>();
  return { ...actual, runFunction: runFunctionMock };
});

const ACCOUNT = {
  name: "Crypto book",
  label: "PAPER",
  portfolio_id: "pf_0123456789ab",
  cash: 90000,
  equity: 100500.25,
  buying_power: 90000,
  margin_used: 10000,
  unrealized_pnl: 500.25,
  realized_pnl: -20,
  starting_cash: 100000,
  total_pnl: 480.25,
  slippage_bps: 5,
  fee_bps: 10,
  n_positions: 1,
  n_orders: 2,
  n_open_orders: 1,
  last_mark_ts: "2026-11-29T10:00:00+00:00",
  as_of: "2026-11-29T10:00:01+00:00",
  created_at: "2026-11-28T09:00:00+00:00",
};

const OVERVIEW: PaperOverview = {
  status: "ok",
  action: "overview",
  portfolios: [ACCOUNT],
  portfolio_id: ACCOUNT.portfolio_id,
  account: ACCOUNT,
  positions: [
    {
      symbol: "BTC/USDT",
      side: "buy",
      quantity: 0.5,
      entry_price: 78000,
      mark_price: 78500,
      mark_ts: "2026-11-29T10:00:00+00:00",
      notional: 39250,
      margin: 10000,
      leverage: 5,
      margin_mode: "isolated",
      liquidation_price: 62500,
      unrealized_pnl: 250,
      unrealized_pct: 0.64,
      realized_pnl: 0,
      opened_at: "2026-11-28T11:00:00+00:00",
    },
  ],
  orders: [],
  fills: [],
  unpriced: ["XYZ/USDT"],
};

beforeEach(() => {
  mockState.overview = { data: OVERVIEW };
  mockState.state = "ok";
  mockState.error = null;
  mockState.refetch = () => {};
  runFunctionMock.mockReset();
  runFunctionMock.mockResolvedValue({ data: { status: "submitted", action: "order" } });
});

afterEach(() => {
  cleanup();
});

describe("PAPR pane labelling and data", () => {
  it("labels the pane PAPER and states the source", () => {
    render(<PAPRPane code="PAPR" />);
    expect(screen.getAllByText("PAPER").length).toBeGreaterThan(0);
    expect(
      screen.getByText(/Source: PAPER book stored on this machine/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Every figure here is PAPER, not a live account/),
    ).toBeInTheDocument();
  });

  it("shows the account equity and the open position with its mark", () => {
    render(<PAPRPane code="PAPR" />);
    expect(screen.getByText("100,500.25")).toBeInTheDocument();
    expect(screen.getByText("BTC/USDT")).toBeInTheDocument();
    expect(screen.getByText("78,500.00")).toBeInTheDocument();
  });

  it("lists symbols with no live quote as unpriced instead of valuing them", () => {
    render(<PAPRPane code="PAPR" />);
    expect(screen.getByTestId("papr-unpriced")).toHaveTextContent(
      "Unpriced, so not valued: XYZ/USDT",
    );
  });

  it("labels option marks from the OSA model and names the model-marked legs", () => {
    const pos = (OVERVIEW.positions ?? [])[0];
    mockState.overview = {
      data: {
        ...OVERVIEW,
        positions: [{ ...pos, symbol: "AAPL 261218C00190000", mark_source: "model" }],
        model_marked: ["AAPL 261218C00190000"],
        // The backend sends symbol -> reason; the pane lists the symbols.
        unpriced: { "AAPL 261218C00200000": "no model inputs" } as unknown as string[],
      },
    };
    render(<PAPRPane code="PAPR" />);
    expect(screen.getByTestId("papr-model-marked")).toHaveTextContent(
      "Model-marked, not quoted: AAPL 261218C00190000",
    );
    expect(screen.getByText(/78,500\.00 \(model\)/)).toBeInTheDocument();
    expect(screen.getByTestId("papr-unpriced")).toHaveTextContent(
      "Unpriced, so not valued: AAPL 261218C00200000",
    );
  });

  it("shows an honest empty state with the create form when no portfolio exists", () => {
    mockState.overview = { data: { status: "empty", action: "overview", portfolios: [] } };
    render(<PAPRPane code="PAPR" />);
    expect(screen.getByText("New PAPER portfolio")).toBeInTheDocument();
    expect(screen.queryByText("100,500.25")).toBeNull();
  });

  it("shows a clear error state when the engine does not answer", () => {
    mockState.overview = undefined;
    mockState.state = "error";
    mockState.error = new Error("sidecar offline");
    render(<PAPRPane code="PAPR" />);
    expect(screen.getByText("PAPER trading unavailable")).toBeInTheDocument();
    expect(screen.getByText("sidecar offline")).toBeInTheDocument();
  });

  it("has no manual Refresh control", () => {
    render(<PAPRPane code="PAPR" />);
    expect(screen.queryByRole("button", { name: /^refresh$/i })).toBeNull();
  });
});

describe("PAPR trade payload", () => {
  it("sends a market order with a client id and the PAPER portfolio", async () => {
    render(<PAPRPane code="PAPR" />);
    fireEvent.click(screen.getByText("Trade"));
    fireEvent.change(screen.getByLabelText("Symbol"), { target: { value: "btc/usdt" } });
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "0.25" } });
    fireEvent.click(screen.getByRole("button", { name: /place paper order/i }));
    await waitFor(() => expect(runFunctionMock).toHaveBeenCalledTimes(1));
    const [code, opts] = runFunctionMock.mock.calls[0]!;
    expect(code).toBe("PAPR");
    const params = (opts as { params: Record<string, unknown> }).params;
    expect(params.action).toBe("order");
    expect(params.portfolio).toBe("pf_0123456789ab");
    expect(params.symbol).toBe("BTC/USDT");
    expect(params.quantity).toBe(0.25);
    expect(params.order_type).toBe("market");
    expect(params.leverage).toBe(1);
    expect(typeof params.client_id).toBe("string");
  });

  it("offers leverage only for crypto symbols", () => {
    render(<PAPRPane code="PAPR" />);
    fireEvent.click(screen.getByText("Trade"));
    expect(screen.queryByTestId("papr-leverage")).toBeNull();
    fireEvent.change(screen.getByLabelText("Symbol"), { target: { value: "ETH/USDT" } });
    expect(screen.getByTestId("papr-leverage")).toBeInTheDocument();
  });
});

describe("PAPR live-account confirmation", () => {
  it("treats only non-PAPER names as live", () => {
    expect(isLiveAccount("paper:pf_0123456789ab")).toBe(false);
    expect(isLiveAccount("paper")).toBe(false);
    expect(isLiveAccount("binance-main")).toBe(true);
    expect(liveAccountsIn(["paper:pf_1", "binance-main", "binance-main"])).toEqual([
      "binance-main",
    ]);
  });

  it("requires a typed label before a live target order can be sent", () => {
    render(<PAPRPane code="PAPR" />);
    fireEvent.click(screen.getByText("Target"));
    fireEvent.change(screen.getByLabelText("Account"), {
      target: { value: "binance-main" },
    });
    fireEvent.change(screen.getByLabelText("Symbol"), { target: { value: "BTC/USDT" } });
    fireEvent.change(screen.getByLabelText("Target quantity (signed)"), {
      target: { value: "1" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send delta/i }));
    expect(screen.getByText("Type the account label to confirm.")).toBeInTheDocument();
    expect(runFunctionMock).not.toHaveBeenCalled();
  });
});

describe("PAPR basket live gate", () => {
  it("keeps Submit basket disabled until a live leg has its typed label", () => {
    render(<PAPRPane code="PAPR" />);
    fireEvent.click(screen.getByText("Multi-leg"));
    fireEvent.change(screen.getByLabelText("Leg 1 account"), {
      target: { value: "binance-main" },
    });
    fireEvent.change(screen.getByLabelText("Leg 1 symbol"), {
      target: { value: "BTC/USDT" },
    });
    fireEvent.change(screen.getByLabelText("Leg 1 quantity"), { target: { value: "1" } });
    const submit = screen.getByRole("button", {
      name: /submit basket/i,
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Account label for binance-main"), {
      target: { value: "binance-main" },
    });
    expect(submit.disabled).toBe(false);
  });
});

describe("PAPR helpers", () => {
  it("draftToLegs refuses an incomplete leg and reports its number", () => {
    const result = draftToLegs([
      { ...blankLeg(), broker: "paper:pf_1", symbol: "BTC/USDT", quantity: "" },
    ]);
    expect(result.error).toBe("Leg 1: quantity must be positive.");
    expect(result.legs).toEqual([]);
  });

  it("draftToLegs builds the payload the handler reads", () => {
    const result = draftToLegs([
      {
        broker: " paper:pf_1 ",
        symbol: "btc/usdt",
        side: "sell",
        quantity: "2",
        order_type: "limit",
        limit_price: "79000",
      },
    ]);
    expect(result.error).toBeNull();
    expect(result.legs).toEqual([
      {
        broker: "paper:pf_1",
        symbol: "BTC/USDT",
        side: "sell",
        quantity: 2,
        order_type: "limit",
        limit_price: 79000,
      },
    ]);
  });

  it("draftToLegs requires at least one leg", () => {
    expect(draftToLegs([]).error).toBe("Add at least one leg.");
  });

  it("parseAccounts trims and drops duplicates and blanks", () => {
    expect(parseAccounts(" a , b,a, ,c ")).toEqual(["a", "b", "c"]);
  });

  it("fmtSigned keeps the sign and renders a missing value as the dash glyph", () => {
    expect(fmtSigned(12.5)).toBe("+12.50");
    expect(fmtSigned(-3)).toBe("-3.00");
    // float noise below a cent is zero, never "-0.00"
    expect(fmtSigned(-0.0000004)).toBe("0.00");
    expect(fmtSigned(null)).toBe("—");
  });

  it("statusTone marks only explicit success positive", () => {
    expect(statusTone("placed")).toBe("positive");
    expect(statusTone("preview")).toBe("muted");
    expect(statusTone("failed")).toBe("negative");
    expect(statusTone("partial")).toBe("warn");
    expect(statusTone(undefined)).toBe("muted");
  });

  it("describeResult prefers the backend reason", () => {
    expect(describeResult({ status: "failed", reason: "no live price" })).toBe(
      "failed: no live price",
    );
    expect(describeResult({ status: "ok", action: "top_up" })).toBe("ok (top up)");
  });
});
