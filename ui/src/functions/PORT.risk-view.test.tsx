import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PortIncomeCard, PortRiskRibbon, SparkCell } from "./PORT.risk-view";

afterEach(() => cleanup());

describe("PortRiskRibbon", () => {
  it("shows every chip and states the source and as-of line", () => {
    render(
      <PortRiskRibbon
        risk={{
          source:
            "yfinance daily closes; current weights applied to the past year (back-cast)",
          coverage_pct: 60,
          from: "2025-11-28",
          to: "2026-11-27",
          as_of: "2026-11-27T10:00:00Z",
          missing_symbols: ["NEWCO"],
          metrics: { sharpe: { value: 0.5, n: 200 }, effective_n: { value: 3, n: 3 } },
        }}
      />,
    );
    expect(screen.getByTestId("port-risk-sharpe").textContent).toContain("0.50");
    expect(screen.getByTestId("port-risk-max_drawdown").textContent).toContain("n/a");
    expect(screen.getByText(/60% covered/)).toBeTruthy();
    expect(screen.getByText(/no history: NEWCO/)).toBeTruthy();
  });

  it("keeps the ribbon readable with no risk block at all", () => {
    render(<PortRiskRibbon risk={undefined} />);
    expect(screen.getByText(/not returned by PORT/)).toBeTruthy();
    expect(screen.getAllByText("n/a").length).toBe(6);
    expect(screen.getByText(/Risk figures are not available/)).toBeTruthy();
  });
});

describe("SparkCell", () => {
  it("draws a dash with the reason when there is no series", () => {
    render(
      <SparkCell
        spark={{ values: null, reason: "no daily closes returned for this symbol" }}
      />,
    );
    const dash = screen.getByText("—");
    expect(dash.getAttribute("title")).toBe("no daily closes returned for this symbol");
  });

  it("renders the sparkline for a real series", () => {
    const { container } = render(
      <SparkCell
        spark={{ values: [1, 2, 3, 4], from: "2026-01-02", to: "2026-01-07", n: 4 }}
      />,
    );
    expect(container.querySelector(".port-spark-cell")).not.toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });
});

describe("PortIncomeCard", () => {
  it("shows n/a and the reason instead of a zero total", () => {
    render(
      <PortIncomeCard
        income={{
          income_ttm: null,
          yield_on_cost_pct: null,
          reason: "no dividend history for ZZZ",
          monthly: [],
        }}
      />,
    );
    expect(screen.getAllByText("n/a").length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText("no dividend history for ZZZ")).toBeTruthy();
  });
});
