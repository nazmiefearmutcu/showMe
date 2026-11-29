/**
 * PORT_OPT optimizer breadth (w3-pfopt): covariance estimator selector, the
 * weights-by-method bar chart, and the mode summary's estimator and as-of note.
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
    TimeSeriesChart: () => <div data-testid="backtest-chart" />,
    BarChart: (props: {
      categories: string[];
      series: Array<{ id: string }>;
      asOf?: string | null;
      source?: string | null;
    }) => (
      <div
        data-testid="weights-chart"
        data-as-of={props.asOf ?? ""}
        data-source={props.source ?? ""}
      >
        {`${props.categories.join(",")}|${props.series.map((s) => s.id).join(",")}`}
      </div>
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

const METHODS_PAYLOAD = {
  status: "ok",
  symbols: ["SPY", "QQQ", "IWM"],
  samples: 500,
  covariance_model: "ledoit_wolf",
  hrp: { weights: { SPY: 0.5, QQQ: 0.3, IWM: 0.2 }, return: 0.08, vol: 0.12, sharpe: 0.5 },
  equal_weight: {
    weights: { SPY: 1 / 3, QQQ: 1 / 3, IWM: 1 / 3 },
    return: 0.07,
    vol: 0.14,
    sharpe: 0.35,
  },
  cvar: {
    weights: { SPY: 0.4, QQQ: 0.3, IWM: 0.3 },
    return: 0.07,
    vol: 0.11,
    sharpe: 0.3,
    cvar_1d: 0.018,
  },
  summary: { as_of: "2026-11-27", covariance_model: "ledoit_wolf" },
};

function paramsOf(): Record<string, unknown> {
  return lastFnArgs?.params as Record<string, unknown>;
}

describe("PORT_OPT covariance estimator selector", () => {
  it("defaults to Ledoit-Wolf in METHODS mode and sends it as risk_model", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    expect(paramsOf().risk_model).toBe("ledoit_wolf");
    const cov = screen.getByLabelText("COV");
    // The active option of a SegmentedControl is disabled (see function-controls.tsx).
    expect(within(cov).getByRole("button", { name: "Ledoit-Wolf" })).toBeDisabled();
  });

  it("switching the estimator to Sample sends sample_cov and persists the choice", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    fireEvent.click(screen.getByRole("button", { name: "METHODS" }));
    fireEvent.click(
      within(screen.getByLabelText("COV")).getByRole("button", { name: "Sample" }),
    );
    expect(paramsOf().risk_model).toBe("sample_cov");
    expect(localStorage.getItem("showme.port_opt.cov_model")).toBe("sample_cov");
  });

  it("does not show the estimator selector or send risk_model in ALL mode", () => {
    ok({
      status: "ok",
      symbols: ["SPY", "QQQ"],
      max_sharpe: { weights: { SPY: 0.5, QQQ: 0.5 }, return: 0.1, vol: 0.2, sharpe: 0.4 },
    });
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    expect(screen.queryByLabelText("COV")).toBeNull();
    expect(paramsOf().risk_model).toBeUndefined();
  });

  it("names the estimator and the as-of date in the mode summary header", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const heading = screen.getByRole("heading", { name: "Mode summary" });
    const header = heading.closest("header") ?? heading.parentElement;
    expect(header?.textContent).toContain("Ledoit-Wolf shrinkage");
    expect(header?.textContent).toContain("as of 2026-11-27");
  });
});

describe("PORT_OPT weights by method chart", () => {
  it("plots one series per returned method over the symbols, with source and as-of", () => {
    ok(METHODS_PAYLOAD);
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    const chart = screen.getByTestId("weights-chart");
    expect(chart.textContent).toBe("SPY,QQQ,IWM|hrp,equal_weight,cvar");
    expect(chart.getAttribute("data-as-of")).toBe("2026-11-27");
    expect(chart.getAttribute("data-source")).toBe("yfinance daily closes");
  });

  it("is not drawn when the run returns only the frontier", () => {
    ok({ status: "ok", symbols: ["SPY", "QQQ"], efficient_frontier: [] });
    render(<PortfolioOptimizerPane code="PORT_OPT" />);
    expect(screen.queryByTestId("weights-chart")).toBeNull();
  });
});
