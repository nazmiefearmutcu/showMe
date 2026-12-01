/**
 * OSA "Send basket to paper": the planner refuses a basket with a failing leg
 * (naming it by position and sending nothing), and a complete basket goes to the
 * PAPR basket action with each leg priced from the OSA model premium x 100.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OSAPane } from "./OSA";

const { runFunction, sidecarFetch, mockFn } = vi.hoisted(() => ({
  runFunction: vi.fn(),
  sidecarFetch: vi.fn(),
  mockFn: {
    state: "ok" as "idle" | "loading" | "ok" | "error" | "refreshing",
    data: undefined as { data?: unknown } | undefined,
  },
}));

vi.mock("@/lib/functions", () => ({
  runFunction: (...args: unknown[]) => runFunction(...args),
}));

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: null,
    refetch: vi.fn(),
  }),
}));

const PORTFOLIO = "pf_0123456789ab";

/** An OSA payload whose rows carry the per-share model premium of each leg. */
function okPayload(premiums: Array<number | null>) {
  return {
    data: {
      status: "ok",
      spot: 100,
      spot_source: "entered",
      rows: premiums.map((premium, i) => ({ leg: i + 1, premium: premium ?? undefined })),
      curve: [],
      pnl_curve: [],
      summary: {},
    },
  };
}

function seedLegs(legs: Array<Record<string, unknown>>) {
  localStorage.setItem("showme.osa.legs", JSON.stringify(legs));
}

// EXP Y to the fixture expiry date, measured from now, so the planner sees a consistent leg.
const EXP_Y = (Date.UTC(2026, 11, 18, 21) - Date.now()) / (365 * 86400 * 1000);

const TWO_LEGS = [
  { qty: 1, strike: 190, type: "CALL", expiry: EXP_Y, vol: 0.3, expiryDate: "2026-12-18" },
  { qty: -1, strike: 200, type: "CALL", expiry: EXP_Y, vol: 0.3, expiryDate: "2026-12-18" },
];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("showme.osa.underlying", "AAPL");
  localStorage.setItem("showme.osa.basket_portfolio", PORTFOLIO);
  sidecarFetch.mockReset();
  sidecarFetch.mockRejectedValue(new Error("offline"));
  runFunction.mockReset();
  mockFn.state = "ok";
  mockFn.data = okPayload([5.2, 2.1]);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("OSA basket send", () => {
  it("refuses a basket whose leg has no expiry date, names the leg, and calls nothing", async () => {
    seedLegs([{ qty: 1, strike: 190, type: "CALL", expiry: 0.5, vol: 0.3 }, TWO_LEGS[1]]);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Send basket to paper" }));
    const refused = await screen.findByTestId("osa-basket-refused");
    expect(refused.textContent).toContain("Leg 1: expiry is not set");
    expect(runFunction).not.toHaveBeenCalled();
  });

  it("refuses a basket when the paper portfolio id is not a portfolio id", () => {
    localStorage.setItem("showme.osa.basket_portfolio", "my book");
    seedLegs(TWO_LEGS);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Send basket to paper" }));
    expect(screen.getByText(/paper portfolio id/)).toBeInTheDocument();
    expect(runFunction).not.toHaveBeenCalled();
  });

  it("waits for a refresh before sending, so stale premiums are never sent", () => {
    mockFn.state = "refreshing";
    seedLegs(TWO_LEGS);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Send basket to paper" }));
    expect(screen.getByText(/Premiums are still loading/)).toBeInTheDocument();
    expect(runFunction).not.toHaveBeenCalled();
  });

  it("refuses the whole basket when one leg has no model premium", async () => {
    mockFn.data = okPayload([5.2, null]);
    seedLegs(TWO_LEGS);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Send basket to paper" }));
    const refused = await screen.findByTestId("osa-basket-refused");
    expect(refused.textContent).toContain("Leg 2: no model premium for this leg yet");
    expect(runFunction).not.toHaveBeenCalled();
  });

  it("sends a complete basket to PAPR in plan order, priced at premium x 100", async () => {
    runFunction.mockResolvedValue({
      data: {
        status: "ok",
        label: "PAPER",
        placed: 2,
        failed: 0,
        model_priced_legs: 2,
        legs: [
          {
            index: 1,
            symbol: "AAPL  261218C00200000",
            side: "sell",
            quantity: 1,
            reference_price: 210,
            price_source: "model",
            status: "placed",
          },
          {
            index: 0,
            symbol: "AAPL  261218C00190000",
            side: "buy",
            quantity: 1,
            reference_price: 520,
            price_source: "model",
            status: "placed",
          },
        ],
      },
    });
    seedLegs(TWO_LEGS);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Send basket to paper" }));
    await waitFor(() => expect(runFunction).toHaveBeenCalledTimes(1));
    const [code, opts] = runFunction.mock.calls[0] as [
      string,
      { params: Record<string, unknown> },
    ];
    expect(code).toBe("PAPR");
    expect(opts.params.action).toBe("basket_submit");
    const legs = JSON.parse(String(opts.params.legs)) as Array<Record<string, unknown>>;
    // Sells first: the short 200 call leads, then the long 190 call.
    expect(legs.map((l) => [l.side, l.symbol, l.quantity, l.model_price])).toEqual([
      ["sell", "AAPL  261218C00200000", 1, 210],
      ["buy", "AAPL  261218C00190000", 1, 520],
    ]);
    expect(legs.every((l) => l.broker === `paper:${PORTFOLIO}`)).toBe(true);
    const result = await screen.findByTestId("osa-basket-result");
    expect(result.textContent).toContain("2 placed, 0 failed");
    expect(result.textContent).toContain("2 leg(s) priced from the model");
  });

  it("previews with basket_preview and places nothing", async () => {
    runFunction.mockResolvedValue({
      data: { status: "preview", label: "PAPER", legs: [], model_priced_legs: 2 },
    });
    seedLegs(TWO_LEGS);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Preview basket" }));
    await waitFor(() => expect(runFunction).toHaveBeenCalledTimes(1));
    expect(
      (runFunction.mock.calls[0] as [string, { params: Record<string, unknown> }])[1].params
        .action,
    ).toBe("basket_preview");
    expect((await screen.findByTestId("osa-basket-result")).textContent).toContain(
      "preview, nothing placed",
    );
  });

  it("stores the expiry date typed into the leg editor with the leg", () => {
    seedLegs([{ qty: 1, strike: 190, type: "CALL", expiry: 0.5, vol: 0.3 }]);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.change(screen.getByLabelText("Leg 1 expiry date"), {
      target: { value: "2026-12-18" },
    });
    const stored = JSON.parse(localStorage.getItem("showme.osa.legs") ?? "[]");
    expect(stored[0].expiryDate).toBe("2026-12-18");
  });
});
