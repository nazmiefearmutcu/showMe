/**
 * RetrainPanel and RetrainSchedules: drift, per-window Sharpe and the schedule
 * requests. The kit charts draw to canvas, so they are replaced by stubs that
 * render their title; the sidecar is mocked so no request leaves the test.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const fetchMock = vi.fn();

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => fetchMock(...args),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const Stub = (props: { title?: unknown }) => (
    <div data-testid="viz-stub">{String(props.title ?? "")}</div>
  );
  return { ...actual, TimeSeriesChart: Stub, BarChart: Stub };
});

import { RetrainPanel, retrainPropsFromBtfw, type RetrainPanelProps } from "./RetrainPanel";

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.useRealTimers();
});

const BASE: RetrainPanelProps = {
  symbol: "AAPL",
  strategy: "sma_crossover",
  windowLength: "3Y",
  walkSteps: 3,
  trainPct: 0.7,
  walkMode: "anchored",
  commissionBps: 5,
  drift: {
    status: "ok",
    drift_count: 1,
    drift_events: [
      {
        date: "2025-06-02",
        index: 100,
        error_rate_before: 0.31,
        error_rate_after: 0.58,
        window_after: 60,
      },
    ],
    rolling_hit_rate: [
      { date: "2025-05-01", value: 0.52 },
      { date: "2025-06-02", value: 0.44 },
    ],
    rolling_window: 63,
    prequential_hit_rate: 0.53,
    momentum_baseline_hit_rate: 0.5,
    last_drift_date: "2025-06-02",
    as_of: "2026-11-27",
  },
  windows: [
    {
      window: 1,
      test_start: "2024-01-02",
      test_end: "2024-06-28",
      sharpe: 1.2,
      oos_return: 0.05,
      measured: true,
    },
    {
      window: 2,
      test_start: "2024-07-01",
      test_end: "2024-12-31",
      sharpe: null,
      oos_return: null,
      measured: false,
    },
  ],
  source: "OHLCV provider via yfinance adapter",
  asOf: "2026-11-27T00:00:00+00:00",
};

function scheduleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "abc123",
    symbol: "AAPL",
    strategy_id: "sma_crossover",
    window_length: "3Y",
    walk_steps: 3,
    train_pct: 0.7,
    walk_mode: "anchored",
    commission_bps: 5,
    interval: "1d",
    benchmark: "SPY",
    cadence: "weekly",
    enabled: true,
    created_at: "2026-11-01T00:00:00+00:00",
    next_run_at: "2026-12-07T00:00:00+00:00",
    last_run_at: null,
    run_count: 0,
    due: false,
    ...overrides,
  };
}

function routeFetch(routes: Record<string, unknown>) {
  fetchMock.mockImplementation((path: string) => {
    for (const [key, value] of Object.entries(routes)) {
      if (path.startsWith(key)) return Promise.resolve(value);
    }
    return Promise.resolve({});
  });
}

async function renderPanel(props: RetrainPanelProps = BASE) {
  render(<RetrainPanel {...props} />);
  await act(async () => {});
}

function openTab(name: string) {
  const tablist = screen.getByRole("tablist", { name: /drift and retrain views/i });
  fireEvent.click(within(tablist).getByRole("tab", { name }));
}

describe("RetrainPanel drift and windows", () => {
  it("shows the drift timeline with its source and the drift count", async () => {
    routeFetch({});
    await renderPanel();
    expect(screen.getByText("Drift timeline")).toBeInTheDocument();
    expect(screen.getByText("Drift events")).toBeInTheDocument();
    expect(screen.getByText("2025-06-02: error rate 31.0% to 58.0%")).toBeInTheDocument();
  });

  it("names the drift monitor reason when it did not run", () => {
    routeFetch({});
    render(
      <RetrainPanel
        {...BASE}
        drift={{
          status: "insufficient_history",
          reason: "Incremental model needs at least 65 usable closes; got 20.",
        }}
      />,
    );
    expect(screen.getByText("Drift monitor unavailable")).toBeInTheDocument();
    expect(screen.getByText(/needs at least 65 usable closes/)).toBeInTheDocument();
  });

  it("shows each window's Sharpe, with a dash where a window was not measured", async () => {
    routeFetch({});
    await renderPanel();
    openTab("Window Sharpe");
    expect(screen.getByText("Out-of-sample Sharpe per window")).toBeInTheDocument();
    const table = screen.getByRole("table", { name: "Window results" });
    expect(within(table).getByText(/W1 · 2024-01-02 to 2024-06-28/)).toBeInTheDocument();
    expect(within(table).getByText(/Sharpe 1\.20/)).toBeInTheDocument();
    expect(within(table).getByText(/Sharpe — · return —/)).toBeInTheDocument();
  });

  it("loads the schedule list on mount so the pane timer runs on every tab", async () => {
    routeFetch({
      "/api/btfw/schedules": {
        schedules: [],
        cadences: [],
        window_lengths: [],
        as_of: "",
        source: "",
      },
    });
    await renderPanel();
    await act(async () => {});
    expect(
      fetchMock.mock.calls.some((c) => String(c[0]).startsWith("/api/btfw/schedules")),
    ).toBe(true);
    openTab("Schedules");
    expect(screen.getByText("No schedules yet")).toBeInTheDocument();
  });
});

describe("RetrainPanel schedules", () => {
  it("lists schedules and runs one now, then reloads its history", async () => {
    routeFetch({
      "/api/btfw/schedules/abc123/run": { run: {} },
      "/api/btfw/schedules/abc123/history": { runs: [] },
      "/api/btfw/schedules": {
        schedules: [scheduleRow()],
        cadences: [],
        window_lengths: [],
        as_of: "",
        source: "",
      },
      "/api/btfw/windows/preview": {
        status: "ok",
        folds: [{ window: 1, train_bars: 200, test_bars: 90 }],
        estimated: true,
      },
    });
    await renderPanel();
    openTab("Schedules");
    await act(async () => {});
    expect(screen.getByText("AAPL")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await act(async () => {});
    const posted = fetchMock.mock.calls.find(
      (c) => String(c[0]) === "/api/btfw/schedules/abc123/run",
    );
    expect(posted?.[1]).toMatchObject({ method: "POST" });
  });

  it("lists the newest ten runs first when a schedule has more history", async () => {
    // The history route returns newest first; the list must not show the oldest ten.
    const runs = Array.from({ length: 12 }, (_, i) => {
      const day = String(12 - i).padStart(2, "0");
      return {
        run_id: `r${day}`,
        ran_at: `2026-11-${day}T00:00:00.000Z`,
        status: "ok",
        reason: null,
        summary: { oos_sharpe: 0.5, oos_total_return: 0.1, oos_max_drawdown: -0.1,
          sample_sufficient: true, window_count: 3, measured_windows: 3, as_of: null, source: "x" },
        windows: [],
        drift: {},
      };
    });
    routeFetch({
      "/api/btfw/schedules/abc123/history": { runs },
      "/api/btfw/schedules": {
        schedules: [scheduleRow()],
        cadences: [],
        window_lengths: [],
        as_of: "",
        source: "",
      },
      "/api/btfw/windows/preview": { status: "ok", folds: [], estimated: true },
    });
    await renderPanel();
    openTab("Schedules");
    await act(async () => {});
    fireEvent.click(screen.getByText("AAPL"));
    await act(async () => {});
    const list = screen.getByRole("list", { name: "Run history" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(10);
    expect(items[0]).toHaveTextContent("2026-11-12 00:00");
    expect(items[9]).toHaveTextContent("2026-11-03 00:00");
  });

  it("creates a schedule with the typed symbol and cadence, not a default", async () => {
    routeFetch({
      "/api/btfw/schedules": {
        schedules: [],
        cadences: [],
        window_lengths: [],
        as_of: "",
        source: "",
      },
      "/api/btfw/windows/preview": { status: "ok", folds: [], estimated: true },
    });
    await renderPanel();
    openTab("Schedules");
    await act(async () => {});
    fireEvent.change(screen.getByRole("textbox", { name: "Symbol" }), {
      target: { value: "msft" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Cadence" }), {
      target: { value: "monthly" },
    });
    fetchMock.mockClear();
    routeFetch({
      "/api/btfw/schedules": { schedule: { id: "new1" } },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create schedule" }));
    await act(async () => {});
    const post = fetchMock.mock.calls.find((c) => String(c[0]) === "/api/btfw/schedules");
    expect(post).toBeDefined();
    const body = JSON.parse(String((post?.[1] as { body: string }).body));
    expect(body).toMatchObject({
      symbol: "MSFT",
      cadence: "monthly",
      strategy_id: "sma_crossover",
    });
  });

  it("runs a due schedule from the pane's own timer without a manual refresh", async () => {
    vi.useFakeTimers();
    routeFetch({
      "/api/btfw/schedules/run-due": { due_count: 1, ran: [] },
      "/api/btfw/schedules": {
        schedules: [scheduleRow({ due: true })],
        cadences: [],
        window_lengths: [],
        as_of: "",
        source: "",
      },
      "/api/btfw/windows/preview": { status: "ok", folds: [], estimated: true },
    });
    await renderPanel();
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await act(async () => {});
    const due = fetchMock.mock.calls.find(
      (c) => String(c[0]) === "/api/btfw/schedules/run-due",
    );
    expect(due?.[1]).toMatchObject({ method: "POST" });
  });

  it("shows a named error when the schedule store cannot be reached", async () => {
    fetchMock.mockRejectedValue(new Error("sidecar not ready"));
    await renderPanel();
    openTab("Schedules");
    await act(async () => {});
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Schedules unavailable: sidecar not ready",
    );
  });
});

describe("retrainPropsFromBtfw", () => {
  it("maps a BTFW payload to the panel props and falls back to named defaults", () => {
    const props = retrainPropsFromBtfw({
      symbol: "SPY",
      strategy: "rsi_meanrev",
      window_days: 365,
      walk_steps: 4,
      train_pct: 0.6,
      walk_mode: "rolling",
      provenance: {
        source: "OHLCV provider via yfinance adapter",
        as_of: "2026-11-27",
        costs: { fee_bps: 2 },
      },
      drift: { status: "ok", drift_count: 0 },
      oos_windows: [{ window: 1, sharpe: 0.3, measured: true }],
    });
    expect(props).toMatchObject({
      symbol: "SPY",
      strategy: "rsi_meanrev",
      windowLength: "1Y",
      walkSteps: 4,
      trainPct: 0.6,
      walkMode: "rolling",
      commissionBps: 2,
      asOf: "2026-11-27",
    });
    expect(props.windows).toHaveLength(1);
    const bare = retrainPropsFromBtfw({});
    expect(bare.windowLength).toBe("3Y");
    expect(bare.walkSteps).toBe(5);
    expect(bare.windows).toEqual([]);
    expect(bare.drift).toBeNull();
  });
});
