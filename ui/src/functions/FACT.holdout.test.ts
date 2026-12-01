/**
 * FACM untouched holdout labels (quant-deep-agent-factor-mining, wave 6).
 *
 * The pane names the holdout window the model never sees, and labels each holdout gate in plain words
 * so a rejected candidate says which gate it failed on the holdout, not on the development folds.
 */
import { describe, expect, it } from "vitest";
import { describeFailedGates, describeHoldout } from "./FACT";

describe("describeHoldout", () => {
  it("states the window, folds, purge and that the model never sees it", () => {
    const text = describeHoldout({
      start: "2025-08-14",
      end: "2026-11-26",
      folds: 4,
      purge_days: 21,
      samples: 16,
      feedback_sees_holdout: false,
    });
    expect(text).toBe(
      "2025-08-14 to 2026-11-26, 4 purged folds, 21-day purge; never shown to the model",
    );
  });

  it("returns a dash when no run reported a holdout, never an invented window", () => {
    expect(describeHoldout(null)).toBe("—");
    expect(describeHoldout(undefined)).toBe("—");
    expect(describeHoldout({ folds: 4 })).toBe("—");
  });
});

describe("describeFailedGates holdout labels", () => {
  it("names each holdout gate as a holdout failure", () => {
    expect(describeFailedGates(["holdout_null_baseline"])).toBe(
      "holdout: does not beat the shuffled-date null",
    );
    expect(describeFailedGates(["holdout_sample_size", "holdout_train_oos_sign"])).toBe(
      "holdout: too few dates; holdout: train and holdout IC differ in sign",
    );
  });

  it("keeps the development labels unchanged", () => {
    expect(describeFailedGates(["null_baseline"])).toBe(
      "does not beat the shuffled-date null",
    );
  });
});
