/**
 * FACT custom factor and FACM mining panel tests.
 *
 * Pins the custom-factor commit flow (typed text becomes a request param only
 * on Evaluate), the honest states for invalid and unavailable expressions, and
 * the mining panel: it never calls the model until the user asks, a changed
 * universe does not start a paid run, and unparseable candidates are stated as
 * such rather than shown as numbers.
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
    BarChart: (props: { categories: string[]; series: Array<{ id: string }> }) => (
      <div data-testid="bar-chart">{props.categories.join("|")}</div>
    ),
  };
});

import {
  FactorLabPane,
  type FactPayload,
  type MiningCandidate,
  type MiningPayload,
  type FactStat,
  decayOf,
  describeCandidate,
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

function setResult(code: string, data: unknown, extra: Record<string, unknown> = {}) {
  byCode[code] = {
    state: "ok",
    data: {
      code,
      instrument: null,
      data,
      metadata: {},
      fetched_at: "2026-11-29T00:00:00Z",
      sources: [],
      warnings: [],
      elapsed_ms: 10,
    },
    error: undefined,
    refetch: vi.fn(),
    ...extra,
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

describe("custom factor", () => {
  it("offers a Custom tab and says what to type when none is committed", () => {
    setResult("FACT", { ...FACT_OK_BASE, custom: null });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Custom" }));
    expect(screen.getByText("No custom factor")).toBeTruthy();
    expect(
      screen.getByText(/Fields: open, high, low, close, volume, returns/),
    ).toBeTruthy();
  });

  it("sends the expression as a request param only after Evaluate, not per keystroke", () => {
    setResult("FACT", { ...FACT_OK_BASE, custom: null });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Custom" }));
    const input = screen.getByLabelText("Custom factor expression");
    fireEvent.change(input, { target: { value: "rank(clo" } });
    expect(lastCall("FACT")?.params?.expression).toBe("");
    fireEvent.change(input, { target: { value: "rank(close)" } });
    expect(lastCall("FACT")?.params?.expression).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    expect(lastCall("FACT")?.params?.expression).toBe("rank(close)");
  });

  it("states an invalid expression with its reason and no numbers", () => {
    setResult("FACT", {
      ...FACT_OK_BASE,
      custom: {
        status: "invalid",
        reason:
          "unexpected character '.' at position 6 (attribute access and indexing are not part of the grammar)",
        expression: "close.shift(1)",
        ic: null,
        ic_series: [],
      },
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Custom" }));
    fireEvent.change(screen.getByLabelText("Custom factor expression"), {
      target: { value: "close.shift(1)" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    expect(screen.getByText("Expression not accepted")).toBeTruthy();
    expect(screen.getByText(/attribute access and indexing/)).toBeTruthy();
  });

  it("shows the custom IC statistics and charts when the expression is evaluated", () => {
    setResult("FACT", {
      ...FACT_OK_BASE,
      custom: {
        status: "ok",
        reason: null,
        expression: "rank(close)",
        fields: ["close"],
        samples: 12,
        ic: STAT(0.08, 12),
        rank_ic: STAT(0.07, 12),
        names_median: 20,
        quantiles: {
          status: "ok",
          bucket_rows: [],
          spread: STAT(0.01),
          monotonicity: 0.9,
          periods: 12,
        },
        ic_series: [{ date: "2026-01-02", ic: 0.1, rank_ic: 0.08, n: 20 }],
      },
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Custom" }));
    fireEvent.change(screen.getByLabelText("Custom factor expression"), {
      target: { value: "rank(close)" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    expect(screen.getByText("IC mean")).toBeTruthy();
    expect(screen.getByText("0.080")).toBeTruthy();
    expect(screen.getByTestId("ts-chart").textContent).toContain("custom_ic");
    expect(screen.getByText(/Fields read: close/)).toBeTruthy();
  });
});

describe("factor mining panel", () => {
  it("does not call the model on mount and asks only when the user clicks Mine factors", () => {
    setResult("FACT", FACT_OK_BASE);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    const before = lastCall("FACM");
    expect(before?.enabled).toBe(false);
    expect(before?.autoRefreshMs).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    expect(lastCall("FACM")?.enabled).toBe(true);
    expect(lastCall("FACM")?.params?.candidates).toBe(6);
  });

  it("explains the cost and the no-timer rule before the run", () => {
    setResult("FACT", FACT_OK_BASE);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    expect(
      screen.getByText(/Each run sends one request to the LLM provider set in Preferences/),
    ).toBeTruthy();
    expect(screen.getByText(/Nothing runs on a timer/)).toBeTruthy();
  });

  it("stops a requested run when the universe changes, so no paid call starts on an edit", () => {
    setResult("FACT", FACT_OK_BASE);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    expect(lastCall("FACM")?.enabled).toBe(true);

    // The universe control sits above the tabs, so the mining panel stays mounted while it changes.
    fireEvent.change(screen.getByLabelText("Universe symbols"), {
      target: { value: "AAA, BBB, CCC, DDD, EEE, FFF" },
    });
    expect(lastCall("FACM")?.enabled).toBe(false);
    expect(lastCall("FACM")?.params?.universe).toEqual([
      "AAA",
      "BBB",
      "CCC",
      "DDD",
      "EEE",
      "FFF",
    ]);
  });

  it("states a missing LLM configuration without any candidates", () => {
    setResult("FACT", FACT_OK_BASE);
    setResult("FACM", {
      status: "llm_not_configured",
      reason:
        "No Anthropic API key is set. Add one in Preferences to enable factor mining.",
      data_mode: "unavailable",
      candidates: [],
      selected: [],
    } satisfies Partial<MiningPayload>);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    expect(screen.getByText("No LLM configured")).toBeTruthy();
    expect(screen.getByText(/No Anthropic API key is set/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Mined factor candidates" })).toBeNull();
  });

  it("lists every candidate with its parse status, train and held-out IC, and rationale", () => {
    setResult("FACT", FACT_OK_BASE);
    const candidates: MiningCandidate[] = [
      {
        expression: "rank(close)",
        rationale: "short-term reversal",
        parse_status: "ok",
        parse_error: null,
        fields: ["close"],
        eval_error: null,
        train: {
          samples: 20,
          ic: STAT(0.12, 20),
          rank_ic: STAT(0.1, 20),
          names_median: 20,
        },
        test: {
          samples: 10,
          ic: STAT(0.05, 10),
          rank_ic: STAT(0.04, 10),
          names_median: 20,
        },
        decay: -0.07,
        selected: true,
      },
      {
        expression: "close +",
        rationale: "malformed",
        parse_status: "invalid",
        parse_error: "the expression ends too early",
        fields: [],
        eval_error: null,
        train: null,
        test: null,
        decay: null,
        selected: false,
      },
    ];
    setResult("FACM", {
      status: "ok",
      as_of: "2026-11-27",
      data_mode: "modeled",
      llm: {
        provider: "anthropic",
        model: "anthropic:claude-haiku-4-5",
        tokens_in: 812,
        tokens_out: 240,
      },
      candidates,
      selected: ["rank(close)"],
    } satisfies Partial<MiningPayload>);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    const grid = screen.getByRole("table", { name: "Mined factor candidates" });
    expect(within(grid).getByText("rank(close)")).toBeTruthy();
    expect(within(grid).getByText("short-term reversal")).toBeTruthy();
    expect(within(grid).getByText("0.120")).toBeTruthy();
    expect(within(grid).getByText("0.050")).toBeTruthy();
    expect(
      within(grid).getByText("Not parsed: the expression ends too early"),
    ).toBeTruthy();
    expect(
      screen.getByText(/Source: yfinance daily bars and anthropic:claude-haiku-4-5\. As of 2026-11-27\./),
    ).toBeTruthy();
    expect(screen.getByText(/Tokens in 812, out 240/)).toBeTruthy();
  });

  it("reports a model failure as a state, not as an empty table of numbers", () => {
    setResult("FACT", FACT_OK_BASE);
    setResult("FACM", {
      status: "llm_error",
      reason: "anthropic returned HTTP 500",
      data_mode: "unavailable",
      candidates: [],
      selected: [],
    } satisfies Partial<MiningPayload>);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    expect(screen.getByText("The model did not return usable candidates")).toBeTruthy();
    expect(screen.getByText("anthropic returned HTTP 500")).toBeTruthy();
  });
});

describe("candidate helpers", () => {
  const base: MiningCandidate = {
    expression: "rank(close)",
    rationale: "",
    parse_status: "ok",
    parse_error: null,
    fields: [],
    eval_error: null,
    train: { samples: 5, ic: STAT(0.2), rank_ic: STAT(0.2), names_median: 6 },
    test: { samples: 5, ic: STAT(0.05), rank_ic: STAT(0.05), names_median: 6 },
    decay: null,
    selected: false,
  };

  it("describes a parsed and evaluated candidate", () => {
    expect(describeCandidate(base)).toBe("Parsed and evaluated");
  });

  it("states a parse failure and a missing field, distinctly", () => {
    expect(
      describeCandidate({
        ...base,
        parse_status: "invalid",
        parse_error: "unknown name 'price'",
      }),
    ).toBe("Not parsed: unknown name 'price'");
    expect(
      describeCandidate({
        ...base,
        eval_error: "the field 'volume' has no data from the provider",
      }),
    ).toBe("Not evaluated: the field 'volume' has no data from the provider");
  });

  it("computes decay as held-out minus train IC, and a gap when a window is missing", () => {
    expect(decayOf(base)).toBeCloseTo(-0.15, 12);
    expect(decayOf({ ...base, test: null })).toBeNull();
    expect(decayOf({ ...base, train: null })).toBeNull();
  });
});

describe("mining panel result scope", () => {
  const MINING_OK: MiningPayload = {
    status: "ok",
    as_of: "2026-11-27",
    data_mode: "modeled",
    llm: { provider: "anthropic", model: "anthropic:m", tokens_in: 1, tokens_out: 2 },
    candidates: [
      {
        expression: "rank(close)",
        rationale: "reversal",
        parse_status: "ok",
        parse_error: null,
        fields: ["close"],
        eval_error: null,
        train: { samples: 20, ic: STAT(0.12, 20), rank_ic: STAT(0.1, 20), names_median: 20 },
        test: { samples: 10, ic: STAT(0.05, 10), rank_ic: STAT(0.04, 10), names_median: 20 },
        decay: -0.07,
        selected: false,
      },
    ],
    selected: [],
  };

  it("hides an earlier run after the universe changes and asks for a new run", () => {
    setResult("FACT", FACT_OK_BASE);
    setResult("FACM", MINING_OK);
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    expect(screen.getAllByText("rank(close)").length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText("Universe symbols"), {
      target: { value: "AAA, BBB, CCC, DDD, EEE, FFF" },
    });
    expect(screen.queryAllByText("rank(close)").length).toBe(0);
    expect(screen.getByText(/The universe or horizon changed since the last run/)).toBeTruthy();
  });

  it("disables the run button while a run is refreshing, so a double click cannot queue a second model call", () => {
    setResult("FACT", FACT_OK_BASE);
    setResult("FACM", MINING_OK, { state: "refreshing" });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    const button = screen.getByRole("button", { name: /Mine factors/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
