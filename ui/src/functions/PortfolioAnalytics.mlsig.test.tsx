/**
 * MLSIG#6 — the ML Signals pane exposes the controls its backend reads.
 *
 * Before the fix the pane had no symbol or horizon input, its subtitle called
 * the classifier a "signal ranking", and buildParams sent only live_ml. These
 * tests pin the symbol and horizon inputs (sent as symbol and label_horizon),
 * the honest subtitle, and the MODEL default (live_ml=false).
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
const mockArgs: {
  current: { code?: string; symbol?: string; params?: Record<string, unknown> } | null;
} = { current: null };
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    mockArgs.current = args as (typeof mockArgs)["current"];
    return mockReturn.current;
  },
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

import { PortfolioAnalyticsPane } from "./PortfolioAnalytics";

function mockNeedsInput() {
  mockReturn.current = {
    state: "ok",
    data: {
      data: { status: "needs_input", reason: "No live model run was requested." },
      metadata: { live: false },
      sources: [],
      warnings: [],
      elapsed_ms: 5,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
  mockArgs.current = null;
});

describe("MLSIG pane controls (MLSIG#6)", () => {
  it("shows a symbol input and sends the typed symbol", () => {
    mockNeedsInput();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="" />);

    const symbol = screen.getByLabelText("Symbol") as HTMLInputElement;
    fireEvent.change(symbol, { target: { value: "msft" } });

    expect(mockArgs.current?.symbol).toBe("MSFT");
  });

  it("shows a horizon input that defaults to 1 bar and is sent as label_horizon", () => {
    mockNeedsInput();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="" />);

    const horizon = screen.getByLabelText("Horizon (bars)") as HTMLInputElement;
    expect(horizon.value).toBe("1");
    expect(mockArgs.current?.params?.label_horizon).toBe(1);
  });

  it("sends an edited horizon as label_horizon and strips non-digits", () => {
    mockNeedsInput();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="" />);

    const horizon = screen.getByLabelText("Horizon (bars)") as HTMLInputElement;
    fireEvent.change(horizon, { target: { value: "5x" } });

    expect(horizon.value).toBe("5");
    expect(mockArgs.current?.params?.label_horizon).toBe(5);
  });

  it("keeps MODEL as live_ml=false by default", () => {
    mockNeedsInput();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="" />);

    expect(mockArgs.current?.params?.live_ml).toBe(false);
  });

  it("subtitle describes a one-symbol classifier, not a signal ranking", () => {
    mockNeedsInput();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="" />);

    expect(screen.queryByText(/signal ranking/i)).toBeNull();
    expect(screen.getByText(/Next-day direction classifier/i)).toBeTruthy();
  });
});

function mockOkPayload() {
  mockReturn.current = {
    state: "ok",
    data: {
      data: {
        status: "ok",
        symbol: "AAPL",
        backend: "ridge_numpy",
        source_mode: "live_yfinance",
        signal: "long_bias",
        test_accuracy: 0.5652,
        test_samples: 70,
        scored_samples: 69,
        test_baseline_always_long_accuracy: 0.5217,
        test_accuracy_ci95: [0.4012, 0.7100],
        strategy_sharpe: 0.31,
        summary: {
          test_accuracy: 0.5652,
          test_baseline_always_long_accuracy: 0.5217,
          test_accuracy_ci95: [0.4012, 0.7100],
          scored_samples: 69,
          test_samples: 70,
          strategy_sharpe: 0.31,
          signal: "long_bias",
          backend: "ridge_numpy",
          source_mode: "live_yfinance",
        },
      },
      metadata: { live: true },
      sources: ["yfinance"],
      warnings: [],
      elapsed_ms: 5,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

describe("MLSIG accuracy context (MLSIG#7)", () => {
  it("shows the always-long baseline beside the accuracy", () => {
    mockOkPayload();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.getByText(/Always-long baseline 52\.17%/)).toBeTruthy();
  });

  it("shows the 95% interval around the accuracy as percentages", () => {
    mockOkPayload();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.getByText(/95% CI 40\.12% to 71\.00%/)).toBeTruthy();
  });

  it("shows how many test rows the accuracy is scored over", () => {
    mockOkPayload();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.getByText(/Scored 69 of 70 test rows/)).toBeTruthy();
  });
});

function mockCandidatesPayload(overrides: Record<string, unknown> = {}) {
  mockReturn.current = {
    state: "ok",
    data: {
      data: {
        status: "ok",
        symbol: "AAPL",
        backend: "ridge_numpy",
        selected_model: "ridge",
        source_mode: "live_yfinance",
        signal: "long_bias",
        test_accuracy: 0.56,
        test_samples: 450,
        scored_samples: 440,
        strategy_sharpe: 0.31,
        latest_bar: "2026-11-27T00:00:00",
        selection: { rule: "oos_logloss", description: "Lowest mean out-of-sample log-loss." },
        walk_forward: { folds: 4, train_pct: 0.7, oos_rows: 450, initial_train_rows: 700 },
        tuning: { enabled: false },
        requested_model: null,
        noise_warning: null,
        candidates: [
          {
            model: "ridge", backend: "ridge_numpy", status: "ok", rank: 1, selected: true,
            train_logloss: 0.6812, train_accuracy: 0.56, oos_logloss: 0.6931, oos_accuracy: 0.5652,
            oos_sharpe: 0.31, oos_samples: 450, tuned: false, params: { alpha: 1.0 },
          },
          {
            model: "knn", backend: "knn_numpy", status: "ok", rank: 2, selected: false, in_ensemble: true,
            train_logloss: null, train_accuracy: null, oos_logloss: 0.7102, oos_accuracy: 0.51,
            oos_sharpe: null, oos_samples: 450, tuned: false, params: { k: 15 },
          },
          {
            model: "gbm", backend: null, status: "not_run",
            reason: "no gradient-boosting backend ran (lightgbm: ModuleNotFoundError)",
            train_logloss: null, oos_logloss: null, oos_accuracy: null, oos_sharpe: null,
            oos_samples: null, rank: null, selected: false,
          },
          {
            model: "ensemble_top_k", backend: "ensemble", status: "ok", selected: false,
            members: ["ridge", "knn"], oos_logloss: 0.69, oos_accuracy: 0.55, oos_sharpe: 0.2,
            oos_samples: 450, train_logloss: null, rank: null,
          },
        ],
        ...overrides,
      },
      metadata: { live: true },
      sources: ["yfinance"],
      warnings: [],
      elapsed_ms: 5,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

describe("MLSIG model library panel", () => {
  it("lists every candidate with train and OOS numbers", () => {
    mockCandidatesPayload();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    const panel = screen.getByRole("region", { name: "Model library candidates" });
    expect(panel.textContent).toContain("ridge");
    expect(panel.textContent).toContain("knn");
    expect(panel.textContent).toContain("0.6812");
    expect(panel.textContent).toContain("0.6931");
    expect(panel.textContent).toContain("Selected");
    expect(panel.textContent).toContain("Ensemble member");
  });

  it("shows a model that did not run as its reason, not as metrics", () => {
    mockCandidatesPayload();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    const panel = screen.getByRole("region", { name: "Model library candidates" });
    expect(panel.textContent).toContain("no gradient-boosting backend ran");
  });

  it("renders missing numbers as dashes, never zeros", () => {
    mockCandidatesPayload();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    const panel = screen.getByRole("region", { name: "Model library candidates" });
    // knn has no train log-loss and no OOS Sharpe: those cells must be "-".
    const knnRow = within(panel).getByText("knn").closest("tr") as HTMLElement;
    const cells = Array.from(knnRow.querySelectorAll("td")).map((td) => td.textContent?.trim() ?? "");
    // Columns: Model, Backend, Rank, Train log-loss, OOS log-loss, Train acc., OOS acc., OOS Sharpe, OOS rows, Tuned, Role
    expect(cells[3]).toBe("-");
    expect(cells[7]).toBe("-");
    expect(knnRow.textContent).not.toContain("NaN");
    expect(knnRow.textContent).not.toMatch(/\b0\.0000\b/);
  });

  it("states the selection rule, walk-forward shape and as-of", () => {
    mockCandidatesPayload();
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.getByText(/Ranked by OOS log-loss/)).toBeTruthy();
    expect(screen.getByText(/4 walk-forward folds/)).toBeTruthy();
    expect(screen.getByText(/as of 2026-11-27/)).toBeTruthy();
  });

  it("names the bar size the run used as the source, never a fixed daily label", () => {
    mockCandidatesPayload({ bar_size: "1h" });
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.getByText(/yfinance OHLCV, 1h bars/)).toBeTruthy();
    expect(screen.queryByText(/daily/)).toBeNull();
  });

  it("lists the models that were tuned and states the selection bias", () => {
    mockCandidatesPayload({
      tuning: { enabled: true, tuned_models: ["ridge", "knn"] },
      selection: {
        rule: "oos_logloss",
        description: "Lowest mean out-of-sample log-loss.",
        bias_note: "The model is selected on the same out-of-sample blocks that report its OOS numbers.",
      },
    });
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.getByText(/ridge, knn tuned on the first training block/)).toBeTruthy();
    expect(screen.getByTestId("mlsig-selection-bias").textContent).toContain("same out-of-sample blocks");
  });

  it("says nothing about tuning when no model was actually tuned", () => {
    mockCandidatesPayload({ tuning: { enabled: true, tuned_models: [] } });
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.queryByText(/tuned on the first training block/)).toBeNull();
  });

  it("shows the noise banner when the best model is within one standard error", () => {
    mockCandidatesPayload({
      noise_warning: {
        level: "noise",
        best: "ridge",
        within_one_standard_error: ["knn"],
        message: "ridge is within one standard error of knn on OOS log-loss.",
      },
    });
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.getByTestId("mlsig-noise-warning").textContent).toContain("within one standard error");
  });

  it("explains when the requested model did not run and the zoo ran instead", () => {
    mockCandidatesPayload({
      requested_model: { requested: "lightgbm", ran: false, reason: "lightgbm: ModuleNotFoundError" },
    });
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.getByTestId("mlsig-requested-not-run").textContent).toContain("zoo selection ran instead");
  });

  it("hides the model library when the run has no candidates", () => {
    mockCandidatesPayload({ candidates: [] });
    render(<PortfolioAnalyticsPane code="MLSIG" symbol="AAPL" />);

    expect(screen.queryByRole("region", { name: "Model library candidates" })).toBeNull();
  });
});
