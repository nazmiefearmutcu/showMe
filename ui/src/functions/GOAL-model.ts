/**
 * GOAL view-model: payload types, the percentile fan as chart series, and the
 * input parsing the pane uses. Pure functions, unit-tested without a DOM.
 *
 * A failed or missing value stays null; the panel never shows a zero for an
 * unknown quantity.
 */
import type { TsPoint, TsSeries } from "@/viz";

export interface GoalAssumption {
  name: string;
  value: number | null;
  source: string;
}

export interface GoalBand {
  year: number;
  p10: number;
  p50: number;
  p90: number;
}

export interface GoalReport {
  status: string;
  reason: string | null;
  as_of: string;
  return_source?: string;
  assumptions: GoalAssumption[];
  retirement?: {
    years_to_retire: number;
    years_in_retirement: number;
    balance_at_retirement_nominal: number;
    balance_at_retirement_real: number;
    initial_annual_withdrawal_nominal: number;
    deterministic_path: number[];
    withdrawal_depleted_year: number | null;
    withdrawal_path: number[];
  };
  monte_carlo?: {
    seed: number;
    trials: number;
    bands: GoalBand[];
    success_probability: number;
    terminal_nominal: { p10: number; p50: number; p90: number };
    terminal_real: { p10: number; p50: number; p90: number };
    label: string;
  };
  goal?: {
    target_nominal: number;
    target_real: number;
    required_monthly: number;
    value_at_goal_no_new_saving: number;
    funded_ratio_no_new_saving: number | null;
    shortfall_no_new_saving: number;
  };
  warnings: string[];
  methodology?: string;
}

export const DEFAULT_GOAL_INPUTS = {
  current_age: 35,
  retire_age: 65,
  end_age: 95,
  current_savings: 50000,
  annual_contribution: 12000,
  contribution_growth: 0.02,
  withdrawal_rate: 0.04,
  expected_return: 0.06,
  volatility: 0.15,
  inflation: 0.025,
  goal_amount: 1000000,
  goal_years: 20,
  mc_trials: 2000,
  mc_seed: 42,
} as const;

export type GoalInputKey = keyof typeof DEFAULT_GOAL_INPUTS;

export const GOAL_INPUT_LABELS: Record<GoalInputKey, string> = {
  current_age: "Current age",
  retire_age: "Retirement age",
  end_age: "Plan to age",
  current_savings: "Current savings",
  annual_contribution: "Annual contribution",
  contribution_growth: "Contribution growth",
  withdrawal_rate: "Withdrawal rate",
  expected_return: "Expected return",
  volatility: "Volatility",
  inflation: "Inflation",
  goal_amount: "Goal (today's money)",
  goal_years: "Years to goal",
  mc_trials: "Simulation trials",
  mc_seed: "Random seed",
};

/** Parse a committed text field. Returns null when the text is not a finite number. */
export function parseGoalNumber(text: string): number | null {
  const trimmed = text.replace(/,/g, "").trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

/** Percentile fan as three chart series; the year axis is calendar years from `startYear`. */
export function fanSeries(bands: GoalBand[] | undefined, startYear: number): TsSeries[] {
  if (!bands || bands.length === 0) return [];
  const point = (year: number, v: number | null): TsPoint => ({
    t: Date.UTC(startYear + year, 0, 1),
    v: typeof v === "number" && Number.isFinite(v) ? v : null,
  });
  return [
    {
      id: "p90",
      label: "90th percentile",
      points: bands.map((b) => point(b.year, b.p90)),
      kind: "line",
      dashed: true,
    },
    {
      id: "p50",
      label: "Median",
      points: bands.map((b) => point(b.year, b.p50)),
      kind: "line",
      width: 2,
    },
    {
      id: "p10",
      label: "10th percentile",
      points: bands.map((b) => point(b.year, b.p10)),
      kind: "line",
      dashed: true,
    },
  ];
}

/** Deterministic balance path (one point per year) as a single series. */
export function pathSeries(
  path: number[] | undefined,
  startYear: number,
  id: string,
  label: string,
): TsSeries[] {
  if (!path || path.length === 0) return [];
  return [
    {
      id,
      label,
      kind: "line",
      points: path.map((v, year) => ({
        t: Date.UTC(startYear + year, 0, 1),
        v: Number.isFinite(v) ? v : null,
      })),
    },
  ];
}
