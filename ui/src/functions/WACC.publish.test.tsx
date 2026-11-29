/**
 * WACC pane publishes its headline outputs for SHEET's MODEL("WACC", name) only when the result
 * stands behind them. A result that used a synthetic beta is labelled as an estimate, so it must
 * not reach a sheet even when its data_state field does not say so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { WACCPane } from "./WACC";
import { getModelOutput, resetModelOutputsForTests } from "@/sheet/model-outputs";

const mockFn: {
  data?: { data?: unknown; warnings?: string[]; sources?: string[] } | undefined;
} = { data: undefined };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "ok",
    data: mockFn.data,
    error: null,
    refetch: vi.fn(),
  }),
}));

const RESULT = {
  status: "ok",
  wacc: 0.0842,
  re_capm: 0.0912,
  rf: 0.04,
  beta: 1.2,
  erp: 0.05,
  rd: 0.0593,
  tax_rate: 0.21,
  equity_weight: 0.7,
  debt_weight: 0.3,
  rows: [],
  surface: [],
};

beforeEach(() => {
  resetModelOutputsForTests();
});

afterEach(() => {
  cleanup();
  resetModelOutputsForTests();
});

describe("WACC pane — MODEL publishing", () => {
  it("publishes the headline outputs of a live result", () => {
    mockFn.data = {
      data: { ...RESULT, data_state: "live" },
      sources: ["fred", "yfinance"],
      warnings: [],
    };
    render(<WACCPane code="WACC" symbol="AAPL" />);
    expect(getModelOutput("WACC", "wacc")?.value).toBe(0.0842);
    expect(getModelOutput("WACC", "equity_weight")?.value).toBe(0.7);
  });

  it("does not publish a result whose sources include a synthetic beta", () => {
    mockFn.data = {
      data: { ...RESULT, data_state: "live" },
      sources: ["fred", "synthetic_beta"],
      warnings: [],
    };
    render(<WACCPane code="WACC" symbol="AAPL" />);
    expect(getModelOutput("WACC", "wacc")).toBeUndefined();
  });
});
