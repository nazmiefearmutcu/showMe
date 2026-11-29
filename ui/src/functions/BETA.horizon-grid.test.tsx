/**
 * SURFCMP: BETA pane shows the horizon-by-end-date beta grid from the backend, with
 * gaps kept as null. useFunction is mocked; the Heatmap is probed.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const fn: { state: string; data?: unknown; error?: Error | null } = { state: "ok" };
vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: fn.state,
    data: fn.data,
    error: fn.error ?? null,
    refetch: vi.fn(),
  }),
}));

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

import { BetaPane } from "./BETA";

afterEach(() => {
  cleanup();
  probe.heat = undefined;
  fn.state = "ok";
  fn.data = undefined;
});

describe("BETA horizon-by-date grid", () => {
  it("passes the backend grid to a heatmap with horizons as rows and dates as columns", () => {
    fn.data = {
      data: {
        status: "ok",
        benchmark: "^GSPC",
        rows: [
          {
            window: "1Y",
            beta: 1.1,
            r_squared: 0.5,
            alpha: 0,
            correlation: 0.7,
            samples: 250,
          },
        ],
        history: [],
        beta_grid: {
          horizon_labels: ["1M", "3M"],
          dates: ["2026-10-01", "2026-11-01"],
          values: [
            [1.02, null],
            [0.9, 1.05],
          ],
          step_days: 21,
        },
      },
      warnings: [],
    };
    render(<BetaPane code="BETA" symbol="AAPL" />);
    expect(probe.heat?.rows).toEqual(["1M", "3M"]);
    expect(probe.heat?.cols).toEqual(["2026-10-01", "2026-11-01"]);
    expect(probe.heat?.values).toEqual([
      [1.02, null],
      [0.9, 1.05],
    ]);
  });

  it("draws nothing when the backend sent no grid", () => {
    fn.data = {
      data: {
        status: "ok",
        benchmark: "^GSPC",
        rows: [
          {
            window: "1Y",
            beta: 1.1,
            r_squared: 0.5,
            alpha: 0,
            correlation: 0.7,
            samples: 250,
          },
        ],
        history: [],
      },
      warnings: [],
    };
    render(<BetaPane code="BETA" symbol="AAPL" />);
    expect(probe.heat).toBeUndefined();
  });
});
