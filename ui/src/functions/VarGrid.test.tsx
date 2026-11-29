/**
 * SURFCMP: PVAR VaR grid. The Heatmap is probed so the test pins the values handed
 * to it per method; the real Segmented control drives the method choice.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const probe: { heat?: Record<string, unknown> } = {};
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    Heatmap: (props: Record<string, unknown>) => {
      probe.heat = props;
      return null;
    },
  };
});

import { VarGridPanel } from "./VarGrid";

afterEach(() => {
  probe.heat = undefined;
});

function cell(method: string, confidence: number, horizon: number, varPct: number | null) {
  return { method, confidence, horizon_days: horizon, var_pct: varPct };
}

const PAYLOAD = {
  as_of: "2026-11-27",
  grid_methods: ["parametric", "historical", "cornish_fisher"],
  grid_confidences: [0.95, 0.99],
  grid_horizons: [1, 5],
  var_grid: [
    cell("parametric", 0.95, 1, 0.016),
    cell("parametric", 0.95, 5, 0.035),
    cell("parametric", 0.99, 1, 0.023),
    cell("parametric", 0.99, 5, 0.05),
    cell("historical", 0.95, 1, 0.017),
    cell("historical", 0.95, 5, null),
    cell("historical", 0.99, 1, 0.026),
    cell("historical", 0.99, 5, null),
    cell("cornish_fisher", 0.95, 1, 0.018),
    cell("cornish_fisher", 0.95, 5, 0.04),
    cell("cornish_fisher", 0.99, 1, 0.03),
    cell("cornish_fisher", 0.99, 5, 0.061),
  ],
  backtests: [
    {
      confidence: 0.95,
      status: "ok",
      tested_days: 348,
      exceedances: 19,
      expected_exceedances: 17.4,
    },
    { confidence: 0.99, status: "insufficient_history", tested_days: 0, exceedances: null },
  ],
  sample_warning: "Only 300 daily return observations.",
};

describe("VarGridPanel", () => {
  it("renders nothing without a grid", () => {
    const { container } = render(<VarGridPanel payload={{}} />);
    expect(container.firstChild).toBeNull();
  });

  it("defaults to the historical method and keeps unsupported cells as gaps", () => {
    render(<VarGridPanel payload={PAYLOAD} />);
    expect(probe.heat?.rows).toEqual(["95%", "99%"]);
    expect(probe.heat?.cols).toEqual(["1d", "5d"]);
    expect(probe.heat?.values).toEqual([
      [0.017, null],
      [0.026, null],
    ]);
  });

  it("switches the heatmap to the chosen method", () => {
    render(<VarGridPanel payload={PAYLOAD} />);
    fireEvent.click(screen.getByRole("radio", { name: "Cornish-Fisher" }));
    expect(probe.heat?.values).toEqual([
      [0.018, 0.04],
      [0.03, 0.061],
    ]);
  });

  it("states the back-test breaches against the expected count and marks short samples", () => {
    render(<VarGridPanel payload={PAYLOAD} />);
    expect(screen.getByText(/19 breaches in 348 days \(expected 17\.4\)/)).toBeTruthy();
    expect(screen.getByText(/99%: not enough history/)).toBeTruthy();
    expect(screen.getByTestId("var-sample-warning").textContent).toContain("300 daily");
  });
});
