/**
 * DES wiring for the company overview. The overview panels mount under the
 * equity description and never under a crypto profile (no equity verdicts or
 * SEC filings exist for a token).
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESPane } from "./DES";

vi.mock("@/chart/Chart", () => ({
  Chart: () => <div data-testid="chart-engine" />,
}));

vi.mock("@/viz", () => ({
  Donut: () => <div data-testid="ownership-donut" />,
}));

vi.mock("@/lib/market-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/market-data")>();
  return {
    ...actual,
    useLiveQuote: () => ({
      transportState: "idle",
      lastTick: null,
      lastTickAt: null,
      snapshot: null,
      freshnessMs: null,
      stale: false,
      refreshing: false,
    }),
    useLiveQuotes: () => ({ snapshots: {}, ticks: {} }),
  };
});

const useFunctionMock = vi.fn();
vi.mock("@/lib/useFunction", () => ({
  useFunction: () => useFunctionMock(),
}));

afterEach(() => {
  cleanup();
  useFunctionMock.mockReset();
});

function withProfile(profile: Record<string, unknown>) {
  useFunctionMock.mockReturnValue({
    state: "ok",
    data: {
      status: "ok",
      data: { status: "ok", ...profile },
      sources: ["yfinance"],
      elapsed_ms: 12,
    },
    error: null,
    refetch: vi.fn(),
  });
}

describe("DES company overview wiring", () => {
  it("mounts the overview under an equity profile", () => {
    withProfile({
      symbol: "AAPL",
      longName: "Apple Inc.",
      sector: "Technology",
      industry: "Consumer Electronics",
      asset_class: "EQUITY",
      currency: "USD",
      key_stats: {
        source: "yfinance",
        as_of: "2026-11-29T00:00:00+00:00",
        groups: [
          {
            id: "valuation",
            label: "Valuation",
            items: [{ key: "trailingPE", label: "P/E (TTM)", value: 31.2, unit: "x" }],
          },
        ],
      },
      verdicts: [],
      short_interest: {
        status: "unavailable",
        reason:
          "The market-data provider did not return short-interest fields for this ticker.",
      },
    });
    render(<DESPane code="DES" symbol="AAPL" />);
    expect(screen.getByTestId("des-overview")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Key stats" })).toBeTruthy();
    expect(screen.getByText("31.2x")).toBeTruthy();
  });

  it("does not mount the overview for a crypto profile", () => {
    withProfile({
      symbol: "BTC",
      name: "Bitcoin",
      asset_class: "CRYPTO",
      market_cap: 1_900_000_000_000,
      key_stats: {
        groups: [
          {
            id: "valuation",
            label: "Valuation",
            items: [{ key: "trailingPE", label: "P/E (TTM)", value: 1, unit: "x" }],
          },
        ],
      },
    });
    render(<DESPane code="DES" symbol="BTC" />);
    expect(screen.queryByTestId("des-overview")).toBeNull();
  });
});
