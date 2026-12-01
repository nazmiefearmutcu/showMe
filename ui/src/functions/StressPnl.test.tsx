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
import {
  buildStressShockPayload,
  newShockRow,
  strsCustomParams,
  type StressShockDraft,
} from "./portfolio/StressShockEditor";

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

  it("orders scenarios worst first even when the engine sends them unsorted, gaps last", () => {
    render(
      <StressPnlPanel
        payload={{
          comparisons: [
            { key: "CRYPTO_WINTER", name: "Crypto winter", total_pnl: null, unpriced_positions: 1 },
            { key: "OIL_SPIKE", name: "Oil spike", total_pnl: 800, unpriced_positions: 0 },
            { key: "GFC_2008", name: "GFC 2008", total_pnl: -12000, unpriced_positions: 0 },
          ],
        }}
      />,
    );
    expect(probe.bar?.categories).toEqual(["GFC 2008", "Oil spike", "Crypto winter"]);
    const series = probe.bar?.series as Array<{ values: (number | null)[] }>;
    expect(series[0]?.values).toEqual([-12000, 800, null]);
  });

  it("the shock editor builds the custom payload as fractions, skipping blank rows", () => {
    const draft: StressShockDraft = {
      name: " Desk shock ",
      horizonDays: "7",
      rows: [
        newShockRow("asset_class", "equity", "-20"),
        newShockRow("sector", "Energy", "-30.5"),
        newShockRow("symbol", "aapl", "-10"),
        newShockRow("symbol", "msft", ""),
      ],
    };
    expect(strsCustomParams(draft)).toEqual({
      asset_class_shocks: { EQUITY: -0.2 },
      sector_shocks: { Energy: -0.305 },
      symbol_shocks: { AAPL: -0.1 },
      name: "Desk shock",
      horizon_days: 7,
    });
  });

  it("the shock editor names a malformed row and leaves it out of the payload", () => {
    const draft: StressShockDraft = {
      name: "",
      horizonDays: "90",
      rows: [newShockRow("asset_class", "EQUITY", "minus twenty"), newShockRow("symbol", "", "5")],
    };
    const build = buildStressShockPayload(draft);
    expect(build.sentRows).toBe(0);
    expect(build.payload.asset_class_shocks).toEqual({});
    expect(build.issues.join(" ")).toContain("Row 1");
    expect(build.issues.join(" ")).toContain("Row 2");
    expect(build.issues.join(" ")).toContain("Horizon");
    expect(build.payload.horizon_days).toBeUndefined();
  });
});
