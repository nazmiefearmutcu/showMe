/**
 * MLSIG model library in the ML Signals pane (quant-ml-model-library-selection, wave 5 finish).
 * The pane sends the model family, selection rule and tuning the user picks, and the defaults
 * match the backend's own defaults.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
const mockArgs: {
  current: { code?: string; symbol?: string; params?: Record<string, unknown> } | null;
} = { current: null };
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    mockArgs.current = args as (typeof mockArgs)["current"];
    return mockReturn.current;
  },
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

import { PortfolioAnalyticsPane } from "./PortfolioAnalytics";

function mockNeedsInput() {
  mockReturn.current = {
    state: "ok",
    data: {
      data: { status: "needs_input", reason: "No live model run was requested." },
      metadata: { live: false },
      sources: [],
      warnings: [],
      elapsed_ms: 5,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
  mockArgs.current = null;
});

describe("MLSIG model library controls in the pane", () => {
  it("defaults send the backend defaults for model, rule and tuning", () => {
    mockNeedsInput();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);
    expect(mockArgs.current?.params).toMatchObject({
      model_family: "auto",
      selection_rule: "oos_logloss",
      tune: false,
      search_mode: "grid",
    });
  });

  it("sends the chosen family, rule and random tuning", () => {
    mockNeedsInput();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "ridge" } });
    fireEvent.click(screen.getByRole("button", { name: "Sharpe" }));
    fireEvent.click(screen.getByRole("button", { name: "Random" }));
    expect(mockArgs.current?.params).toMatchObject({
      model_family: "ridge",
      selection_rule: "oos_sharpe",
      tune: true,
      search_mode: "random",
    });
  });

  it("is not shown for other functions", () => {
    mockNeedsInput();
    render(<PortfolioAnalyticsPane code="BTFW" symbol="AAPL" />);
    expect(screen.queryByLabelText("Model")).toBeNull();
  });
});
