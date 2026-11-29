import { describe, expect, it } from "vitest";
import {
  CFA_NOTES,
  DEFAULT_QLAB_FORM,
  buildQlabParams,
  fmtBps,
  fmtNum,
  fmtPValue,
  fmtPct,
  isComputed,
  labelName,
  statusText,
} from "./QLAB-model";

describe("QLAB-model formatting never invents numbers", () => {
  it("renders null and non-finite values as a dash", () => {
    expect(fmtNum(null)).toBe("—");
    expect(fmtNum(Number.NaN)).toBe("—");
    expect(fmtPct(undefined)).toBe("—");
    expect(fmtBps(null)).toBe("—");
    expect(fmtPValue(null)).toBe("—");
  });

  it("formats finite values with the requested precision", () => {
    expect(fmtNum(1.23456, 2)).toBe("1.23");
    expect(fmtPct(0.1234, 1)).toBe("12.3%");
    expect(fmtBps(4.5)).toBe("4.5 bps");
    expect(fmtPValue(0.00001)).toBe("< 0.0001");
    expect(fmtPValue(0.0512)).toBe("0.0512");
  });
});

describe("statusText", () => {
  it("names provider and depth states instead of showing zero", () => {
    expect(statusText("provider_unavailable")).toMatch(/nothing computed/i);
    expect(statusText("exceeds_displayed_depth")).toMatch(/only the filled part/i);
    expect(statusText("no_depth")).toMatch(/no displayed depth/i);
  });

  it("shows unknown states verbatim rather than as success", () => {
    expect(statusText("weird_state")).toBe("weird state");
    expect(statusText(undefined)).toBe("Unknown state");
    expect(isComputed("weird_state")).toBe(false);
    expect(isComputed("ok")).toBe(true);
    expect(isComputed("full")).toBe(true);
  });
});

describe("buildQlabParams", () => {
  it("sends only the keys each tool reads and upper-cases symbols", () => {
    const form = { ...DEFAULT_QLAB_FORM, symbol: " btcusdt " };
    expect(buildQlabParams("book", form)).toEqual({
      mode: "book",
      symbol: "BTCUSDT",
      side: "buy",
      size: 1,
    });
    expect(buildQlabParams("labels", form)).toEqual({
      mode: "labels",
      symbol: "BTCUSDT",
      label_method: "triple_barrier",
      horizon: 10,
    });
  });

  it("builds rotation params from the form", () => {
    const params = buildQlabParams("topk", {
      ...DEFAULT_QLAB_FORM,
      universe: "AAA,BBB",
      k: 3,
      nDrop: 1,
      rebalanceEvery: 4,
    });
    expect(params).toMatchObject({
      mode: "topk",
      universe: "AAA,BBB",
      k: 3,
      n_drop: 1,
      rebalance_every: 4,
    });
  });

  it("builds quote params with the model inputs", () => {
    expect(buildQlabParams("avs", DEFAULT_QLAB_FORM)).toMatchObject({
      mode: "avs",
      mid: 100,
      inventory: 0,
      gamma: 0.1,
      time_left: 1,
    });
  });
});

describe("labelName", () => {
  it("names the three label classes", () => {
    expect(labelName("1")).toBe("Up (+1)");
    expect(labelName("-1")).toBe("Down (-1)");
    expect(labelName("0")).toBe("Flat (0)");
  });
});

describe("QLAB toxicity and CFA params", () => {
  it("sends the toxicity inputs and the bootstrap statistic and data checks", () => {
    expect(
      buildQlabParams("toxicity", { ...DEFAULT_QLAB_FORM, symbol: " btcusdt ", tradeLimit: 500, periods: 10, buckets: 15 }),
    ).toEqual({ mode: "toxicity", symbol: "BTCUSDT", trade_limit: 500, periods: 10, buckets: 15 });
    expect(buildQlabParams("cfa", { ...DEFAULT_QLAB_FORM, analysis: "bootstrap", statistic: "median" })).toMatchObject({
      mode: "cfa",
      analysis: "bootstrap",
      statistic: "median",
    });
    expect(buildQlabParams("cfa", { ...DEFAULT_QLAB_FORM, analysis: "data_validation", minN: 50 })).toMatchObject({
      analysis: "data_validation",
      min_n: 50,
    });
  });

  it("documents every CFA analysis the form offers", () => {
    for (const key of ["trend", "bootstrap", "t_test", "permutation", "data_validation", "sample_size"]) {
      expect(CFA_NOTES[key]?.nullHypothesis).toBeTruthy();
      expect(CFA_NOTES[key]?.reading).toBeTruthy();
    }
  });
});
