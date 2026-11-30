/**
 * FACM research rounds in the Factor mining panel (quant-deep-agent-factor-mining, wave 5).
 *
 * The rounds control is sent to the backend as `rounds`, the round log is shown as a table with
 * per-round token counts, and a run that stops early says how many rounds ran.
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

import { FactorLabPane, type FactPayload, type FactStat } from "./FACT";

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

const FACT_BASE: FactPayload = {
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

describe("FACM research rounds", () => {
  it("sends the chosen round count with the mining request", () => {
    setResult("FACT", FACT_BASE);
    setResult("FACM", {
      status: "cost_confirmation_required",
      reason: "x",
      candidates: [],
      rejected: [],
      selected: [],
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "3" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    expect(lastCall("FACM")?.params?.rounds).toBe(3);
  });

  it("defaults to one round", () => {
    setResult("FACT", FACT_BASE);
    setResult("FACM", {
      status: "cost_confirmation_required",
      reason: "x",
      candidates: [],
      rejected: [],
      selected: [],
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    expect(lastCall("FACM")?.params?.rounds).toBe(1);
  });

  it("shows the round log with per-round tokens and the rounds-run count", () => {
    setResult("FACT", FACT_BASE);
    setResult("FACM", {
      status: "ok",
      as_of: "2026-11-27",
      reason: null,
      data_mode: "modeled",
      llm: {
        provider: "anthropic",
        model: "claude-haiku-4-5",
        tokens_in: 1800,
        tokens_out: 300,
      },
      rounds_requested: 3,
      rounds: [
        {
          round: 1,
          status: "no_candidate_passed",
          model: "m",
          tokens_in: 900,
          tokens_out: 150,
          proposed: 6,
          accepted: 0,
        },
        {
          round: 2,
          status: "ok",
          model: "m",
          tokens_in: 900,
          tokens_out: 150,
          proposed: 6,
          accepted: 2,
        },
      ],
      candidates: [],
      rejected: [],
      selected: [],
    });
    render(<FactorLabPane code="FACT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mining" }));
    fireEvent.click(screen.getByRole("button", { name: "Mine factors" }));
    const table = screen.getByRole("table", { name: "Research rounds" });
    const rows = within(table).getAllByRole("row");
    expect(rows.length).toBe(3); // header + two rounds
    expect(screen.getByText(/Rounds run 2 of 3/)).toBeTruthy();
  });
});
