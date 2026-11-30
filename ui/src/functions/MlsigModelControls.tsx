/**
 * Model library controls for ML Signals (MLSIG): which model family runs, how the winner is
 * selected, and whether the family's knob is tuned on the first training block.
 *
 * The defaults match the backend defaults (auto zoo, selection by OOS log-loss, no tuning), so a
 * pane that never touches these controls sends the same request the routed run sends.
 */
import { useId } from "react";
import { SegmentedControl } from "./function-controls";

export const MLSIG_FAMILY_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "ensemble", label: "Ensemble" },
  { value: "logistic", label: "Logistic" },
  { value: "ridge", label: "Ridge" },
  { value: "lasso", label: "Lasso" },
  { value: "knn", label: "kNN" },
  { value: "random_forest", label: "Forest" },
  { value: "lightgbm", label: "Boosting" },
] as const;

export type MlsigFamily = (typeof MLSIG_FAMILY_OPTIONS)[number]["value"];
export type MlsigRule = "oos_logloss" | "oos_sharpe";
export type MlsigTune = "off" | "grid" | "random";

export interface MlsigModelOptions {
  family: MlsigFamily;
  rule: MlsigRule;
  tune: MlsigTune;
}

export const DEFAULT_MLSIG_MODEL_OPTIONS: MlsigModelOptions = {
  family: "auto",
  rule: "oos_logloss",
  tune: "off",
};

/** Request fields for the backend. Tuning off sends tune=false and keeps the grid mode inert. */
export function mlsigModelParams(options: MlsigModelOptions): Record<string, unknown> {
  return {
    model_family: options.family,
    selection_rule: options.rule,
    tune: options.tune !== "off",
    search_mode: options.tune === "random" ? "random" : "grid",
  };
}

export function MlsigModelControls({
  options,
  onChange,
}: {
  options: MlsigModelOptions;
  onChange: (next: MlsigModelOptions) => void;
}) {
  const id = useId();
  const familyId = `${id}-family`;
  return (
    <>
      <label className="portfolio-control-field" htmlFor={familyId}>
        <span>Model</span>
        <select
          id={familyId}
          value={options.family}
          onChange={(e) => onChange({ ...options, family: e.target.value as MlsigFamily })}
        >
          {MLSIG_FAMILY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>
      <SegmentedControl<MlsigRule>
        label="RANK BY"
        title="Selection rule for the winner"
        value={options.rule}
        options={[
          { value: "oos_logloss", label: "Log-loss" },
          { value: "oos_sharpe", label: "Sharpe" },
        ]}
        onChange={(rule) => onChange({ ...options, rule })}
      />
      <SegmentedControl<MlsigTune>
        label="TUNE"
        title="Tune the model's knob on the first training block"
        value={options.tune}
        options={[
          { value: "off", label: "Off" },
          { value: "grid", label: "Grid" },
          { value: "random", label: "Random" },
        ]}
        onChange={(tune) => onChange({ ...options, tune })}
      />
    </>
  );
}
