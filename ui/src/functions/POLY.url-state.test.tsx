/**
 * POLY pane — shared-link restore of the open market.
 *
 * `poly_market=<slug>` in the page URL reopens that Polymarket detail on load;
 * the open slug is mirrored back with replaceState, and closing the detail
 * removes both the slug and the detail tab. Invalid values are ignored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { POLYPane, marketFromUrl, POLY_MARKET_PARAM } from "./POLY";

const { useFunctionSpy } = vi.hoisted(() => ({ useFunctionSpy: vi.fn() }));

/** One listed market, so the list (and the detail column beside it) renders. */
function listPayload() {
  return {
    state: "ok" as const,
    data: {
      status: "ok",
      sources: ["polymarket"],
      elapsed_ms: 100,
      data: {
        status: "ok",
        data_mode: "delayed_reference",
        as_of: "2026-09-11T12:00:00Z",
        rows: [
          {
            market_id: "will-rates-fall-2026",
            question: "Will rates fall in 2026?",
            outcome: "Yes",
            price: 0.4,
            implied_prob: 40,
            liquidity_usd: 50_000,
            end_date: "2099-01-01T00:00:00Z",
          },
        ],
      },
    },
  };
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    useFunctionSpy(args);
    return { ...listPayload(), error: null, refetch: vi.fn() };
  },
}));

vi.mock("@/lib/useVisibilityTick", () => ({ useVisibilityTick: () => 0 }));

function setUrl(search: string) {
  window.history.replaceState(window.history.state, "", `/${search}`);
}

beforeEach(() => {
  localStorage.clear();
  useFunctionSpy.mockClear();
  setUrl("");
});

afterEach(() => {
  cleanup();
  setUrl("");
});

describe("marketFromUrl", () => {
  it("reads a valid Gamma slug", () => {
    expect(marketFromUrl(`?${POLY_MARKET_PARAM}=will-rates-fall-2026`)).toBe(
      "will-rates-fall-2026",
    );
  });

  it("ignores missing, empty and malformed values", () => {
    expect(marketFromUrl("")).toBeNull();
    expect(marketFromUrl(`?${POLY_MARKET_PARAM}=`)).toBeNull();
    expect(marketFromUrl(`?${POLY_MARKET_PARAM}=Has%20Spaces`)).toBeNull();
    expect(marketFromUrl(`?${POLY_MARKET_PARAM}=KXUPPER-TICKER`)).toBeNull();
  });
});

describe("POLY pane — shared link restores the open market", () => {
  it("reopens the detail for the slug named in the URL", () => {
    setUrl(`?${POLY_MARKET_PARAM}=will-rates-fall-2026`);
    render(<POLYPane code="POLY" />);
    expect(screen.getByTestId("poly-detail")).toBeInTheDocument();
    expect(useFunctionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          slug: "will-rates-fall-2026",
          section: "overview",
        }),
      }),
    );
  });

  it("opens no detail for an invalid slug in the URL", () => {
    setUrl(`?${POLY_MARKET_PARAM}=Not%20A%20Slug`);
    render(<POLYPane code="POLY" />);
    expect(screen.queryByTestId("poly-detail")).toBeNull();
  });

  it("opens no detail when the URL names no market", () => {
    render(<POLYPane code="POLY" />);
    expect(screen.queryByTestId("poly-detail")).toBeNull();
    expect(window.location.search).toBe("");
  });

  it("mirrors the open slug into the URL and removes it (with the tab) on close", () => {
    setUrl(`?${POLY_MARKET_PARAM}=will-rates-fall-2026&poly_tab=book`);
    render(<POLYPane code="POLY" />);
    expect(window.location.search).toContain(`${POLY_MARKET_PARAM}=will-rates-fall-2026`);
    fireEvent.click(screen.getByRole("button", { name: "Close market detail" }));
    expect(screen.queryByTestId("poly-detail")).toBeNull();
    expect(window.location.search).toBe("");
  });
});
