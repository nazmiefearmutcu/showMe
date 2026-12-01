/**
 * SUPH pane: honesty states for crypto supply history.
 *
 * Pins:
 *  - burned supply is always a dash with the no-free-source note, never zero;
 *  - a missing reported supply renders a dash, not zero;
 *  - the window control drives the request params;
 *  - an invalid or unknown asset shows its reason instead of an empty chart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SUPHPane } from "./SUPH";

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

function okPayload(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      symbol: "BTC",
      days: "365",
      as_of: "2026-11-29T10:00:00+00:00",
      source: "coingecko",
      series: [
        { t: 1_700_000_000_000, implied_circulating: 19_000_000, price_usd: 50_000 },
        { t: 1_700_086_400_000, implied_circulating: null, price_usd: 51_000 },
        { t: 1_700_172_800_000, implied_circulating: 19_100_000, price_usd: 52_000 },
      ],
      snapshot: {
        circulating_supply: 19_700_000,
        total_supply: 21_000_000,
        max_supply: 21_000_000,
        burned_supply: null,
      },
      ...overrides,
    },
    sources: ["coingecko"],
    warnings: [],
  };
}

describe("SUPH pane", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockState.state = "ok";
    mockState.data = okPayload();
    mockState.error = null;
    useFunctionSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("shows burned supply as a gap with the no-free-source note", () => {
    render(<SUPHPane code="SUPH" symbol="BTC" />);
    expect(screen.getByText("Burned")).toBeTruthy();
    expect(screen.getAllByText(/Burned supply not shown/).length).toBeGreaterThan(0);
  });

  it("shows a dash for a reported supply that is absent, never zero", () => {
    mockState.data = okPayload({
      snapshot: {
        circulating_supply: 19_700_000,
        total_supply: null,
        max_supply: null,
        burned_supply: null,
      },
    });
    render(<SUPHPane code="SUPH" symbol="BTC" />);
    expect(screen.getByText("not reported")).toBeTruthy();
    expect(screen.getByText("uncapped or not reported")).toBeTruthy();
    expect(screen.queryByText("0")).toBeNull();
  });

  it("names the source and as-of time in the footer", () => {
    render(<SUPHPane code="SUPH" symbol="BTC" />);
    expect(screen.getAllByText("coingecko").length).toBeGreaterThan(0);
    expect(screen.getAllByText("2026-11-29 10:00").length).toBeGreaterThan(0);
  });

  it("sends the chosen window to the backend", () => {
    render(<SUPHPane code="SUPH" symbol="BTC" />);
    fireEvent.click(screen.getByRole("button", { name: "30D" }));
    const last = useFunctionSpy.mock.calls[useFunctionSpy.mock.calls.length - 1][0] as {
      params: Record<string, unknown>;
    };
    expect(last.params.days).toBe("30");
  });

  it("explains an invalid asset instead of drawing a chart", () => {
    mockState.data = {
      data: {
        status: "invalid_input",
        reason: "Enter a crypto ticker such as BTC, ETH or SOL.",
        series: [],
        snapshot: {},
      },
      sources: [],
      warnings: [],
    };
    render(<SUPHPane code="SUPH" symbol="BTC" />);
    expect(screen.getByText("Enter a crypto ticker")).toBeTruthy();
  });

  it("reports an unknown asset as not found", () => {
    mockState.data = {
      data: {
        status: "not_found",
        reason: "CoinGecko has no asset for ZZZZ.",
        series: [],
        snapshot: {},
      },
      sources: [],
      warnings: [],
    };
    render(<SUPHPane code="SUPH" symbol="ZZZZ" />);
    expect(screen.getByText("Asset not found")).toBeTruthy();
  });
});
