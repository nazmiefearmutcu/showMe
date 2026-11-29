/**
 * PORT_OPT decay and risk: the DECAY control sends decay_half_life only in METHODS
 * mode, a sub-252-bar history is flagged in the header, and the per-asset risk
 * contribution table renders each mode's variance shares.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
let lastFnArgs: Record<string, unknown> | undefined;
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastFnArgs = args;
    return mockReturn.current;
  },
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    TimeSeriesChart: (props: { series: Array<{ id: string }> }) => (
      <div data-testid="backtest-chart">{props.series.map((s) => s.id).join(",")}</div>
    ),
  };
});

import { PortfolioOptimizerPane } from "./PortfolioOptimizer";

function ok(payload: Record<string, unknown>) {
  mockReturn.current = {
    state: "ok",
    data: {
      code: "PORT_OPT",
      instrument: null,
      data: payload,
      metadata: { mode: "methods" },
      fetched_at: "2026-11-29T00:00:00Z",
      sources: ["yfinance"],
      warnings: [],
      elapsed_ms: 500,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
  lastFnArgs = undefined;
  try {
    localStorage.clear();
  } catch {
    /* localStorage may be absent */
  }
});

const PAYLOAD = {
  status: "ok",
  symbols: ["SPY", "QQQ", "IWM"],
  samples: 180,
  covariance_model: "decay_weighted_sample",
  sample_size: {
    samples: 180,
    recommended_minimum: 252,
    sufficient: false,
    effective_scenarios: 72.4,
    decay_half_life: 63,
  },
  hrp: {
    weights: { SPY: 0.5, QQQ: 0.3, IWM: 0.2 },
    return: 0.08,
    vol: 0.12,
    sharpe: 0.5,
    risk_contribution: { SPY: 0.6, QQQ: 0.25, IWM: 0.15 },
  },
  summary: { as_of: "2026-11-27" },
};

describe("PORT_OPT decay control", () => {
  it("sends decay_half_life 0 (equal weights) by default in METHODS mode", () => {
    ok(PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.decay_half_life).toBe(0);
  });

  it("sends the chosen half-life in trading days", () => {
    ok(PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    const decay = within(screen.getByLabelText("DECAY"));
    fireEvent.click(decay.getByRole("button", { name: "126d" }));
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.decay_half_life).toBe(126);
  });

  it("sends the chosen half-life for the Markowitz modes too", () => {
    ok(PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const decay = within(screen.getByLabelText("DECAY"));
    fireEvent.click(decay.getByRole("button", { name: "63d" }));
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.mode).toBe("all");
    expect(params.decay_half_life).toBe(63);
  });

  it("does not send decay in the default ALL mode", () => {
    ok({
      status: "ok",
      symbols: ["SPY", "QQQ"],
      max_sharpe: { weights: { SPY: 0.5, QQQ: 0.5 } },
    });
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const params = lastFnArgs?.params as Record<string, unknown>;
    expect(params.decay_half_life).toBeUndefined();
  });
});

describe("PORT_OPT sample size and risk contribution", () => {
  it("flags a history shorter than 252 bars in the header with the effective scenario count", () => {
    ok(PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const warning = screen.getByTestId("port-sample-warning");
    expect(warning.textContent).toContain("under 252 bars");
    expect(screen.getByText(/effective scenarios 72/)).toBeTruthy();
  });

  it("does not flag a full-year history", () => {
    ok({
      ...PAYLOAD,
      sample_size: { ...PAYLOAD.sample_size, samples: 300, sufficient: true },
    });
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    expect(screen.queryByTestId("port-sample-warning")).toBeNull();
  });

  it("renders each symbol's risk share for the mode that reported it", () => {
    ok(PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const table = screen.getByRole("table", {
      name: "PORT_OPT per-asset risk contribution",
    });
    expect(within(table).getByText("HRP Risk")).toBeTruthy();
    expect(within(table).getByText("SPY")).toBeTruthy();
    expect(table.textContent).toMatch(/60(\.0+)?%/);
    expect(table.textContent).toMatch(/15(\.0+)?%/);
  });

  it("labels the decay-weighted covariance in the mode summary", () => {
    ok(PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    expect(screen.getByText(/decay-weighted sample covariance/)).toBeTruthy();
  });
});
