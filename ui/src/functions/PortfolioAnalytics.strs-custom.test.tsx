/**
 * STRS custom mode (surface-stress-pnl): choosing MODE custom shows the shock vector editor
 * and the request carries action=custom with the typed shocks as fractions. The compare
 * request keeps its original shape.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
const mockArgs: {
  current: {
    code?: string;
    symbol?: string;
    params?: Record<string, unknown>;
    enabled?: boolean;
  } | null;
} = { current: null };
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    mockArgs.current = args as (typeof mockArgs)["current"];
    return mockReturn.current;
  },
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

import { PortfolioAnalyticsPane } from "./PortfolioAnalytics";

function mockIdle() {
  mockReturn.current = {
    state: "idle",
    data: undefined,
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mockReturn.current = null;
  mockArgs.current = null;
});

describe("PortfolioAnalytics STRS custom shock vector", () => {
  it("keeps the compare request shape by default", () => {
    mockIdle();
    render(<PortfolioAnalyticsPane code="STRS" symbol="" />);
    expect(screen.queryByRole("group", { name: "Shock vector" })).toBeNull();
    expect(mockArgs.current?.params).toEqual({ action: "compare", refresh_prices: true });
  });

  it("custom mode shows the editor and sends the typed shocks as fractions", () => {
    vi.useFakeTimers();
    mockIdle();
    render(<PortfolioAnalyticsPane code="STRS" symbol="" />);
    const modeGroup = screen.getByLabelText("MODE");
    fireEvent.click(within(modeGroup).getByRole("button", { name: "custom" }));

    expect(screen.getByText("Shock vector")).toBeTruthy();
    const assetClass = screen.getByLabelText("Row 1 asset class") as HTMLInputElement;
    fireEvent.change(assetClass, { target: { value: "equity" } });
    fireEvent.change(screen.getByLabelText("Row 1 shock percent"), {
      target: { value: "-20" },
    });
    fireEvent.change(screen.getByLabelText("Horizon in days"), { target: { value: "7" } });
    fireEvent.change(screen.getByLabelText("Scenario name"), {
      target: { value: "Desk shock" },
    });
    // Typing does not start a run per keystroke: nothing is sent until the edits pause.
    expect(mockArgs.current?.params).toEqual({ action: "custom", refresh_prices: true, asset_class_shocks: {}, sector_shocks: {}, symbol_shocks: {} });
    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(mockArgs.current?.params).toEqual({
      action: "custom",
      refresh_prices: true,
      asset_class_shocks: { EQUITY: -0.2 },
      sector_shocks: {},
      symbol_shocks: {},
      name: "Desk shock",
      horizon_days: 7,
    });
  });

  it("pauses the run while a typed shock row is invalid, and resumes once it is fixed", () => {
    vi.useFakeTimers();
    mockIdle();
    render(<PortfolioAnalyticsPane code="STRS" symbol="" />);
    fireEvent.click(
      within(screen.getByLabelText("MODE")).getByRole("button", { name: "custom" }),
    );
    fireEvent.change(screen.getByLabelText("Row 1 asset class"), {
      target: { value: "equity" },
    });
    fireEvent.change(screen.getByLabelText("Row 1 shock percent"), {
      target: { value: "minus twenty" },
    });
    expect(mockArgs.current?.enabled).toBe(false);
    expect(screen.getByTestId("strs-shock-blocked").textContent).toContain(
      "Fix 1 shock row to run",
    );

    fireEvent.change(screen.getByLabelText("Row 1 shock percent"), {
      target: { value: "-20" },
    });
    expect(mockArgs.current?.enabled).toBe(true);
    expect(screen.queryByTestId("strs-shock-blocked")).toBeNull();
  });

  it("the live toggle still applies in custom mode", () => {
    mockIdle();
    render(<PortfolioAnalyticsPane code="STRS" symbol="" />);
    fireEvent.click(
      within(screen.getByLabelText("MODE")).getByRole("button", { name: "custom" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "LIVE" }));
    expect(mockArgs.current?.params).toEqual(
      expect.objectContaining({ action: "custom", refresh_prices: false }),
    );
  });
});
