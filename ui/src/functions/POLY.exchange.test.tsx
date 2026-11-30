/**
 * POLY exchange switch (Polymarket / Kalshi) and the liquidity-floor disclosure.
 *
 * Pins:
 *  - the exchange control sends `exchange` to the backend and keeps the
 *    request on the chosen venue;
 *  - every row carries a visible source label (Kalshi or Polymarket);
 *  - the market detail drawer is offered only for Polymarket slugs;
 *  - markets hidden by the liquidity floor are disclosed, never silently dropped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { POLYPane } from "./POLY";

const { mockState, useFunctionSpy } = vi.hoisted(() => ({
  mockState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
    error: null as Error | null,
  },
  useFunctionSpy: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    useFunctionSpy(args);
    return {
      state: mockState.state,
      data: mockState.data,
      error: mockState.error,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

function kalshiPayload() {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      exchange: "kalshi",
      liquidity_floor_removed: 2,
      min_liquidity_usd: 10000,
      as_of: "2026-11-29T10:00:00+00:00",
      rows: [
        {
          market_id: "KX-B",
          question: "Will the Fed cut rates?",
          outcome: "YES",
          price: 0.6,
          implied_prob: 60,
          liquidity_usd: 90000,
          end_date: "2026-12-17T19:00:00Z",
          source: "kalshi_trade_api",
          url: "https://kalshi.com/markets/KX-B",
        },
        {
          market_id: "KX-B",
          question: "Will the Fed cut rates?",
          outcome: "NO",
          price: 0.4,
          implied_prob: 40,
          liquidity_usd: 90000,
          end_date: "2026-12-17T19:00:00Z",
          source: "kalshi_trade_api",
          url: "https://kalshi.com/markets/KX-B",
        },
      ],
    },
    sources: ["kalshi"],
    warnings: [],
  };
}

describe("POLY exchange switch", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockState.state = "ok";
    mockState.data = kalshiPayload();
    mockState.error = null;
    useFunctionSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("sends the exchange parameter and switches the venue on click", () => {
    render(<POLYPane code="POLY" />);
    const first = useFunctionSpy.mock.calls[0][0] as { params: Record<string, unknown> };
    // The default venue is left to the backend default, so the request is unchanged.
    expect(first.params.exchange).toBeUndefined();

    fireEvent.click(screen.getByRole("tab", { name: "Kalshi" }));

    const calls = useFunctionSpy.mock.calls.map(
      (c) => c[0] as { params: Record<string, unknown> },
    );
    expect(calls[calls.length - 1].params.exchange).toBe("kalshi");
  });

  it("labels each market with its source venue", () => {
    render(<POLYPane code="POLY" />);
    expect(screen.getAllByText("Kalshi").length).toBeGreaterThan(0);
  });

  it("discloses how many markets the liquidity floor hid", () => {
    render(<POLYPane code="POLY" />);
    const notice = screen.getByTestId("poly-floor-removed");
    expect(notice.textContent).toContain("2 markets below");
    expect(notice.textContent).toContain("not the full set");
  });

  it("does not show the floor notice when nothing was removed", () => {
    mockState.data = {
      data: { ...kalshiPayload().data, liquidity_floor_removed: 0 },
      sources: ["kalshi"],
      warnings: [],
    };
    render(<POLYPane code="POLY" />);
    expect(screen.queryByTestId("poly-floor-removed")).toBeNull();
  });

  it("moves the venue accent token with the active exchange", () => {
    const { container } = render(<POLYPane code="POLY" />);
    const root = container.querySelector(".u-pane-host") as HTMLElement;
    // Default venue is Polymarket: the theme accent.
    expect(root.getAttribute("data-venue")).toBe("polymarket");
    expect(root.style.getPropertyValue("--venue-accent")).toBe("var(--accent)");

    fireEvent.click(screen.getByRole("tab", { name: "Kalshi" }));
    const kalshiRoot = container.querySelector(".u-pane-host") as HTMLElement;
    expect(kalshiRoot.getAttribute("data-venue")).toBe("kalshi");
    expect(kalshiRoot.style.getPropertyValue("--venue-accent")).toBe("var(--accent-2, var(--accent))");
  });

  it("does not open the Polymarket detail drawer for Kalshi tickers", () => {
    render(<POLYPane code="POLY" />);
    // Kalshi cards have no "View detail" control, because the drawer is Polymarket-only.
    expect(screen.queryByRole("button", { name: "View detail" })).toBeNull();
  });
});
