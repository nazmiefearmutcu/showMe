/**
 * Signal-mode templates for the STRA rule builder.
 *
 * Each mode is a plain rule set the user edits afterwards: the rule builder
 * stays the source of truth. The shapes mirror the backend templates in
 * backend/showme/strategies/presets.py (same aliases, same default periods),
 * so a template saved from the editor validates against the same catalogue.
 */
import type { IndicatorRef, Rule } from "./strategy-store";

export const SIGNAL_MODES = [
  "custom",
  "crossover",
  "threshold",
  "breakout",
  "mean_reversion",
] as const;
export type SignalMode = (typeof SIGNAL_MODES)[number];

export const SIGNAL_MODE_LABELS: Record<SignalMode, string> = {
  custom: "custom",
  crossover: "crossover",
  threshold: "threshold",
  breakout: "breakout",
  mean_reversion: "mean reversion",
};

export interface SignalTemplate {
  indicators: IndicatorRef[];
  entry_rules: Rule[];
  exit_rules: Rule[];
  entry_logic: "all" | "any";
  exit_logic: "all" | "any";
}

/** Returns the template for one signal mode. "custom" has no template and returns null. */
export function signalTemplate(mode: SignalMode): SignalTemplate | null {
  switch (mode) {
    case "crossover":
      return {
        indicators: [
          { alias: "fast_ma", id: "sma", params: { period: 10 } },
          { alias: "slow_ma", id: "sma", params: { period: 30 } },
        ],
        entry_rules: [{ kind: "crosses_above", left: "fast_ma", right: "slow_ma" }],
        exit_rules: [{ kind: "crosses_below", left: "fast_ma", right: "slow_ma" }],
        entry_logic: "all",
        exit_logic: "any",
      };
    case "threshold":
      return {
        indicators: [{ alias: "rsi_v", id: "rsi", params: { period: 14 } }],
        entry_rules: [{ kind: "crosses_above", left: "rsi_v", right: "literal:30" }],
        exit_rules: [{ kind: "crosses_above", left: "rsi_v", right: "literal:70" }],
        entry_logic: "all",
        exit_logic: "any",
      };
    case "breakout":
      return {
        indicators: bollingerRefs(),
        entry_rules: [{ kind: "crosses_above", left: "close", right: "bb_upper" }],
        exit_rules: [{ kind: "crosses_below", left: "close", right: "bb_mid" }],
        entry_logic: "all",
        exit_logic: "any",
      };
    case "mean_reversion":
      return {
        indicators: bollingerRefs(),
        entry_rules: [{ kind: "less_than", left: "close", right: "bb_lower" }],
        exit_rules: [{ kind: "greater_than", left: "close", right: "bb_mid" }],
        entry_logic: "all",
        exit_logic: "any",
      };
    case "custom":
      return null;
  }
}

function bollingerRefs(): IndicatorRef[] {
  return [
    { alias: "bb_upper", id: "bollinger_upper", params: { period: 20, num_std: 2 } },
    { alias: "bb_lower", id: "bollinger_lower", params: { period: 20, num_std: 2 } },
    { alias: "bb_mid", id: "bollinger_bands", params: { period: 20 } },
  ];
}
