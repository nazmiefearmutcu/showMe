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
  it("renders the toxicity estimates with sample size, formula and the model label", () => {
    mockPayload = {
      mode: "toxicity",
      status: "ok",
      source: "binance",
      as_of: "2026-11-29T00:00:00+00:00",
      sample: {
        trades: 1000,
        trade_limit: 1000,
        window_start: "2026-11-29T00:00:00+00:00",
        window_end: "2026-11-29T00:30:00+00:00",
        window_seconds: 1800,
        periods_requested: 12,
        buckets_requested: 20,
      },
      vpin: {
        value: 0.312,
        buckets_completed: 19,
        buckets_requested: 20,
        bucket_volume: 5,
        trades: 1000,
        sigma_zero: false,
        formula: "VPIN = mean over buckets of |V_buy - V_sell| / V",
      },
      pin: {
        value: 0.2,
        alpha: 0.4,
        delta: 0.5,
        epsilon: 20,
        mu: 40,
        periods: 12,
        trades: 1000,
        formula: "PIN = alpha * mu / (alpha * mu + 2 * epsilon)",
        estimator: "maximum likelihood, grid search (coarse, then refined)",
      },
      notes: [],
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Toxicity" }));
    expect(screen.getByText("0.312")).toBeTruthy();
    expect(screen.getByText("20.0%")).toBeTruthy();
    expect(screen.getByText(/19 of 20 volume buckets/)).toBeTruthy();
    expect(screen.getByText(/12 periods, 1000 trades/)).toBeTruthy();
    expect(screen.getByText("PIN = alpha * mu / (alpha * mu + 2 * epsilon)")).toBeTruthy();
    expect(screen.getByText(/not trading advice/i)).toBeTruthy();
  });

  it("names the missing estimate and the sample shortfall instead of showing zeros", () => {
    mockPayload = {
      mode: "toxicity",
      status: "insufficient_sample",
      reason: "Only 12 trades in the latest window; at least 50 are needed.",
      vpin: null,
      pin: null,
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Toxicity" }));
    expect(screen.getByText(/Only 12 trades in the latest window/)).toBeTruthy();
    expect(screen.queryByText("0.000")).toBeNull();
  });

  it("states the null hypothesis and the test for the t-test analysis", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "t_test",
      source: "yfinance",
      result: { mean: 0.001, t_stat: 2.1, p_value: 0.036, n: 250, dof: 249 },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    expect(screen.getByText(/H0: the mean daily return is zero/)).toBeTruthy();
    expect(screen.getByText(/Two-sided one-sample t-test/)).toBeTruthy();
    expect(screen.getByText(/p below 0.05 rejects a zero mean return/)).toBeTruthy();
  });

  it("shows the data validation warnings as a list, not as a raw field", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "data_validation",
      source: "yfinance",
      result: {
        n_total: 100,
        n_finite: 98,
        n_missing: 2,
        n_non_finite: 0,
        n_duplicate_dates: 0,
        dates_sorted: true,
        min_n: 30,
        short_sample: false,
        passed: false,
        warnings: ["2 missing value(s) are excluded from every statistic."],
      },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    const list = screen.getByRole("list", { name: "Data warnings" });
    expect(list.textContent).toContain("2 missing value(s) are excluded from every statistic.");
    expect(screen.getByText("98")).toBeTruthy();
  });

  it("labels the resampled statistic of a median bootstrap", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "bootstrap",
      source: "yfinance",
      result: { estimate: 0.0004, lower: -0.001, upper: 0.002, confidence: 0.95, n: 250, n_boot: 2000, method: "percentile bootstrap", statistic: "median" },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    expect(screen.getByText("Resampled statistic: median")).toBeTruthy();
    expect(screen.getByText(/resample the returns with replacement/)).toBeTruthy();
  });
});

describe("QLABPane label methods (quant01)", () => {
  it("offers mean reversion and Bollinger labels and sends k_sigma only for them", () => {
    mockPayload = undefined;
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    const picker = screen.getByLabelText("Label method") as HTMLSelectElement;
    const options = Array.from(picker.options).map((o) => o.value);
    expect(options).toEqual(
      expect.arrayContaining(["mean_reversion", "bollinger", "triple_barrier", "fixed_horizon"]),
    );
    expect((lastArgs.params as Record<string, unknown>).k_sigma).toBeUndefined();

    fireEvent.change(picker, { target: { value: "mean_reversion" } });
    const params = lastArgs.params as Record<string, unknown>;
    expect(params.label_method).toBe("mean_reversion");
    expect(params.k_sigma).toBe(2);
    expect(screen.getByLabelText("Window (bars)")).toBeTruthy();
    expect(screen.getByLabelText("Sigma threshold")).toBeTruthy();

    fireEvent.change(picker, { target: { value: "bollinger" } });
    expect((lastArgs.params as Record<string, unknown>).label_method).toBe("bollinger");
  });

  it("hides the sigma field for the families that do not read it", () => {
    mockPayload = undefined;
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.change(screen.getByLabelText("Label method"), { target: { value: "fixed_horizon" } });
    expect(screen.queryByLabelText("Sigma threshold")).toBeNull();
    expect(screen.getByLabelText("Horizon (bars)")).toBeTruthy();
  });
});

describe("QLAB rotation holdings view", () => {
  const holdings = [
    { date: "2024-01-01", holdings: ["AAA", "BBB"], turnover: 0 },
    { date: "2024-01-08", holdings: ["AAA", "CCC"], turnover: 0.5 },
  ];
  const summary = { total_return: 0.01, max_drawdown: 0, avg_turnover: 0.25, rebalances: 2, missing_name_periods: 0 };

  it("renders holdings over time as a heatmap of equal weights", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      as_of: "2024-01-08",
      dates: ["2024-01-01", "2024-01-08"],
      equity: [1, 1.01],
      turnover: [0, 0.5],
      holdings,
      summary,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    fireEvent.click(screen.getByRole("radio", { name: "Rotation" }));

    expect(screen.getByTestId("qlab-topk-holdings")).toBeTruthy();
    expect(screen.getAllByText("Holdings over time").length).toBeGreaterThan(0);
  });

  it("states the index universe and that it is ranked by market cap", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      as_of: "2024-01-08",
      dates: ["2024-01-01", "2024-01-08"],
      equity: [1, 1.01],
      turnover: [0, 0.5],
      holdings,
      universe_source: "index:SPX",
      index: "SPX",
      index_members_total: 503,
      index_members_used: 15,
      index_source: "ICX bundled constituent list + keyless Yahoo market caps",
      universe_note: "Largest 15 of 503 SPX members by market cap (USD, keyless Yahoo quotes as of 2024-01-08).",
      summary,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    fireEvent.click(screen.getByRole("radio", { name: "Rotation" }));

    const note = screen.getByTestId("qlab-topk-universe");
    expect(note.textContent).toContain("15 of 503 members");
    expect(note.textContent).toContain("Largest 15 of 503");
    expect(note.textContent).toContain("by market cap");
  });

  it("states that index ranking by today's market cap is survivorship biased", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      as_of: "2024-01-08",
      dates: ["2024-01-01", "2024-01-08"],
      equity: [1, 1.01],
      turnover: [0, 0.5],
      holdings,
      universe_source: "index:SPX",
      index: "SPX",
      index_members_total: 503,
      index_members_used: 15,
      universe_note: "Largest 15 of 503 SPX members by market cap (USD, keyless Yahoo quotes as of 2024-01-08).",
      index_selection_bias_note: "Members are ranked by today's market cap. That is survivorship and look-ahead bias.",
      summary,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    fireEvent.click(screen.getByRole("radio", { name: "Rotation" }));

    expect(screen.getByTestId("qlab-topk-bias").textContent).toContain("survivorship and look-ahead bias");
  });

  it("shows no bias note for a rotation over the user's own universe", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      as_of: "2024-01-08",
      dates: ["2024-01-01", "2024-01-08"],
      equity: [1, 1.01],
      turnover: [0, 0.5],
      holdings,
      universe_source: "user",
      summary,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    fireEvent.click(screen.getByRole("radio", { name: "Rotation" }));

    expect(screen.queryByTestId("qlab-topk-universe")).toBeNull();
    expect(screen.queryByTestId("qlab-topk-bias")).toBeNull();
  });

  it("shows an index with no bundled list as not configured, with the user-universe alternative", () => {
    mockPayload = {
      mode: "topk",
      status: "not_configured",
      reason: "No bundled constituent list for index 'NOPE'.",
      alternative: "Enter symbols in Universe (up to 15) to run the rotation on your own list.",
      equity: null,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    fireEvent.click(screen.getByRole("radio", { name: "Rotation" }));

    expect(screen.getByText(/No bundled constituent list for index 'NOPE'/)).toBeTruthy();
    expect(screen.getByText(/Enter symbols in Universe/)).toBeTruthy();
    expect(screen.queryByTestId("qlab-topk-holdings")).toBeNull();
  });

  it("sends the chosen index to the backend from the rotation form", () => {
    mockPayload = undefined;
    render(<QLABPane code="QLAB" symbol="" />);
    fireEvent.click(screen.getByRole("radio", { name: "Rotation" }));

    const select = screen.getByLabelText("Index constituents") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "NDX" } });
    expect((lastArgs.params as Record<string, unknown>).index).toBe("NDX");
  });
});

describe("QLABPane factor library and feature selection", () => {
  const AS_OF = "2026-11-29T00:00:00+00:00";
  const LIBRARY = {
    mode: "library",
    status: "ok",
    as_of: AS_OF,
    source: "factor_library (documented formulas, evaluated on OHLCV)",
    count: 2,
    families: ["momentum", "reversal"],
    factors: [
      {
        name: "mom_20",
        family: "momentum",
        expression: "close / delay(close, 20) - 1",
        description: "One-month price momentum over 20 bars.",
        citation: "Jegadeesh and Titman (1993).",
        valid: true,
        reason: null,
      },
      {
        name: "rev_5",
        family: "reversal",
        expression: "-(close / delay(close, 5) - 1)",
        description: "Negated 5-bar return.",
        citation: "Jegadeesh (1990).",
        valid: true,
        reason: null,
      },
    ],
  };

  it("lists the documented library and fills a clicked factor into the expression", () => {
    mockPayload = LIBRARY;
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Factors" }));
    fireEvent.click(screen.getByRole("radio", { name: "Library" }));
    expect((lastArgs.params as Record<string, unknown>).mode).toBe("library");
    const list = screen.getByRole("list", { name: "Factor library" });
    expect(list.textContent).toContain("mom_20");
    expect(list.textContent).toContain("Jegadeesh and Titman (1993).");
    fireEvent.click(screen.getByRole("button", { name: "Use mom_20" }));
    const expression = screen.getByLabelText("Expression") as HTMLInputElement;
    expect(expression.value).toBe("close / delay(close, 20) - 1");
    expect((lastArgs.params as Record<string, unknown>).expression).toBe("close / delay(close, 20) - 1");
  });

  it("ranks factors by mean rank IC, marks the top K and names unknown factors", () => {
    mockPayload = {
      mode: "select",
      status: "ok",
      as_of: AS_OF,
      source: "yfinance",
      ic_horizon: 5,
      top_k: 1,
      universe_size: 3,
      missing_symbols: [],
      selected: ["mom_20"],
      unknown_factors: ["nope"],
      ranking: [
        {
          name: "mom_20", expression: "close / delay(close, 20) - 1", description: "",
          status: "ok", reason: null, mean_ic: 0.42, ic_ir: 1.1, dates: 120,
          direction: "positive", rank: 1, selected: true,
        },
        {
          name: "rev_5", expression: "-(close / delay(close, 5) - 1)", description: "",
          status: "ok", reason: null, mean_ic: -0.1, ic_ir: -0.3, dates: 120,
          direction: "negative", rank: 2, selected: false,
        },
        {
          name: "custom", expression: "foo(close)", description: "User expression.",
          status: "invalid", reason: "unknown function 'foo'", mean_ic: null, ic_ir: null, dates: 0,
          direction: null, rank: null, selected: false,
        },
      ],
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Factors" }));
    fireEvent.click(screen.getByRole("radio", { name: "Select" }));
    const params = lastArgs.params as Record<string, unknown>;
    expect(params.mode).toBe("select");
    expect(params.ic_horizon).toBe(5);
    expect(params.factors).toBe("library");
    const table = screen.getByRole("table", { name: "Feature selection by IC" });
    expect(within(table).getByText("mom_20")).toBeTruthy();
    expect(table.textContent).toContain("0.420");
    expect(table.textContent).toContain("-0.100");
    expect(table.textContent).toContain("negative");
    expect(screen.getByText(/Unknown factor names: nope/)).toBeTruthy();
  });

  it("shows before and after statistics for each processor on the Evaluate view", () => {
    mockPayload = {
      mode: "factor",
      status: "ok",
      as_of: AS_OF,
      source: "yfinance",
      expression: "close",
      processors: ["zscore"],
      scores: [{ symbol: "AAA", score: 1, rank: 1 }],
      processor_stats: [
        {
          processor: "zscore",
          before: { n: 10, mean: 0.5, std: 1.2, min: 0, max: 2 },
          after: { n: 10, mean: 0, std: 1, min: -1.5, max: 1.5 },
        },
      ],
      missing_symbols: [],
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Factors" }));
    const table = screen.getByRole("table", { name: "Processor statistics" });
    expect(within(table).getByText("zscore")).toBeTruthy();
    expect(table.textContent).toContain("before");
    expect(table.textContent).toContain("after");
    expect(table.textContent).toContain("0.5000");
    expect(table.textContent).toContain("-1.5000");
  });

  it("explains an empty selection with the reason the backend gives", () => {
    mockPayload = {
      mode: "select",
      status: "empty",
      as_of: AS_OF,
      source: "yfinance",
      reason: "No factor produced a measurable rank IC: check the universe size.",
      ranking: [],
      selected: [],
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Factors" }));
    fireEvent.click(screen.getByRole("radio", { name: "Select" }));
    expect(screen.getAllByText(/Empty|empty/).length).toBeGreaterThan(0);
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

describe("QLAB rotation walk-forward and turnover view", () => {
  const holdings = [
    { date: "2024-01-01", holdings: ["AAA", "BBB"], turnover: 1 },
    { date: "2024-01-08", holdings: ["AAA", "CCC"], turnover: 0.5 },
  ];
  const summary = { total_return: 0.03, max_drawdown: -0.01, avg_turnover: 0.5, rebalances: 2, missing_name_periods: 0 };
  const walkForward = {
    method: "sequential_oos_windows",
    fitted_parameters: [],
    n_windows: 2,
    note: "The rotation fits nothing, so every window is out of sample by construction.",
    windows: [
      {
        window: 1,
        start: "2024-01-01",
        end: "2024-01-08",
        rebalances: 1,
        measured: true,
        oos_return: 0.02,
        max_drawdown: -0.01,
        sharpe: 1.25,
        avg_turnover: 0.5,
        reason: null,
      },
      {
        window: 2,
        start: "2024-01-08",
        end: "2024-01-08",
        rebalances: 1,
        measured: false,
        oos_return: null,
        max_drawdown: null,
        sharpe: null,
        avg_turnover: null,
        reason: "fewer than two priced points in this window",
      },
    ],
  };

  function openWindows() {
    fireEvent.click(screen.getByRole("radio", { name: "Rotation" }));
    fireEvent.click(screen.getByRole("radio", { name: "Walk-forward and turnover" }));
  }

  it("lists each walk-forward window with a dash for the unmeasured one", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      as_of: "2024-01-08",
      dates: ["2024-01-01", "2024-01-08"],
      equity: [1, 1.02],
      turnover: [1, 0.5],
      holdings,
      summary,
      walk_forward: walkForward,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    openWindows();
    expect(screen.getByTestId("qlab-topk-wf-note").textContent).toContain("2 walk-forward windows");
    expect(screen.getByText("2.00%")).toBeTruthy();
    expect(screen.getByText("1.25")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });

  it("shows the reason for an unmeasured window as visible text, not only on hover", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      dates: ["2024-01-01", "2024-01-08"],
      equity: [1, 1.02],
      turnover: [1, 0.5],
      holdings,
      summary,
      walk_forward: walkForward,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    openWindows();
    expect(screen.getByText("fewer than two priced points in this window")).toBeTruthy();
  });

  it("draws the turnover per rebalance chart", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      dates: ["2024-01-01", "2024-01-08"],
      equity: [1, 1.02],
      turnover: [1, 0.5],
      holdings,
      summary,
      walk_forward: walkForward,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    openWindows();
    expect(screen.getByTestId("qlab-topk-turnover")).toBeTruthy();
    expect(screen.getAllByText("Turnover per rebalance").length).toBeGreaterThan(0);
  });

  it("names the empty state when the rotation has no windows", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      dates: [],
      equity: [],
      turnover: [],
      holdings: [],
      summary,
      walk_forward: { method: "sequential_oos_windows", fitted_parameters: [], n_windows: 0, windows: [], note: "" },
    };
    render(<QLABPane code="QLAB" symbol="" />);
    openWindows();
    expect(screen.getByTestId("qlab-topk-wf-note").textContent).toContain("0 walk-forward windows");
    expect(screen.getByText("No walk-forward windows")).toBeTruthy();
  });

  it("states the index ranking cap next to the universe note", () => {
    mockPayload = {
      mode: "topk",
      status: "ok",
      source: "yfinance",
      dates: ["2024-01-01", "2024-01-08"],
      equity: [1, 1.02],
      turnover: [1, 0.5],
      holdings,
      summary,
      universe_source: "index:SPX",
      index: "SPX",
      index_members_total: 500,
      index_members_used: 10,
      index_ranking_cap: 10,
      index_ranking_cap_reason: "Each ranked name costs one price fetch, so the rotation uses at most 10 names.",
      index_selection_bias_note: "survivorship and look-ahead bias",
      walk_forward: walkForward,
    };
    render(<QLABPane code="QLAB" symbol="" />);
    fireEvent.click(screen.getByRole("radio", { name: "Rotation" }));
    expect(screen.getByTestId("qlab-topk-cap").textContent).toContain("at most 10 names");
  });
});
