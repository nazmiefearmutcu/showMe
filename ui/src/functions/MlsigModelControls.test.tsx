/**
 * MLSIG model library controls (quant-ml-model-library-selection, wave 5 finish).
 * Defaults match the backend; each control maps to the request field the backend reads.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MLSIG_MODEL_OPTIONS,
  MlsigModelControls,
  mlsigModelParams,
  type MlsigModelOptions,
} from "./MlsigModelControls";

afterEach(() => cleanup());

describe("mlsigModelParams", () => {
  it("defaults send the same request as the backend defaults (auto zoo, log-loss, no tuning)", () => {
    expect(mlsigModelParams(DEFAULT_MLSIG_MODEL_OPTIONS)).toEqual({
      model_family: "auto",
      selection_rule: "oos_logloss",
      tune: false,
      search_mode: "grid",
    });
  });

  it("random tuning sends tune=true with random search", () => {
    const opts: MlsigModelOptions = { family: "ridge", rule: "oos_sharpe", tune: "random" };
    expect(mlsigModelParams(opts)).toEqual({
      model_family: "ridge",
      selection_rule: "oos_sharpe",
      tune: true,
      search_mode: "random",
    });
  });

  it("grid tuning sends tune=true with grid search", () => {
    expect(
      mlsigModelParams({ family: "auto", rule: "oos_logloss", tune: "grid" }),
    ).toMatchObject({
      tune: true,
      search_mode: "grid",
    });
  });
});

describe("MlsigModelControls", () => {
  it("offers the model families, the selection rules and the tuning modes", () => {
    render(<MlsigModelControls options={DEFAULT_MLSIG_MODEL_OPTIONS} onChange={vi.fn()} />);
    const select = screen.getByLabelText("Model") as HTMLSelectElement;
    expect(select.value).toBe("auto");
    expect(Array.from(select.options).map((o) => o.value)).toEqual(
      expect.arrayContaining([
        "auto",
        "ensemble",
        "logistic",
        "ridge",
        "lasso",
        "knn",
        "random_forest",
        "lightgbm",
      ]),
    );
    expect(screen.getByRole("button", { name: "Log-loss" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sharpe" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Random" })).toBeTruthy();
  });

  it("reports each change as a whole new option set", () => {
    const onChange = vi.fn();
    render(
      <MlsigModelControls options={DEFAULT_MLSIG_MODEL_OPTIONS} onChange={onChange} />,
    );
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "random_forest" },
    });
    expect(onChange).toHaveBeenLastCalledWith({
      family: "random_forest",
      rule: "oos_logloss",
      tune: "off",
    });
    fireEvent.click(screen.getByRole("button", { name: "Sharpe" }));
    expect(onChange).toHaveBeenLastCalledWith({
      family: "auto",
      rule: "oos_sharpe",
      tune: "off",
    });
    fireEvent.click(screen.getByRole("button", { name: "Grid" }));
    expect(onChange).toHaveBeenLastCalledWith({
      family: "auto",
      rule: "oos_logloss",
      tune: "grid",
    });
  });
});
