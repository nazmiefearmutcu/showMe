/**
 * EVALRPT pane: honest states, skipped-section list, metric method and n, export gating.
 * useFunction is mocked, so no sidecar or network is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { EVALRPTPane } from "./EVALRPT";

let mockPayload: Record<string, unknown> | undefined;
let mockState = "ok";
let lastArgs: Record<string, unknown> = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastArgs = args;
    return {
      state: mockState,
      data: mockPayload === undefined ? undefined : { data: mockPayload },
      error: undefined,
      refetch: () => undefined,
    };
  },
}));

afterEach(() => {
  cleanup();
  mockPayload = undefined;
  mockState = "ok";
  lastArgs = {};
});

const reason = "Need at least two priced symbols; got 0.";

const skippedOnly = {
  status: "insufficient_universe",
  source: null,
  reason,
  sections: [],
  skipped: [
    { id: "ic", title: "Rank IC", reason },
    { id: "quantiles", title: "Factor quantiles", reason },
    { id: "risk", title: "Risk: drawdown and VaR", reason },
    { id: "oos", title: "Holdout IC", reason },
  ],
  missing_symbols: ["AAA", "BBB"],
};

const computed = {
  status: "ok",
  as_of: "2026-11-29T00:00:00+00:00",
  source: "yfinance",
  cover: {
    data_source: "yfinance daily OHLCV (keyless)",
    date_range: { start: "2025-01-02", end: "2026-11-28", bars: 480 },
    costs: { cost_bps: 10, model: "flat" },
    sample_size: { symbols: 6, symbols_missing: [], scored_pairs: 1200, method: "pairs" },
    parameters: {
      expression: "close",
      forward_bars: 5,
      quantiles: 5,
      oos_fraction: 0.3,
      interval: "1d",
    },
  },
  sections: [
    {
      id: "ic",
      title: "Rank IC",
      status: "ok",
      metrics: [
        {
          name: "mean_ic",
          label: "Mean rank IC",
          value: 0.0421,
          n: 120,
          method: "Spearman rank IC averaged over dates.",
          ci95: [0.01, 0.07],
        },
      ],
      series: [
        { date: "2025-01-02", value: 0.01 },
        { date: "2025-01-03", value: 0.05 },
      ],
    },
  ],
  skipped: [
    {
      id: "oos",
      title: "Holdout IC",
      reason:
        "Needs at least 5 dates on each side of the holdout split; got 3 in-sample and 2 holdout dates.",
    },
  ],
  missing_symbols: [],
};

describe("EVALRPTPane", () => {
  it("names the state and lists every skipped section with its reason when nothing computed", () => {
    mockPayload = skippedOnly;
    render(<EVALRPTPane code="EVALRPT" />);
    expect(screen.getAllByText(/Universe too small/i).length).toBeGreaterThan(0);
    const list = screen.getByRole("region", { name: "Skipped sections" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    expect(within(list).getByText("Holdout IC:")).toBeTruthy();
    expect(screen.queryByRole("table", { name: /metrics/i })).toBeNull();
  });

  it("waits for the universe to settle before it requests data (no request per keystroke)", () => {
    vi.useFakeTimers();
    try {
      mockPayload = computed;
      render(<EVALRPTPane code="EVALRPT" />);
      const input = screen.getByLabelText("Universe");
      fireEvent.change(input, { target: { value: "A" } });
      fireEvent.change(input, { target: { value: "AA" } });
      fireEvent.change(input, { target: { value: "AAPL" } });
      expect((lastArgs.params as Record<string, unknown>).universe).toBe("");
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect((lastArgs.params as Record<string, unknown>).universe).toBe("AAPL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the cover (source, range, sample size) on the page even when nothing computed", () => {
    mockPayload = {
      ...skippedOnly,
      cover: {
        data_source: "No prices returned by the keyless daily OHLCV provider (yfinance)",
        date_range: { start: null, end: null, bars: 0 },
        costs: { cost_bps: 10, model: "flat" },
        sample_size: {
          symbols: 0,
          symbols_missing: ["AAA", "BBB"],
          scored_pairs: 0,
          method: "pairs",
        },
        parameters: {
          expression: "close",
          forward_bars: 5,
          quantiles: 5,
          oos_fraction: 0.3,
          interval: "1d",
        },
      },
    };
    render(<EVALRPTPane code="EVALRPT" />);
    expect(screen.getByText("Sample size")).toBeTruthy();
    expect(screen.getByText(/No prices returned/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "Skipped sections" })).toBeTruthy();
  });

  it("shows each metric with its method and n, and lists the skipped section", () => {
    mockPayload = computed;
    render(<EVALRPTPane code="EVALRPT" />);
    const table = screen.getByRole("table", { name: "Rank IC metrics" });
    expect(within(table).getByText("0.0421")).toBeTruthy();
    expect(within(table).getByText("120")).toBeTruthy();
    expect(within(table).getByText("Spearman rank IC averaged over dates.")).toBeTruthy();
    expect(within(table).getByText("[0.0100, 0.0700]")).toBeTruthy();
    const list = screen.getByRole("region", { name: "Skipped sections" });
    expect(within(list).getByText(/got 3 in-sample and 2 holdout dates/)).toBeTruthy();
  });

  it("enables the exports only when at least one section was computed", () => {
    mockPayload = skippedOnly;
    const { unmount } = render(<EVALRPTPane code="EVALRPT" />);
    expect(
      (screen.getByRole("button", { name: "Download HTML" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    unmount();
    mockPayload = computed;
    render(<EVALRPTPane code="EVALRPT" />);
    expect(
      (screen.getByRole("button", { name: "Download CSV" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("prefills the universe from the pane symbol and sends the bundle request", () => {
    mockPayload = undefined;
    render(<EVALRPTPane code="EVALRPT" symbol="aapl" />);
    expect(lastArgs.code).toBe("EVALRPT");
    const params = lastArgs.params as Record<string, unknown>;
    expect(params.universe).toBe("AAPL");
    expect(params.forward_bars).toBe(5);
  });
});

describe("EVALRPTPane request failure", () => {
  it("says the request failed instead of loading forever when the call errors", () => {
    mockState = "error";
    mockPayload = undefined;
    render(<EVALRPTPane code="EVALRPT" symbol="AAPL" />);
    expect(screen.getByText("Could not run the report")).toBeTruthy();
    expect(screen.queryByText("Building the evaluation report.")).toBeNull();
  });
});
