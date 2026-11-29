import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BacktestResults } from "./BacktestResults";
import { normalizeReport } from "./report-model";

/* jsdom has no ResizeObserver and no 2D context; the viz kit degrades cleanly. */
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;

beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof originalGetContext;
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

const OK = normalizeReport({
  status: "ok",
  symbol: "AAPL",
  interval: "1d",
  source: "OHLCV provider",
  as_of: "2026-06-01T00:00:00+00:00",
  bars: 300,
  metrics: {
    observations: 250,
    sample_sufficient: true,
    total_return: 0.2,
    cagr: 0.18,
    max_drawdown: -0.1,
    sharpe: 1.25,
    trade_count: 0,
    win_rate: null,
    profit_factor: null,
  },
  equity_curve: [
    { ts: "2025-01-01 00:00:00+00:00", equity: 10000 },
    { ts: "2025-01-02 00:00:00+00:00", equity: 10100 },
  ],
  drawdown_curve: [{ ts: "2025-01-02 00:00:00+00:00", drawdown: 0 }],
  trades: [],
  benchmark: {
    symbol: "SPY",
    status: "unavailable",
    reason: "SPY fetch failed: RuntimeError",
  },
  null_baseline: { status: "insufficient", reason: "need at least 30 aligned bars" },
  monthly_returns: {
    status: "insufficient",
    reason: "no complete month in the series",
    rows: [],
    period_total: null,
  },
});

describe("BacktestResults", () => {
  it("shows an explicit no-data state with the reason and no numbers", () => {
    const report = normalizeReport({
      status: "no_data",
      reason: "yahoo fetch failed: offline",
      metrics: { sharpe: 9 },
    });
    render(<BacktestResults report={report} stem="strategy-x" />);
    expect(screen.getByText("No backtest results")).toBeTruthy();
    expect(screen.getByText("yahoo fetch failed: offline")).toBeTruthy();
    expect(screen.queryByTestId("backtest-kpi-grid")).toBeNull();
    expect(screen.queryByText("9.00")).toBeNull();
  });

  it("states source and as-of in the provenance line", () => {
    render(<BacktestResults report={OK} stem="strategy-x" />);
    const line = screen.getByTestId("backtest-provenance");
    expect(line.textContent).toContain("source OHLCV provider");
    expect(line.textContent).toContain("as of 2026-06-01");
    expect(line.textContent).toContain("300 bars");
  });

  it("renders the KPI grid with gaps as dashes, and switches tabs", () => {
    render(<BacktestResults report={OK} stem="strategy-x" />);
    fireEvent.click(screen.getByRole("tab", { name: "Metrics" }));
    const grid = screen.getByTestId("backtest-kpi-grid");
    expect(within(grid).getByText("Sharpe")).toBeTruthy();
    expect(within(grid).getByText("1.25")).toBeTruthy();
    // profit factor is null: a dash, with the reason, not 0
    const pfLabel = within(grid).getByText("Profit factor");
    const pfCard = pfLabel.closest(".stat-card") ?? pfLabel.parentElement;
    expect(pfCard?.textContent).toContain("—");
  });

  it("says zero trades is a result, and disables CSV when there is nothing to export", () => {
    render(<BacktestResults report={OK} stem="strategy-x" />);
    fireEvent.click(screen.getByRole("tab", { name: "Trades" }));
    expect(screen.getByText("Zero trades in this range")).toBeTruthy();
    const csv = screen.getByTestId("backtest-export-csv") as HTMLButtonElement;
    expect(csv.disabled).toBe(true);
  });

  it("names why the benchmark and the null baseline are gaps", () => {
    render(<BacktestResults report={OK} stem="strategy-x" />);
    fireEvent.click(screen.getByRole("tab", { name: "Benchmark and null" }));
    expect(screen.getByText(/SPY fetch failed: RuntimeError/)).toBeTruthy();
    expect(screen.getByText("need at least 30 aligned bars")).toBeTruthy();
  });

  it("shows the monthly view's empty reason instead of an empty grid", () => {
    render(<BacktestResults report={OK} stem="strategy-x" />);
    fireEvent.click(screen.getByRole("tab", { name: "Monthly" }));
    expect(screen.getByText("no complete month in the series")).toBeTruthy();
  });
});
