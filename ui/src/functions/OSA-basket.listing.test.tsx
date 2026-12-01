/**
 * OSA basket listing refusals: when the backend finds a leg that is not on the
 * listed option chain (or cannot read the chain), the pane shows the whole basket
 * as refused and names each failing leg by position. Nothing is shown as sent.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

const EXP_Y = (Date.UTC(2026, 11, 18, 21) - Date.now()) / (365 * 86400 * 1000);

const TWO_LEGS = [
  { qty: 1, strike: 190, type: "CALL", expiry: EXP_Y, vol: 0.3, expiryDate: "2026-12-18" },
  { qty: -1, strike: 195, type: "CALL", expiry: EXP_Y, vol: 0.3, expiryDate: "2026-12-18" },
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

describe("OSA basket listing refusals", () => {
  it("shows a listing refusal from the backend as a refused basket naming the leg", async () => {
    runFunction.mockResolvedValue({
      data: {
        status: "rejected",
        label: "PAPER",
        placed: 0,
        legs: [],
        errors: [
          {
            // The sell 195 leg is sent first (sells first), so it is position 0 in the basket sent.
            index: 0,
            status: "unlisted",
            reason:
              "strike 195 CALL is not listed for AAPL 2026-12-18 (nearest listed: 190, 200)",
          },
        ],
      },
    });
    seedLegs(TWO_LEGS);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Send basket to paper" }));
    const refused = await screen.findByTestId("osa-basket-refused");
    expect(refused.textContent).toContain("Basket not sent.");
    expect(refused.textContent).toContain("Leg 2: strike 195 CALL is not listed");
    expect(refused.textContent).not.toContain("Leg 1:");
    expect(screen.queryByRole("list", { name: "Basket legs" })).toBeNull();
  });

  it("names the strategy leg position, not the sell-first position in the sent basket", async () => {
    runFunction.mockResolvedValue({
      data: {
        status: "rejected",
        legs: [],
        errors: [{ index: 1, status: "unlisted", reason: "strike 190 CALL is not listed" }],
      },
    });
    seedLegs(TWO_LEGS);
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Send basket to paper" }));
    const refused = await screen.findByTestId("osa-basket-refused");
    expect(refused.textContent).toContain("Leg 1: strike 190 CALL is not listed");
    expect(refused.textContent).not.toContain("Leg 2:");
  });

  it("refuses a preview the same way, and the note says the chain is checked", async () => {
    runFunction.mockResolvedValue({
      data: {
        status: "rejected",
        legs: [],
        errors: [
          {
            // The buy 190 leg is position 1 in the sent basket (sells first), and it is Leg 1 as entered.
            index: 1,
            status: "unlisted",
            reason: "expiry 2026-12-18 is not listed for AAPL",
          },
        ],
      },
    });
    seedLegs(TWO_LEGS);
    render(<OSAPane code="OSA" symbol="SPY" />);
    expect(screen.getByText(/must be on the listed option chain/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview basket" }));
    const refused = await screen.findByTestId("osa-basket-refused");
    expect(refused.textContent).toContain(
      "Leg 1: expiry 2026-12-18 is not listed for AAPL",
    );
    expect(runFunction).toHaveBeenCalledWith("PAPR", expect.anything());
  });
});
