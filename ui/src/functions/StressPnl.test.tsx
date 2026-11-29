/**
 * SURFCMP: scenario P&L chart. The BarChart is probed so the test pins the bars it
 * receives: real totals, gaps kept as null, and the unpriced-position note.
 */
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const probe: { bar?: Record<string, unknown> } = {};
vi.mock("@/viz", () => ({
  BarChart: (props: Record<string, unknown>) => {
    probe.bar = props;
    return null;
  },
}));

import { StressPnlPanel } from "./StressPnl";

afterEach(() => {
  probe.bar = undefined;
});

describe("StressPnlPanel", () => {
  it("renders nothing when there are no compare rows", () => {
    const { container } = render(<StressPnlPanel payload={{ comparisons: [] }} />);
    expect(container.firstChild).toBeNull();
  });

  it("charts each scenario's total P&L in the order the engine sent (worst first)", () => {
    render(
      <StressPnlPanel
        payload={{
          as_of: "2026-11-27",
          comparisons: [
            { key: "GFC_2008", name: "GFC 2008", total_pnl: -12000, unpriced_positions: 0 },
            { key: "OIL_SPIKE", name: "Oil spike", total_pnl: 800, unpriced_positions: 0 },
            {
              key: "CRYPTO_WINTER",
              name: "Crypto winter",
              total_pnl: null,
              unpriced_positions: 1,
            },
          ],
        }}
      />,
    );
    expect(probe.bar?.categories).toEqual(["GFC 2008", "Oil spike", "Crypto winter"]);
    const series = probe.bar?.series as Array<{ values: (number | null)[] }>;
    expect(series[0]?.values).toEqual([-12000, 800, null]);
    expect(probe.bar?.colorBySign).toBe(true);
    expect(probe.bar?.asOf).toBe("2026-11-27");
    expect(String(probe.bar?.subtitle)).toContain("1 position(s) had no price");
  });
});
