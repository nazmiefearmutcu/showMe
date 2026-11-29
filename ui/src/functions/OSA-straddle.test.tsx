import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sidecar = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return { ...actual, sidecarFetch: sidecar.fetch };
});

const chartProps = vi.hoisted(() => ({ current: [] as Array<Record<string, unknown>> }));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    TimeSeriesChart: (props: Record<string, unknown>) => {
      chartProps.current.push(props);
      return null;
    },
  };
});

import { StraddleSimulator } from "./OSA-straddle";

const MODEL_LABEL_TEXT =
  "Model simulation: Black-Scholes values at the real current implied vol applied to real underlying bars. Not historical option prices and not executed fills.";

const OK_PAYLOAD = {
  status: "ok",
  reason: null,
  symbol: "AAPL",
  expiry: "2026-12-18",
  as_of: "2026-11-27T15:00:00+00:00",
  window_days: 1,
  bar_interval: "5m",
  model: MODEL_LABEL_TEXT,
  sources: { bars: "yfinance intraday 5m bars", chain: "yfinance option chain" },
  iv: 0.26,
  atm_strike: 100,
  spot: 100.2,
  days_to_expiry: 21,
  bars_used: 6,
  skipped_bars: 1,
  pnl: [
    { ts: "2026-11-27T14:00:00+00:00", spot: 100, cum_pnl: 0, open_pnl: 0, strike: 100 },
    {
      ts: "2026-11-27T14:05:00+00:00",
      spot: 101.5,
      cum_pnl: -0.3,
      open_pnl: -0.3,
      strike: 100,
    },
    {
      ts: "2026-11-27T14:10:00+00:00",
      spot: 100.4,
      cum_pnl: 0.7,
      open_pnl: 0.7,
      strike: 100,
    },
  ],
  trades: [
    {
      open_ts: "2026-11-27T14:00:00+00:00",
      close_ts: "2026-11-27T14:05:00+00:00",
      strike: 100,
      premium_received: 6.4,
      close_value: 6.7,
      costs: 0.1,
      pnl: -0.4,
      reason: "recentre",
    },
  ],
  summary: {
    trades: 1,
    recentres: 1,
    total_pnl: -0.4,
    total_costs: 0.1,
    slippage_pct_per_leg: 0.005,
    max_drawdown: 0.4,
    skipped_bars: 1,
  },
  missing: [],
  warnings: [],
  errors: [],
};

function renderOpen(props: { underlying?: string } = {}) {
  render(
    <StraddleSimulator
      underlying={props.underlying ?? "AAPL"}
      ratePct={4}
      dividendPct={0}
    />,
  );
  fireEvent.click(screen.getByText("Straddle simulator (intraday, model)"));
}

beforeEach(() => {
  chartProps.current = [];
  window.localStorage.clear();
  sidecar.fetch.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("StraddleSimulator", () => {
  it("does not fetch until the section is opened", () => {
    sidecar.fetch.mockResolvedValue(OK_PAYLOAD);
    render(<StraddleSimulator underlying="AAPL" ratePct={4} dividendPct={0} />);
    expect(sidecar.fetch).not.toHaveBeenCalled();
  });

  it("re-runs the simulation once a minute while open and stops when the section closes", async () => {
    vi.useFakeTimers();
    try {
      sidecar.fetch.mockResolvedValue(OK_PAYLOAD);
      renderOpen();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(sidecar.fetch).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(sidecar.fetch).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByText("Straddle simulator (intraday, model)"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(sidecar.fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the P&L chart, summary, trade log and the model label verbatim when ok", async () => {
    sidecar.fetch.mockResolvedValue(OK_PAYLOAD);
    renderOpen();
    await screen.findByLabelText("Straddle summary");
    await waitFor(() => expect(chartProps.current.length).toBeGreaterThan(0));
    const last = chartProps.current[chartProps.current.length - 1] as {
      series: Array<{ id: string; points: unknown[] }>;
    };
    expect(last.series.map((s) => s.id)).toEqual(["cum_pnl", "open_pnl"]);
    expect(last.series[0]?.points).toHaveLength(3);
    expect(screen.getByLabelText("Model label").textContent).toBe(MODEL_LABEL_TEXT);

    const summaryBlock = screen.getByLabelText("Straddle summary");
    expect(within(summaryBlock).getByText("Total costs")).toBeTruthy();
    expect(within(summaryBlock).getByText("0.50%")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Trades" }));
    const log = await screen.findByRole("table", { name: "Straddle trade log" });
    expect(within(log).getByText("Re-centred")).toBeTruthy();
    expect(within(log).getByText("-0.40")).toBeTruthy();
  });

  it("names the missing bars when the run needs input and draws nothing", async () => {
    sidecar.fetch.mockResolvedValue({
      ...OK_PAYLOAD,
      status: "needs_input",
      reason: "No intraday underlying bars were returned for this window.",
      missing: ["intraday 5m bars for AAPL over the last 1 day(s)"],
      pnl: [],
      trades: [],
      summary: null,
    });
    renderOpen();
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Needs input");
    expect(within(status).getByLabelText("Missing inputs").textContent).toContain(
      "intraday 5m bars for AAPL",
    );
    expect(screen.queryByLabelText("Straddle summary")).toBeNull();
    expect(chartProps.current).toHaveLength(0);
  });

  it("reports insufficient bars without any synthetic numbers", async () => {
    sidecar.fetch.mockResolvedValue({
      ...OK_PAYLOAD,
      status: "insufficient_bars",
      reason: "At least two valid timestamped underlying bars are needed.",
      missing: ["at least two valid timestamped 5m bars for AAPL"],
      pnl: [],
      trades: [],
      summary: null,
    });
    renderOpen();
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Not enough bars");
    expect(status.textContent).toContain("at least two valid timestamped");
    expect(screen.queryByRole("table", { name: "Straddle trade log" })).toBeNull();
  });

  it("shows a provider outage as an error state rather than zeros", async () => {
    sidecar.fetch.mockResolvedValue({
      ...OK_PAYLOAD,
      status: "provider_unavailable",
      reason: "Intraday bars could not be loaded: upstream timeout",
      missing: ["intraday 5m bars for AAPL"],
    });
    renderOpen();
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Provider unavailable");
    expect(screen.queryByLabelText("Straddle summary")).toBeNull();
  });

  it("names the refused parameter when the route answers 422", async () => {
    sidecar.fetch.mockRejectedValue(
      Object.assign(new Error("422"), {
        status: 422,
        detail: {
          status: "input_error",
          errors: [
            { param: "threshold", message: "threshold must be between 0.001 and 0.2." },
          ],
        },
      }),
    );
    renderOpen();
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("threshold must be between 0.001 and 0.2.");
  });

  it("treats a failed request as a provider state, never as an input error", async () => {
    sidecar.fetch.mockRejectedValue(new Error("Failed to fetch"));
    renderOpen();
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Provider unavailable");
    expect(status.textContent).toContain("Failed to fetch");
    expect(status.textContent).not.toContain("Check the inputs");
    expect(screen.queryByLabelText("Straddle summary")).toBeNull();
  });

  it("labels the chain strike as the IV source, separate from the simulated strikes", async () => {
    sidecar.fetch.mockResolvedValue(OK_PAYLOAD);
    renderOpen();
    const summary = await screen.findByLabelText("Straddle summary");
    expect(summary.textContent).toContain("Chain ATM strike (IV source)");
    expect(summary.textContent).not.toContain("Strike (ATM)");
  });

  it("sends the typed inputs to the route as decimals", async () => {
    sidecar.fetch.mockResolvedValue(OK_PAYLOAD);
    renderOpen({ underlying: "msft" });
    await waitFor(() => expect(sidecar.fetch).toHaveBeenCalled());
    const path = String(sidecar.fetch.mock.calls[0]?.[0]);
    expect(path.startsWith("/api/osa/straddle-sim?")).toBe(true);
    const params = new URLSearchParams(path.split("?")[1]);
    expect(params.get("symbol")).toBe("MSFT");
    expect(params.get("threshold")).toBe("0.01");
    expect(params.get("slippage_pct")).toBe("0");
    expect(params.get("rate")).toBe("0.04");
    expect(params.has("expiry")).toBe(false);
  });
});
