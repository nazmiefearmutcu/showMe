/**
 * SWQ price impact card: the mid-based figure is primary when both USD prices
 * exist; otherwise the aggregator's reported figure is shown and labelled as such.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { SWQPane } from "./SWQ";

const { mockState } = vi.hoisted(() => ({
  mockState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
    error: null as Error | null,
  },
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockState.state,
    data: mockState.data,
    error: mockState.error,
    refetch: vi.fn(),
  }),
}));

function payload(quote: Record<string, unknown>) {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      as_of: "2026-11-29T10:00:00+00:00",
      source: "jupiter_lite_api",
      slippage_bps: 50,
      read_only: true,
      quote: {
        out_amount: 2.5,
        min_received: 2.4875,
        implied_rate: 2.5,
        route: [],
        ...quote,
      },
    },
    sources: ["jupiter_lite_api"],
    warnings: [],
  };
}

describe("SWQ price impact card", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockState.state = "ok";
    mockState.error = null;
  });

  afterEach(() => {
    cleanup();
  });

  it("shows the mid-based impact and labels it against mid when USD prices exist", () => {
    mockState.data = payload({ price_impact_pct: 0.02, price_impact_mid_pct: 0.4 });
    render(<SWQPane code="SWQ" />);
    expect(screen.getByText("0.400%")).toBeTruthy();
    expect(screen.getByText("vs mid (USD prices)")).toBeTruthy();
  });

  it("falls back to the reported impact, labelled as reported, when no mid is available", () => {
    mockState.data = payload({ price_impact_pct: 0.02, price_impact_mid_pct: null });
    render(<SWQPane code="SWQ" />);
    expect(screen.getByText("0.020%")).toBeTruthy();
    expect(screen.getByText("as reported by the aggregator")).toBeTruthy();
  });
});
