/**
 * PVAR — specialized Position VaR pane tests.
 *
 * Pins the four render states plus the two risk controls wired to real
 * backend params (method / confidence) and the MODEL disclosure path.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
vi.mock("@/lib/useFunction", () => ({ useFunction: () => mockReturn.current }));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

import { PositionVarPane, deriveVarExceptions } from "./PositionVar";

function ok(
  payload: Record<string, unknown>,
  envelope: { sources?: string[]; warnings?: string[]; metadata?: Record<string, unknown> } = {},
) {
  mockReturn.current = {
    state: "ok",
    data: {
      code: "PVAR",
      instrument: null,
      data: payload,
      metadata: envelope.metadata ?? { live_risk: true },
      fetched_at: "2026-09-11T00:00:00Z",
      sources: envelope.sources ?? ["yfinance"],
      warnings: envelope.warnings ?? [],
      elapsed_ms: 150,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
});

const LIVE_PAYLOAD = {
  status: "ok",
  method: "parametric",
  horizon: "1d",
  confidence_level: 0.95,
  var: 1850,
  expected_shortfall: 2400,
  var_pct: 0.018,
  expected_shortfall_pct: 0.024,
  parametric_var_dollar: 1850,
  historical_var_dollar: 1720,
  portfolio_total_notional: 100000,
  portfolio_annualized_vol: 0.22,
  positions_analyzed: 2,
  samples: 252,
  rows: [
    {
      symbol: "AAPL",
      weight_pct: 62,
      annualized_vol: 0.24,
      component_pct_of_portfolio_risk: 65,
      component_var: 1202,
      marginal_var: 0.018,
      notional_usd: 62000,
    },
    {
      symbol: "BTCUSDT",
      weight_pct: 38,
      annualized_vol: 0.55,
      component_pct_of_portfolio_risk: 35,
      component_var: 647,
      marginal_var: 0.021,
      notional_usd: 38000,
    },
  ],
  series: [
    { pnl: -3000, density: 2 },
    { pnl: -1500, density: 6 },
    { pnl: 0, density: 9 },
    { pnl: 1500, density: 4 },
  ],
  methodology: "Parametric + historical VaR.",
};

describe("PVAR Position VaR pane", () => {
  it("renders a loading skeleton", () => {
    mockReturn.current = { state: "loading", data: undefined, error: undefined, refetch: vi.fn() };
    const { container } = render(<PositionVarPane code="PVAR" />);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it("renders the error state with a working Retry", () => {
    const refetch = vi.fn();
    mockReturn.current = { state: "error", data: undefined, error: new Error("var boom"), refetch };
    render(<PositionVarPane code="PVAR" />);
    expect(screen.getByText(/var boom/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalled();
  });

  it("renders the no-positions empty state", () => {
    ok({ status: "empty", reason: "empty portfolio", rows: [], series: [] });
    render(<PositionVarPane code="PVAR" />);
    expect(screen.getByText("No portfolio positions")).toBeInTheDocument();
  });

  it("renders the VaR hero, component table and histogram", () => {
    ok(LIVE_PAYLOAD);
    const { container } = render(<PositionVarPane code="PVAR" />);
    // VaR shows in the hero and the parametric VaR tile.
    expect(screen.getAllByText("$1,850").length).toBeGreaterThan(0);
    expect(screen.getAllByText("AAPL").length).toBeGreaterThan(0);
    expect(screen.getAllByText("BTCUSDT").length).toBeGreaterThan(0);
    expect(screen.getByRole("img", { name: /Loss distribution histogram/i })).toBeInTheDocument();
    expect(container.querySelectorAll("table").length).toBe(1);
    expect(screen.queryByTestId("portx-data-badge")).toBeNull();
  });

  it("shows book coverage when the position cap leaves part of the book out (PVAR#1)", () => {
    ok(
      {
        ...LIVE_PAYLOAD,
        coverage_pct: 0.6667,
        positions_analyzed: 2,
        positions_eligible: 3,
        excluded_symbols: ["GME"],
      },
      {
        warnings: [
          "PVAR: max_positions=2 excludes 1 of 3 eligible positions (GME) from VaR/ES; raise max_positions to cover the full book.",
        ],
      },
    );
    render(<PositionVarPane code="PVAR" />);
    expect(screen.getByText("66.7% (2/3)")).toBeInTheDocument();
    expect(screen.getByTestId("portx-warning-strip")).toBeInTheDocument();
  });

  it("renders an honest dash when the backend sends no coverage figure", () => {
    ok(LIVE_PAYLOAD);
    render(<PositionVarPane code="PVAR" />);
    expect(screen.getByText("Book coverage")).toBeInTheDocument();
    expect(screen.queryByText("100.0% (2/2)")).toBeNull();
    const tile = screen.getByTitle("Share of the full eligible book analysed by this VaR (PVAR#1)");
    expect(tile).toHaveTextContent("Book coverage");
    expect(tile).toHaveTextContent("—");
    expect(tile).not.toHaveTextContent("%");
  });

  it("discloses the modelled template path via the badge + warning strip", () => {
    ok(
      { ...LIVE_PAYLOAD, status: "modeled", data_mode: "modeled" },
      {
        sources: ["portfolio_state", "risk_model"],
        warnings: ["live_risk=false: returns are simulated, not market data."],
      },
    );
    render(<PositionVarPane code="PVAR" />);
    expect(screen.getByTestId("portx-data-badge")).toBeInTheDocument();
    expect(screen.getByTestId("portx-warning-strip")).toBeInTheDocument();
  });

  it("starts at the 99% default and switches the confidence control", () => {
    ok(LIVE_PAYLOAD);
    render(<PositionVarPane code="PVAR" />);
    // PVAR#2: the pane starts on the backend default (99%), not 95%.
    expect(screen.getByRole("button", { name: "99%" })).toBeDisabled();
    const ninetyFive = screen.getByRole("button", { name: "95%" });
    expect(ninetyFive).not.toBeDisabled();
    fireEvent.click(ninetyFive);
    expect(screen.getByRole("button", { name: "95%" })).toBeDisabled();
  });

  it("starts on the manifest default method (historical), not parametric", () => {
    ok(LIVE_PAYLOAD);
    render(<PositionVarPane code="PVAR" />);
    // PVAR#2-RQ: pvar_seed defaults method="historical"; the pane must preselect the same.
    expect(screen.getByRole("button", { name: "historical" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "parametric" })).not.toBeDisabled();
  });
});

const EXCEPTION_SERIES = [
  { pnl: -3000, density: 2 },
  { pnl: -1500, density: 6 },
  { pnl: 0, density: 9 },
  { pnl: 1500, density: 4 },
];

describe("PVAR VaR exception read (real derivation)", () => {
  it("counts a bin fully beyond the line exactly (line on a bin edge)", () => {
    // Bin centers 1500 apart => edges at -3750/-2250/-750/750/2250.
    const read = deriveVarExceptions(EXCEPTION_SERIES, 2250);
    expect(read).not.toBeNull();
    expect(read!.breaches).toBe(2);
    expect(read!.periods).toBe(21);
    expect(read!.straddle).toBe(false);
    expect(read!.breachBins).toEqual([0]);
  });

  it("drops a bin cut by the line and reports a lower bound instead", () => {
    const read = deriveVarExceptions(EXCEPTION_SERIES, 1850);
    expect(read!.breaches).toBe(2);
    expect(read!.straddle).toBe(true);
    expect(read!.breachBins).toEqual([0]);
  });

  it("reports zero breaches when the line sits beyond every realized loss", () => {
    const read = deriveVarExceptions(EXCEPTION_SERIES, 10000);
    expect(read!.breaches).toBe(0);
    expect(read!.straddle).toBe(false);
    expect(read!.periods).toBe(21);
  });

  it("honest-drop when VaR is absent or the histogram is too short", () => {
    expect(deriveVarExceptions(EXCEPTION_SERIES, null)).toBeNull();
    expect(deriveVarExceptions(EXCEPTION_SERIES, Number.NaN)).toBeNull();
    expect(deriveVarExceptions([{ pnl: -3000, density: 2 }], 1850)).toBeNull();
  });

  it("renders the exact breach strip and marks the VaR line in the histogram", () => {
    ok({ ...LIVE_PAYLOAD, var: 2250 });
    render(<PositionVarPane code="PVAR" />);
    const strip = screen.getByTestId("pvar-exceptions");
    expect(strip.textContent).toContain("2 of 21 periods beyond the 95% VaR line");
    expect(strip.textContent).toContain("expected ≈ 1");
    expect(strip.textContent).not.toContain("≥");
    expect(
      screen.getByRole("img", { name: /Loss distribution histogram.*VaR line/ }),
    ).toBeInTheDocument();
  });

  it("flags the boundary bin as a lower bound in the strip", () => {
    ok({ ...LIVE_PAYLOAD, var: 1850 });
    render(<PositionVarPane code="PVAR" />);
    const strip = screen.getByTestId("pvar-exceptions");
    expect(strip.textContent).toContain("≥ 2 of 21 periods beyond the 95% VaR line");
    expect(strip.textContent).toContain("boundary bin spans the line");
  });

  it("omits the exception strip when the backend sends no VaR value", () => {
    ok({ ...LIVE_PAYLOAD, var: null });
    render(<PositionVarPane code="PVAR" />);
    expect(screen.queryByTestId("pvar-exceptions")).toBeNull();
    expect(screen.getByRole("img", { name: /Loss distribution histogram/i })).toBeInTheDocument();
  });
});

describe("PVAR Monte Carlo method (cmpquant)", () => {
  it("offers monte carlo as a method and shows the simulated VaR as its own figure", () => {
    ok({ ...LIVE_PAYLOAD, monte_carlo_var_dollar: 1234 });
    render(<PositionVarPane code="PVAR" />);
    fireEvent.click(screen.getByRole("button", { name: "monte carlo" }));
    expect(screen.getByRole("button", { name: "monte carlo" })).toBeDisabled();
    expect(screen.getByText("Monte Carlo VaR")).toBeTruthy();
  });

  it("shows a dash, not zero, when the backend sends no Monte Carlo figure", () => {
    ok({ ...LIVE_PAYLOAD, monte_carlo_var_dollar: null });
    render(<PositionVarPane code="PVAR" />);
    const label = screen.getByText("Monte Carlo VaR");
    const card = label.closest("div")?.parentElement ?? label.parentElement;
    expect(card?.textContent ?? "").not.toMatch(/\$0(\.00)?\b/);
  });
});

describe("PVAR four-way VaR comparison (estimator disagreement)", () => {
  const FOUR = {
    var_estimates: { parametric: 1850, historical: 1720, monte_carlo: 1790, cornish_fisher: 2010 },
    estimator_n: 252,
    disagreement: false,
    disagreement_ratio: 1.17,
    disagreement_threshold: 1.25,
    monte_carlo_seed: 42,
    monte_carlo_n_sims: 20000,
  };

  it("shows the four estimates together with n and confidence", () => {
    ok({ ...LIVE_PAYLOAD, ...FOUR });
    render(<PositionVarPane code="PVAR" />);
    const section = screen.getByRole("region", { name: "Four VaR estimates" });
    expect(section.textContent).toContain("95% confidence");
    expect(section.textContent).toContain("n = 252");
    expect(screen.getByText("Cornish-Fisher VaR")).toBeTruthy();
    expect(screen.getByText("Monte Carlo VaR")).toBeTruthy();
    expect(screen.getByText("estimators agree")).toBeTruthy();
    expect(screen.queryByText("estimators disagree")).toBeNull();
  });

  it("shows the estimators-disagree pill when the backend flags disagreement", () => {
    ok({ ...LIVE_PAYLOAD, ...FOUR, disagreement: true, disagreement_ratio: 1.6 });
    render(<PositionVarPane code="PVAR" />);
    expect(screen.getByText("estimators disagree")).toBeTruthy();
    expect(screen.queryByText("estimators agree")).toBeNull();
  });

  it("says agreement is not assessed when fewer than two estimates exist", () => {
    ok({ ...LIVE_PAYLOAD, var_estimates: { parametric: 1850 }, disagreement: null });
    render(<PositionVarPane code="PVAR" />);
    expect(screen.getByText(/agreement not assessed/)).toBeTruthy();
  });

  it("shows a dash, not zero, for a missing Cornish-Fisher estimate", () => {
    ok({ ...LIVE_PAYLOAD, ...FOUR, var_estimates: { ...FOUR.var_estimates, cornish_fisher: null } });
    render(<PositionVarPane code="PVAR" />);
    const label = screen.getByText("Cornish-Fisher VaR");
    const card = label.parentElement;
    expect(card?.textContent ?? "").not.toMatch(/\$0(\.00)?\b/);
    expect(card?.textContent ?? "").toContain("—");
  });

  it("surfaces the reason when the Monte Carlo estimate is unavailable", () => {
    ok({
      ...LIVE_PAYLOAD,
      var_estimates: { ...FOUR.var_estimates, monte_carlo: null },
      monte_carlo_error: "Monte Carlo VaR needs at least 60 horizon P&L observations; got 40.",
    });
    render(<PositionVarPane code="PVAR" />);
    expect(screen.getByText(/needs at least 60 horizon P&L observations/)).toBeTruthy();
  });
});
