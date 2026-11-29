/**
 * POLY pane review fixes: a market the backend listed but that carries no
 * priced outcome still gets a card (its prices show as a dash), so the page
 * range matches the list; a row with no price is a gap, never 0%.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { POLYPane } from "./POLY";

const { mockState } = vi.hoisted(() => ({
  mockState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
  },
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockState.state,
    data: mockState.data,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

function setPayload(data: Record<string, unknown>) {
  mockState.state = "ok";
  mockState.data = {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      offset: 0,
      limit: 20,
      total: 2,
      total_is_lower_bound: false,
      has_more: false,
      liquidity_floor_removed: 0,
      liquidity_unknown: 0,
      min_liquidity_usd: 0,
      tags: [],
      as_of: "2026-11-29T12:00:00Z",
      ...data,
    },
    warnings: [],
    sources: ["polymarket"],
    elapsed_ms: 12,
  };
}

afterEach(() => {
  cleanup();
  mockState.data = undefined;
});

describe("POLY pane review fixes", () => {
  it("lists a page market that has no priced outcome, shows dashes, and keeps the range honest", () => {
    setPayload({
      rows: [
        {
          market_id: "priced",
          question: "Priced?",
          outcome: "YES",
          price: 0.6,
          implied_prob: 60,
          liquidity_usd: 5000,
          end_date: "2099-01-01T00:00:00Z",
          source: "polymarket_gamma",
        },
        {
          market_id: "priced",
          question: "Priced?",
          outcome: "NO",
          price: 0.4,
          implied_prob: 40,
          liquidity_usd: 5000,
          end_date: "2099-01-01T00:00:00Z",
          source: "polymarket_gamma",
        },
      ],
      markets: [
        {
          slug: "priced",
          question: "Priced?",
          kind: "market",
          liquidity: 5000,
          end_date: "2099-01-01T00:00:00Z",
        },
        {
          slug: "unpriced",
          question: "Unpriced?",
          kind: "market",
          liquidity: null,
          end_date: null,
        },
      ],
    });
    render(<POLYPane code="POLY" />);
    expect(screen.getAllByText("Unpriced?").length).toBeGreaterThan(0);
    expect(screen.getByTestId("poly-page-range").textContent).toContain("1–2 of 2");
    // The unpriced card shows dashes for YES and NO, never a fabricated percent.
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });

  it("does not turn a row with no price into a 0% outcome", () => {
    setPayload({
      total: 1,
      rows: [
        { market_id: "blank", question: "Blank?", outcome: "YES", liquidity_usd: null },
      ],
      markets: [{ slug: "blank", question: "Blank?", kind: "market", liquidity: null }],
    });
    render(<POLYPane code="POLY" />);
    expect(screen.getAllByText("Blank?").length).toBeGreaterThan(0);
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("0.0%")).toBeNull();
  });
});
