/**
 * MLSIG label line and class-balance warning (quant-ml-label-generators, wave 5).
 * The label and its purge length come from the run; a class under 10 percent shows a warning.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MlsigCandidatesPanel, type MlsigCandidatesPayload } from "./MlsigCandidates";

const CANDIDATE = {
  model: "ridge",
  backend: "ridge_numpy",
  status: "ok",
  oos_logloss: 0.69,
  oos_accuracy: 0.52,
  train_logloss: 0.68,
  train_accuracy: 0.55,
  oos_samples: 120,
  selected: true,
  rank: 1,
};

function payload(extra: Partial<MlsigCandidatesPayload>): MlsigCandidatesPayload {
  return { candidates: [CANDIDATE], ...extra };
}

describe("MLSIG label and class balance", () => {
  it("names the label, its purge length and the class balance", () => {
    render(
      <MlsigCandidatesPanel
        payload={payload({
          label: { label_type: "fixed_horizon", purge_bars: 10 },
          class_balance: { up_share: 0.48, warning: null },
        })}
      />,
    );
    const line = screen.getByTestId("mlsig-label-line");
    expect(line.textContent).toContain("Label: fixed horizon");
    expect(line.textContent).toContain("purge 10 bars");
    expect(line.textContent).toContain("48.0% up, 52.0% not up");
    expect(screen.queryByTestId("mlsig-class-warning")).toBeNull();
  });

  it("warns when a class is under the threshold", () => {
    render(
      <MlsigCandidatesPanel
        payload={payload({
          label: { label_type: "bollinger", purge_bars: 20 },
          class_balance: {
            up_share: 0.04,
            warning: "Class imbalance: the up class is 4.0% of labelled rows (under 10%).",
          },
        })}
      />,
    );
    expect(screen.getByTestId("mlsig-class-warning").textContent).toContain(
      "Class imbalance",
    );
  });

  it("shows the balance as unavailable rather than zero when it is missing", () => {
    render(
      <MlsigCandidatesPanel
        payload={payload({ label: { label_type: "binary_updown", purge_bars: 1 } })}
      />,
    );
    expect(screen.getByTestId("mlsig-label-line").textContent).toContain(
      "class balance unavailable",
    );
  });

  it("shows the label generator's all-class balance warning, including the neutral class", () => {
    render(
      <MlsigCandidatesPanel
        payload={payload({
          label: {
            label_type: "mean_reversion",
            purge_bars: 5,
            label_warnings: [
              "smallest class is 6.2% of labels (under 10%): class 0 has 31 of 500 labels",
            ],
          },
          class_balance: { up_share: 0.5, warning: null },
        })}
      />,
    );
    const warning = screen.getByTestId("mlsig-label-warning");
    expect(warning.textContent).toContain("Label balance: smallest class is 6.2% of labels (under 10%)");
    expect(screen.queryByTestId("mlsig-class-warning")).toBeNull();
  });

  it("shows no label warning when the generator reported none", () => {
    render(
      <MlsigCandidatesPanel
        payload={payload({
          label: { label_type: "fixed_horizon", purge_bars: 10, label_warnings: [] },
          class_balance: { up_share: 0.48, warning: null },
        })}
      />,
    );
    expect(screen.queryByTestId("mlsig-label-warning")).toBeNull();
  });
});
