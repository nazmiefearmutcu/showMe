/**
 * GOAL pane and view-model pins: the simulation is labelled as a simulation,
 * unknown values stay dashes, inputs commit on Enter, and input errors are shown
 * as a named state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  DEFAULT_GOAL_INPUTS,
  fanSeries,
  parseGoalNumber,
  pathSeries,
  type GoalReport,
} from "./GOAL-model";

const mockFn = vi.hoisted(() => ({
  state: "ok" as "idle" | "loading" | "ok" | "error" | "refreshing",
  data: undefined as { data: unknown } | undefined,
  error: null as Error | null,
  calls: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    mockFn.calls.push(args.params ?? {});
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: () => {},
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    TimeSeriesChart: (p: { testId?: string; series: { id: string }[] }) => (
      <div
        data-testid={p.testId ?? "ts-chart"}
        data-series={p.series.map((s) => s.id).join(",")}
      />
    ),
  };
});

import { GOALPane } from "./GOAL";

function report(overrides: Partial<GoalReport> = {}): GoalReport {
  return {
    status: "ok",
    reason: null,
    as_of: "2026-11-01",
    return_source: "manual",
    assumptions: [
      { name: "Expected return", value: 0.06, source: "manual input" },
      { name: "Volatility", value: 0.15, source: "manual input" },
    ],
    retirement: {
      years_to_retire: 30,
      years_in_retirement: 25,
      balance_at_retirement_nominal: 900000,
      balance_at_retirement_real: 420000,
      initial_annual_withdrawal_nominal: 36000,
      deterministic_path: [50000, 60000, 70000],
      withdrawal_depleted_year: null,
      withdrawal_path: [900000, 880000],
    },
    monte_carlo: {
      seed: 42,
      trials: 2000,
      bands: [
        { year: 0, p10: 50000, p50: 50000, p90: 50000 },
        { year: 1, p10: 40000, p50: 60000, p90: 80000 },
      ],
      success_probability: 0.83,
      terminal_nominal: { p10: 1, p50: 2, p90: 3 },
      terminal_real: { p10: 1, p50: 2, p90: 3 },
      label: "Seeded simulation of assumptions, not a forecast",
    },
    goal: {
      target_nominal: 1806111,
      target_real: 1000000,
      required_monthly: 1200,
      value_at_goal_no_new_saving: 500000,
      funded_ratio_no_new_saving: 0.277,
      shortfall_no_new_saving: 1306111,
    },
    warnings: [],
    ...overrides,
  };
}

function setFn(state: typeof mockFn.state, data?: GoalReport) {
  mockFn.state = state;
  mockFn.data = data ? { data } : undefined;
  mockFn.error = null;
}

describe("GOAL-model", () => {
  it("parses committed numbers and rejects text", () => {
    expect(parseGoalNumber("1,200")).toBe(1200);
    expect(parseGoalNumber("  0.05 ")).toBe(0.05);
    expect(parseGoalNumber("abc")).toBeNull();
    expect(parseGoalNumber("")).toBeNull();
  });

  it("builds three fan series and keeps a non-finite band value as a gap", () => {
    const series = fanSeries([{ year: 0, p10: Number.NaN, p50: 1, p90: 2 }], 2026);
    expect(series.map((s) => s.id)).toEqual(["p90", "p50", "p10"]);
    expect(series[2].points[0].v).toBeNull();
    expect(series[1].points[0].t).toBe(Date.UTC(2026, 0, 1));
  });

  it("returns no series for a missing path", () => {
    expect(pathSeries(undefined, 2026, "x", "X")).toEqual([]);
  });

  it("has the defaults the manifest declares", () => {
    expect(DEFAULT_GOAL_INPUTS.current_age).toBe(35);
    expect(DEFAULT_GOAL_INPUTS.mc_seed).toBe(42);
  });
});

describe("GOALPane", () => {
  beforeEach(() => {
    mockFn.calls = [];
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
  });

  it("labels the success probability as a simulation of assumptions", () => {
    setFn("ok", report());
    render(<GOALPane code="GOAL" />);
    expect(screen.getByText("Success probability")).toBeTruthy();
    expect(screen.getByText("83.0%")).toBeTruthy();
    expect(
      screen.getByText("Seeded simulation of assumptions, not a forecast"),
    ).toBeTruthy();
  });

  it("draws the percentile fan on the retirement tab", () => {
    setFn("ok", report());
    render(<GOALPane code="GOAL" />);
    expect(screen.getByTestId("goal-fan-chart").getAttribute("data-series")).toBe(
      "p90,p50,p10",
    );
  });

  it("shows the goal numbers on the goal tab", () => {
    setFn("ok", report());
    render(<GOALPane code="GOAL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Goal" }));
    expect(screen.getByText("Required monthly saving")).toBeTruthy();
    expect(screen.getByText("27.7%")).toBeTruthy();
  });

  it("lists every assumption with its source on the assumptions tab", () => {
    setFn("ok", report());
    render(<GOALPane code="GOAL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Assumptions" }));
    expect(
      screen.getByRole("table", { name: "Planning assumptions" }).textContent,
    ).toContain("manual input");
  });

  it("names an input error instead of showing a plan", () => {
    setFn(
      "ok",
      report({
        status: "input_error",
        reason: "Ages must satisfy current age < retirement age <= end age.",
        assumptions: [],
        retirement: undefined,
        monte_carlo: undefined,
        goal: undefined,
      }),
    );
    render(<GOALPane code="GOAL" />);
    expect(screen.getByText("Check the inputs")).toBeTruthy();
    expect(screen.getByText(/Ages must satisfy/)).toBeTruthy();
  });

  it("commits a typed input on Enter and sends it as a parameter", () => {
    setFn("ok", report());
    render(<GOALPane code="GOAL" />);
    const field = screen.getByLabelText("Current savings") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "75000" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(mockFn.calls[mockFn.calls.length - 1].current_savings).toBe(75000);
  });

  it("ignores text that is not a number and restores the committed value", () => {
    setFn("ok", report());
    render(<GOALPane code="GOAL" />);
    const field = screen.getByLabelText("Current age") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "old" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("35");
    expect(mockFn.calls[mockFn.calls.length - 1].current_age).toBe(35);
  });

  it("shows rates as percentages and sends the typed percentage as a fraction", () => {
    setFn("ok", report());
    render(<GOALPane code="GOAL" />);
    const field = screen.getByLabelText("Expected return (%)") as HTMLInputElement;
    expect(field.value).toBe("6");
    fireEvent.change(field, { target: { value: "7.5" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(mockFn.calls[mockFn.calls.length - 1].expected_return).toBeCloseTo(0.075, 12);
  });

  it("exposes contribution growth and the simulation controls", () => {
    setFn("ok", report());
    render(<GOALPane code="GOAL" />);
    const growth = screen.getByLabelText("Contribution growth (%)") as HTMLInputElement;
    expect(growth.value).toBe("2");
    fireEvent.change(growth, { target: { value: "3" } });
    fireEvent.keyDown(growth, { key: "Enter" });
    expect(mockFn.calls[mockFn.calls.length - 1].contribution_growth).toBeCloseTo(0.03, 12);

    const trials = screen.getByLabelText("Simulation trials") as HTMLInputElement;
    fireEvent.change(trials, { target: { value: "500" } });
    fireEvent.keyDown(trials, { key: "Enter" });
    expect(mockFn.calls[mockFn.calls.length - 1].mc_trials).toBe(500);

    const seed = screen.getByLabelText("Random seed") as HTMLInputElement;
    fireEvent.change(seed, { target: { value: "7" } });
    fireEvent.keyDown(seed, { key: "Enter" });
    expect(mockFn.calls[mockFn.calls.length - 1].mc_seed).toBe(7);
  });
});
