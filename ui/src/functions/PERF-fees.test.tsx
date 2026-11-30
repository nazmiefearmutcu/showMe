import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PERFPane } from "./PERF";
import { PerfFeesPanel } from "./PERF-fees";
import { usePerformanceStore } from "@/lib/performance-store";
import { useBotsSupervisionStore } from "@/lib/bots-supervision-store";

const mockFn: { state: string; data?: unknown; error?: { message: string } | null } = {
  state: "idle",
  data: undefined,
  error: null,
};
const calls: Array<{
  code?: string;
  params?: Record<string, unknown>;
  enabled?: boolean;
  autoRefreshMs?: unknown;
}> = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code?: string;
    params?: Record<string, unknown>;
    enabled?: boolean;
    autoRefreshMs?: unknown;
  }) => {
    calls.push({
      code: args.code,
      params: args.params,
      enabled: args.enabled,
      autoRefreshMs: args.autoRefreshMs,
    });
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error ?? null,
      refetch: () => undefined,
    };
  },
}));

const OK_PAYLOAD = {
  status: "ok",
  observations: 12,
  short_history: false,
  as_of: "2026-11-28T10:00:00+00:00",
  methodology: "Fee method text.",
  warnings: [],
  total_management_fees: 0.0198,
  total_performance_fees: 0.0712,
  table: [
    { key: "cagr", label: "CAGR", unit: "pct", gross: 0.1, net: 0.08, drag: 0.02 },
    {
      key: "volatility",
      label: "Volatility (annualised)",
      unit: "pct",
      gross: 0.12,
      net: 0.12,
      drag: 0,
    },
    {
      key: "sharpe",
      label: "Sharpe ratio",
      unit: "ratio",
      gross: 0.9,
      net: 0.6,
      drag: 0.3,
    },
    {
      key: "max_drawdown",
      label: "Maximum drawdown",
      unit: "pct",
      gross: -0.1,
      net: null,
      drag: null,
    },
    {
      key: "ending_nav",
      label: "Ending NAV (start = 1.00)",
      unit: "multiple",
      gross: 1.2,
      net: 1.1,
      drag: 0.1,
    },
  ],
};

beforeEach(() => {
  calls.length = 0;
  mockFn.state = "idle";
  mockFn.data = undefined;
  mockFn.error = null;
  usePerformanceStore.setState({
    leaderboard: [],
    selected: null,
    loading: false,
    error: null,
    loadLeaderboard: vi.fn(async () => {}),
  } as never);
  useBotsSupervisionStore.setState({
    stats: { total: 0, enabled: 0, live: 0, signals_today: 0 },
    bots: [],
    feed: [],
    generatedAt: null,
    loading: false,
    error: null,
    loadAll: vi.fn(async () => {}),
  } as never);
});

describe("PERF fee view", () => {
  it("is reachable from the PERF pane and the bots view stays the default", () => {
    render(<PERFPane />);
    expect(screen.getByRole("tab", { name: "Bots" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("tab", { name: "Gross vs net of fees" }));
    expect(screen.getByRole("region", { name: "Gross versus net of fees" })).toBeTruthy();
  });

  it("does not call the backend until a series is entered, and never sets a refresh timer", () => {
    render(<PerfFeesPanel />);
    const last = calls[calls.length - 1];
    expect(last.code).toBe("PERF");
    expect(last.enabled).toBe(false);
    expect(last.autoRefreshMs).toBe(false);
    expect(screen.getByText(/No returns to test yet/)).toBeTruthy();
  });

  it("says a single return is not enough instead of showing nothing", () => {
    render(<PerfFeesPanel />);
    fireEvent.change(screen.getByLabelText("Monthly returns in percent"), {
      target: { value: "1.2" },
    });
    expect(screen.getByText(/No returns to test yet/)).toBeTruthy();
    expect(screen.getByText(/at least two monthly returns/i)).toBeTruthy();
    expect(calls[calls.length - 1].enabled).toBe(false);
  });

  it("sends the typed series and fee inputs to the PERF handler once they settle", async () => {
    render(<PerfFeesPanel />);
    fireEvent.change(screen.getByLabelText("Monthly returns in percent"), {
      target: { value: "1.2, 0.8, -1.5" },
    });
    fireEvent.change(screen.getByLabelText("Performance fee percent"), {
      target: { value: "25" },
    });
    await waitFor(() => {
      const last = calls[calls.length - 1];
      expect(last.enabled).toBe(true);
      expect(last.params).toMatchObject({
        returns: "1.2, 0.8, -1.5",
        management_fee_pct: 2,
        performance_fee_pct: 25,
        risk_free_rate_pct: 0,
        high_water_mark: true,
      });
    });
  });

  it("shows the gross, net and fee drag table, with a missing statistic as a gap", async () => {
    mockFn.state = "ok";
    mockFn.data = { data: OK_PAYLOAD };
    render(<PerfFeesPanel />);
    fireEvent.change(screen.getByLabelText("Monthly returns in percent"), {
      target: { value: "1, 2" },
    });
    const grid = await screen.findByRole("grid", {
      name: "Gross and net statistics with fee drag",
    });
    expect(grid.textContent).toContain("Fee drag");
    expect(grid.textContent).toContain("CAGR");
    expect(grid.textContent).toContain("Sharpe ratio");
    expect(grid.textContent).toContain("—");
    expect(screen.getByText(/Management fees taken/).parentElement?.textContent).toContain(
      "1.98%",
    );
    expect(screen.getByText(/As of 2026-11-28 10:00:00 UTC/)).toBeTruthy();
  });

  it("names the input error the backend returns instead of showing numbers", async () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: { status: "input_error", reason: "monthly return 2 ('x') is not a number." },
    };
    render(<PerfFeesPanel />);
    fireEvent.change(screen.getByLabelText("Monthly returns in percent"), {
      target: { value: "1, 2" },
    });
    const alert = await screen.findByText(/is not a number/);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(screen.queryByRole("grid")).toBeNull();
  });

  it("flags a non-numeric fee instead of sending it", () => {
    render(<PerfFeesPanel />);
    fireEvent.change(screen.getByLabelText("Monthly returns in percent"), {
      target: { value: "1, 2" },
    });
    fireEvent.change(screen.getByLabelText("Management fee percent a year"), {
      target: { value: "" },
    });
    expect(screen.getByText(/must be numbers/).getAttribute("role")).toBe("alert");
  });

  it("names the unparseable returns in the hint without calling the backend", () => {
    render(<PerfFeesPanel />);
    fireEvent.change(screen.getByLabelText("Monthly returns in percent"), {
      target: { value: "1, x" },
    });
    expect(screen.getByText("Not a number: x")).toBeTruthy();
    expect(calls[calls.length - 1].enabled).toBe(false);
  });

  it("states the source and offers no manual refresh control", () => {
    render(<PerfFeesPanel />);
    expect(
      screen.getByText(/Source: your monthly returns \(user input, no market data\)/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});
