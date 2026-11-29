/**
 * QLAB pane: honest states and tool switching. useFunction is mocked, so no
 * sidecar or network is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QLABPane } from "./QLAB";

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

describe("QLABPane", () => {
  it("shows the named provider state and no numbers when nothing was computed", () => {
    mockPayload = {
      mode: "labels",
      status: "provider_unavailable",
      reason: "OHLCV provider unavailable; nothing was computed.",
      labels: null,
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    expect(
      screen.getAllByText(/Provider unavailable: nothing computed/i).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("Purge (bars)")).toBeNull();
  });

  it("switches tools and sends the matching mode to the backend", () => {
    mockPayload = undefined;
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    expect(lastArgs.code).toBe("QLAB");
    expect((lastArgs.params as Record<string, unknown>).mode).toBe("labels");
    fireEvent.click(screen.getByRole("radio", { name: "Quotes" }));
    expect((lastArgs.params as Record<string, unknown>).mode).toBe("avs");
  });

  it("renders the quote model with an assumption note and null-safe values", () => {
    mockPayload = {
      mode: "avs",
      status: "ok",
      source: "user_inputs",
      as_of: "2026-11-29T00:00:00+00:00",
      quotes: {
        bid: 99.5,
        ask: 100.5,
        reservation_price: 100,
        spread_bps: 100,
        mid: 100,
        k: 1.5,
      },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Quotes" }));
    expect(screen.getByText(/arrival intensity k is an assumption/i)).toBeTruthy();
    expect(screen.getByText("99.5000")).toBeTruthy();
  });

  it("renders a book walk that exceeds displayed depth as its named state", () => {
    mockPayload = {
      mode: "book",
      status: "ok",
      source: "binance L2 depth (keyless)",
      walk: {
        status: "exceeds_displayed_depth",
        avg_fill: 101.5,
        slippage_bps: 49.5,
        filled: 5,
        unfilled: 95,
        levels_used: 2,
        best_price: 101,
      },
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Book walk" }));
    expect(screen.getByText("49.5 bps")).toBeTruthy();
  });

  it("renders each trend model as its own table with the slope and p-value", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "trend",
      source: "yfinance",
      as_of: "2026-11-29T00:00:00+00:00",
      result: {
        linear: { model: "linear", slope: 0.00123, t_stat: 3.2, p_value: 0.0021, n: 120, dof: 118 },
        quadratic: { model: "quadratic", quadratic_coef: -0.00001, p_value: 0.4 },
      },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    expect(screen.getByRole("table", { name: "linear trend" })).toBeTruthy();
    expect(screen.getByText("0.001230")).toBeTruthy();
    expect(screen.getByText("0.0021")).toBeTruthy();
    expect(screen.getByText("118")).toBeTruthy();
    expect(screen.getByRole("table", { name: "quadratic trend" })).toBeTruthy();
  });

  it("shows the partial fill when the book walk exceeds displayed depth", () => {
    mockPayload = {
      mode: "book",
      status: "exceeds_displayed_depth",
      source: "binance L2 depth (keyless)",
      walk: {
        status: "exceeds_displayed_depth",
        avg_fill: 100.5,
        slippage_bps: 49.5,
        filled: 2,
        unfilled: 3,
        levels_used: 1,
        best_price: 101,
      },
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Book walk" }));
    expect(screen.getByText("49.5 bps")).toBeTruthy();
    expect(screen.getAllByText(/Size exceeds displayed depth/i).length).toBeGreaterThan(0);
  });
});

describe("QLABPane signals", () => {
  it("ranks the universe, shows a dash where no score exists and flags a stale bar", () => {
    mockPayload = {
      mode: "signals",
      status: "ok",
      source: "yfinance",
      as_of: "2026-11-29T00:00:00+00:00",
      interval: "1d",
      signal_horizon: 1,
      universe_size: 3,
      scored: 2,
      rows: [
        {
          symbol: "AAA",
          status: "ok",
          score: 0.42,
          rank: 1,
          oos_hit_rate: 0.55,
          oos_hit_rate_ci95: [0.41, 0.68],
          oos_scored: 60,
          last_bar: "2025-06-30T00:00:00+00:00",
          age_seconds: 3600,
          stale: false,
          links: [{ code: "MLSIG", label: "Model detail", symbol: "AAA" }],
        },
        {
          symbol: "BBB",
          status: "ok",
          score: -0.1,
          rank: 2,
          oos_hit_rate: 0.5,
          oos_hit_rate_ci95: [0.4, 0.6],
          oos_scored: 50,
          last_bar: "2025-06-20T00:00:00+00:00",
          age_seconds: 900000,
          stale: true,
          links: [],
        },
        {
          symbol: "CCC",
          status: "provider_unavailable",
          reason: "OHLCV provider unavailable; no model was run for this symbol.",
          score: null,
          rank: null,
          oos_hit_rate: null,
          oos_hit_rate_ci95: null,
          oos_scored: null,
          last_bar: null,
          age_seconds: null,
          stale: null,
          links: [],
        },
      ],
    };
    render(<QLABPane code="QLAB" symbol="AAA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Signals" }));
    const table = screen.getByRole("table", { name: "Ranked signals" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText("+0.420")).toBeTruthy();
    expect(within(rows[1]).getByText("-0.100")).toBeTruthy();
    const missingRow = rows[2] as HTMLTableRowElement;
    expect(missingRow.cells[2].textContent).toBe("—");
    expect(within(rows[2]).getByText(/no model was run/i)).toBeTruthy();
    expect(screen.getByText("Stale, 10d 10h old")).toBeTruthy();
    expect(screen.getByText("[41.0%, 68.0%], n 60")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Model detail" })).toBeTruthy();
  });

  it("names the state and shows no table when the model produced nothing", () => {
    mockPayload = {
      mode: "signals",
      status: "empty",
      reason: "No symbol in the universe had enough history to score.",
      rows: [],
    };
    render(<QLABPane code="QLAB" symbol="AAA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Signals" }));
    expect(screen.queryByRole("table", { name: "Ranked signals" })).toBeNull();
    expect(screen.getByText(/not enough history|No symbol in the universe/i)).toBeTruthy();
  });

  it("names the model backend and the score method behind each score", () => {
    mockPayload = {
      mode: "signals",
      status: "ok",
      source: "yfinance",
      scored: 1,
      universe_size: 1,
      backends: ["lstsq_linear_probability"],
      score_note: "Scores are signed and bounded to [-1, 1].",
      rows: [
        {
          symbol: "AAA",
          status: "ok",
          score: 0.2,
          rank: 1,
          backend: "lstsq_linear_probability",
          score_method: "tanh(2 * (linear probability - 0.5)) from the NumPy linear baseline",
          oos_hit_rate: 0.5,
          oos_hit_rate_ci95: [0.4, 0.6],
          oos_scored: 40,
          last_bar: "2026-11-27T00:00:00+00:00",
          age_seconds: 86400,
          stale: false,
          links: [],
        },
      ],
    };
    render(<QLABPane code="QLAB" symbol="AAA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Signals" }));
    expect(screen.getByText(/Model backend: lstsq_linear_probability/)).toBeTruthy();
    expect(screen.getByText(/Scores are signed and bounded/)).toBeTruthy();
    const table = screen.getByRole("table", { name: "Ranked signals" });
    const dataRow = within(table).getAllByRole("row")[1] as HTMLTableRowElement;
    const scoreCell = dataRow.cells[2];
    expect(scoreCell.getAttribute("title")).toMatch(/tanh/);
  });

  it("sends the signals mode with the universe and the label horizon", () => {
    mockPayload = undefined;
    render(<QLABPane code="QLAB" symbol="AAA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Signals" }));
    const params = lastArgs.params as Record<string, unknown>;
    expect(params.mode).toBe("signals");
    expect(params.signal_horizon).toBe(1);
    expect("universe" in params).toBe(true);
  });
});

describe("QLABPane request failure", () => {
  it("says the request failed instead of loading forever when the call errors", () => {
    mockState = "error";
    mockPayload = undefined;
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    expect(screen.getByText("Could not run this tool")).toBeTruthy();
    expect(screen.queryByText("Running the selected tool.")).toBeNull();
  });
});
