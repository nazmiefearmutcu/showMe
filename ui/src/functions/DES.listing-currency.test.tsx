/**
 * DES: an equity listed outside the US shows its market cap in the listing currency and is not
 * converted as if it were USD (wrong value before this fix).
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESPane } from "./DES";

vi.mock("@/chart/Chart", () => ({
  Chart: () => <div data-testid="chart-engine" />,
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

const SAP = {
  symbol: "SAP.DE",
  name: "SAP SE",
  longName: "SAP SE",
  asset_class: "EQUITY",
  exchange: "GER",
  currency: "EUR",
  regularMarketPrice: 180,
  currentPrice: 180,
  marketCap: 2_500_000_000_000,
  fiftyTwoWeekHigh: 200,
  fiftyTwoWeekLow: 120,
  source: "yfinance",
};

function payload(profile: Record<string, unknown>) {
  return {
    state: "ok",
    data: {
      status: "ok",
      data: { status: "ok", ...profile },
      sources: ["yfinance"],
      elapsed_ms: 12,
    },
    error: null,
    refetch: vi.fn(),
  };
}

beforeEach(() => {
  useFunctionMock.mockReturnValue(payload(SAP));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("DES listing currency", () => {
  it("shows the market cap of a EUR listing in euros, not converted from USD", () => {
    render(<DESPane code="DES" symbol="SAP.DE" />);
    expect(screen.getByText("€2.5T")).toBeTruthy();
    expect(screen.queryByText(/\$2\.5T/)).toBeNull();
  });
});
