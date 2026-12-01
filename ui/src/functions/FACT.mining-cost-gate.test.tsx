/**
 * FACM cost confirmation and gate outcomes in the Factor mining panel.
 *
 * The first request only returns the cost estimate; the model is called after the user
 * confirms (confirm_cost). Accepted candidates are the main list, rejected ones are a
 * collapsed list that names the gate each one failed.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

interface Call {
  code: string;
  enabled?: boolean;
  params?: Record<string, unknown>;
  autoRefreshMs?: unknown;
}

const calls: Call[] = [];
const byCode: Record<string, unknown> = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Call) => {
    calls.push(args);
    return byCode[args.code] ?? { state: "idle", refetch: vi.fn() };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    TimeSeriesChart: (props: { series: Array<{ id: string }> }) => (
      <div data-testid="ts-chart">{props.series.map((s) => s.id).join(",")}</div>
    ),
    BarChart: (props: { categories: string[] }) => (
      <div data-testid="bar-chart">{props.categories.join("|")}</div>
    ),
  };
});

import {
  FactorLabPane,
  describeFailedGates,
  formatCostEstimate,
  gatesPassedText,
  type FactPayload,
  type FactStat,
  type GatedMiningCandidate,
  type MiningCostEstimate,
} from "./FACT";

const STAT = (mean: number, n = 10): FactStat => ({
  n,
  mean,
  std: 0.1,
  icir: mean / 0.1,
  t_stat: 2.1,
  p_value: 0.04,
  positive_rate: 0.7,
});

function setResult(code: string, data: unknown) {
  byCode[code] = {
    state: "ok",
    data: {
      code,
      instrument: null,
      data,
      metadata: {},
      fetched_at: "2026-11-30T00:00:00Z",
      sources: [],
      warnings: [],
      elapsed_ms: 10,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

function lastCall(code: string): Call | undefined {
  return [...calls].reverse().find((c) => c.code === code);
}

afterEach(() => {
  cleanup();
  for (const key of Object.keys(byCode)) delete byCode[key];
  calls.length = 0;
  try {
    localStorage.clear();
  } catch {
    /* storage unavailable in this environment */
  }
});

const FACT_OK_BASE: FactPayload = {
  status: "ok",
  as_of: "2026-11-27",
  factor: "momentum",
  factor_label: "Momentum (12-1 month)",
  horizon_days: 21,
  factors: [],
  ic_series: [],
  snapshot: [],
  quantiles: { status: "ok", bucket_rows: [], spread: STAT(0.01), monotonicity: 0.5 },
  exposure: { status: "unavailable", reason: "none" },
};

const ESTIMATE: MiningCostEstimate = {
  provider: "anthropic",
  model: "claude-haiku-4-5",
  input_tokens_est: 900,
  output_tokens_max: 700,
  price_known: true,
  estimated_usd: 0.0045,
  price_vintage: "2025-10 reference list prices",
};

describe("cost estimate before a mining run", () => {
  it("does not confirm the cost on the first click, and the estimate is shown before any model call", () => {
    setResult("FACT", FACT_OK_BASE);
    setResult("FACM", {
      status: "cost_confirmation_required",
      reason: "One model request will be sent.",
      data_mode: "unavailable",
      candidates: [],
      rejected: [],
      selected: [],
      cost_estimate: ESTIMATE,
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));

    expect(lastCall("FACM")?.params?.confirm_cost).toBe(false);
    expect(screen.getByText("Estimated cost before any request")).toBeTruthy();
    expect(screen.getByTestId("facm-cost-estimate").textContent).toContain(
      "up to about $0.0045",
    );
    expect(screen.getByText(/No market data or prompt has been sent yet/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Mined factor candidates" })).toBeNull();
  });

  it("sends confirm_cost only after the user confirms, and asks for a new confirmation on the next run", () => {
    setResult("FACT", FACT_OK_BASE);
    setResult("FACM", {
      status: "cost_confirmation_required",
      reason: "One model request will be sent.",
      data_mode: "unavailable",
      candidates: [],
      rejected: [],
      selected: [],
      cost_estimate: ESTIMATE,
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm and run" }));
    expect(lastCall("FACM")?.params?.confirm_cost).toBe(true);
    expect(lastCall("FACM")?.enabled).toBe(true);
  });

  it("states an unpriced model as tokens only, never as a dollar figure", () => {
    setResult("FACT", FACT_OK_BASE);
    setResult("FACM", {
      status: "cost_confirmation_required",
      reason: "One model request will be sent.",
      cost_estimate: {
        ...ESTIMATE,
        model: "future",
        price_known: false,
        estimated_usd: null,
        price_vintage: null,
      },
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    expect(screen.getByTestId("facm-cost-estimate").textContent).toContain("not priced");
    expect(screen.getByTestId("facm-cost-estimate").textContent).not.toContain("$");
  });
});

describe("gate outcomes", () => {
  it("names the gate each rejected candidate failed, in a collapsed list", () => {
    setResult("FACT", FACT_OK_BASE);
    const rejected: GatedMiningCandidate[] = [
      {
        expression: "rank(delay(returns, 200))",
        rationale: "lagged reversal",
        parse_status: "ok",
        parse_error: null,
        fields: ["returns"],
        eval_error: null,
        train: { samples: 9, ic: STAT(0.02, 9), rank_ic: STAT(0.02, 9), names_median: 12 },
        test: { samples: 6, ic: STAT(-0.01, 6), rank_ic: STAT(-0.01, 6), names_median: 12 },
        decay: -0.03,
        selected: false,
        failed_gates: ["null_baseline", "train_oos_sign"],
      },
    ];
    setResult("FACM", {
      status: "no_candidate_passed",
      reason: "No candidate passed every gate on the held-out folds.",
      data_mode: "modeled",
      candidates: [],
      rejected,
      selected: [],
      null_baseline: { quantile: 0.95, draws_requested: 50, draws_used: 50 },
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));

    expect(screen.getByText("No candidate passed the held-out gates")).toBeTruthy();
    const summary = screen.getByText(/Rejected candidates \(1\)/);
    expect(summary).toBeTruthy();
    const grid = screen.getByRole("table", { name: "Rejected factor candidates" });
    expect(within(grid).getByText("rank(delay(returns, 200))")).toBeTruthy();
    expect(
      within(grid).getByText(
        "does not beat the shuffled-date null; train and held-out IC differ in sign",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(/Accepted only if it passes the development gates and then the same gates on the untouched holdout/),
    ).toBeTruthy();
  });

  it("shows the gate count for a gated candidate and a gap when no gates were reported", () => {
    const gated: GatedMiningCandidate = {
      expression: "rank(returns)",
      rationale: "",
      parse_status: "ok",
      parse_error: null,
      fields: ["returns"],
      eval_error: null,
      train: null,
      test: null,
      decay: null,
      selected: false,
      gates: [
        { name: "sample_size", label: "x", passed: true, value: 20, threshold: 8 },
        { name: "null_baseline", label: "x", passed: true, value: 0.2, threshold: 0.1 },
        { name: "fold_consistency", label: "x", passed: true, value: 3, threshold: 3 },
        { name: "train_oos_sign", label: "x", passed: false, value: -0.1, threshold: 0 },
      ],
    };
    expect(gatesPassedText(gated)).toBe("3 of 4 passed");
    expect(gatesPassedText({ ...gated, gates: undefined })).toBe("—");
  });

  it("names the failed gates in plain words and gaps a candidate with none", () => {
    expect(describeFailedGates(["null_baseline"])).toBe(
      "does not beat the shuffled-date null",
    );
    expect(describeFailedGates(["parse"])).toBe("expression does not parse");
    expect(describeFailedGates([])).toBe("—");
    expect(describeFailedGates(undefined)).toBe("—");
  });
});

describe("formatCostEstimate", () => {
  it("prints a priced estimate with its token basis", () => {
    expect(formatCostEstimate(ESTIMATE)).toBe(
      "up to about $0.0045 (900 input tokens, up to 700 output)",
    );
  });

  it("states a gap when no estimate exists", () => {
    expect(formatCostEstimate(null)).toBe("—");
    expect(formatCostEstimate(undefined)).toBe("—");
  });
});
