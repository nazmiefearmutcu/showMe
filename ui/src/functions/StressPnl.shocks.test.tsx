/**
 * Shock table beside the STRS scenario P&L chart: every scenario shows its hand-set
 * shocks per asset class, horizon and basis, and a missing value reads as a dash.
 */
import { render, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/viz", () => ({
  BarChart: () => null,
}));

import { StressPnlPanel, formatShock } from "./StressPnl";

const payload = {
  as_of: "2026-11-27",
  comparisons: [
    {
      key: "STRONG_RALLY",
      name: "Strong Rally",
      total_pnl: 9000,
      unpriced_positions: 0,
      horizon_days: 365,
      source: "Assumption: upside case for a strong bull year.",
      shocks: {
        asset_class: { EQUITY: 0.25, BOND: -0.03, CRYPTO: 0.5 },
        sector: { "Information Technology": 0.35 },
        symbol: {},
      },
    },
    {
      key: "MILD_RECESSION",
      name: "Mild Recession",
      total_pnl: -4500,
      unpriced_positions: 0,
      horizon_days: 365,
      shocks: { asset_class: { EQUITY: -0.15 } },
    },
  ],
};

describe("StressPnlPanel shock table", () => {
  it("states each scenario's horizon, asset-class shocks and source", () => {
    const { getByTestId } = render(<StressPnlPanel payload={payload} />);
    const table = getByTestId("stress-shock-table");
    const rally = within(table).getByRole("row", { name: /Strong Rally/ });
    const cells = within(rally).getAllByRole("cell");
    // cells: Horizon, Equity, ETF, Fund, Bond, Crypto, Commodity, FX, Derivative, Basis
    expect(cells[0]?.textContent).toBe("365d");
    expect(cells[1]?.textContent).toBe("+25%");
    expect(cells[2]?.textContent).toBe("—");
    expect(cells[4]?.textContent).toBe("-3%");
    expect(cells[5]?.textContent).toBe("+50%");
    expect(cells[9]?.textContent).toBe("Assumption: upside case for a strong bull year.");
  });

  it("reads a scenario with no stated source as unsourced, never blank", () => {
    const { getByTestId } = render(<StressPnlPanel payload={payload} />);
    const recession = within(getByTestId("stress-shock-table")).getByRole("row", {
      name: /Mild Recession/,
    });
    expect(recession.textContent).toContain("Source not stated");
  });

  it("formats shocks as signed percentages and dashes for missing values", () => {
    expect(formatShock(0.5)).toBe("+50%");
    expect(formatShock(-0.55)).toBe("-55%");
    expect(formatShock(0)).toBe("0%");
    expect(formatShock(null)).toBe("—");
  });

  it("keeps one decimal so a hand-set 12.5% never reads as 13%, and never prints -0%", () => {
    expect(formatShock(0.125)).toBe("+12.5%");
    expect(formatShock(-0.025)).toBe("-2.5%");
    expect(formatShock(-0.0004)).toBe("0%");
  });
});
