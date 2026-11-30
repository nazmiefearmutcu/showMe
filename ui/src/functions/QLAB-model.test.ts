import { describe, expect, it } from "vitest";
import {
  CFA_NOTES,
  DEFAULT_QLAB_FORM,
  LABEL_METHODS,
  LABEL_METHODS_WITH_SIGMA,
  buildQlabParams,
  fmtAge,
  fmtInterval,
  fmtScore,
  fmtBps,
  fmtNum,
  fmtPValue,
  fmtPct,
  holdingsMatrix,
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

  it("sends the index constituents choice with the rotation params", () => {
    const params = buildQlabParams("topk", { ...DEFAULT_QLAB_FORM, index: "SPX", universeSize: 20 });
    expect(params).toMatchObject({ mode: "topk", index: "SPX", universe_size: 20 });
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

describe("label methods with sigma thresholds (quant01)", () => {
  it("lists all five label families in display order", () => {
    expect(LABEL_METHODS).toEqual([
      "triple_barrier",
      "fixed_horizon",
      "trend_scanning",
      "mean_reversion",
      "bollinger",
    ]);
  });

  it("sends k_sigma only for the mean-reversion and Bollinger families", () => {
    expect(LABEL_METHODS_WITH_SIGMA).toEqual(["mean_reversion", "bollinger"]);
    const meanRev = buildQlabParams("labels", {
      ...DEFAULT_QLAB_FORM,
      symbol: "AAPL",
      labelMethod: "mean_reversion",
      horizon: 15,
      kSigma: 1.5,
    });
    expect(meanRev).toEqual({
      mode: "labels",
      symbol: "AAPL",
      label_method: "mean_reversion",
      horizon: 15,
      k_sigma: 1.5,
    });
    const band = buildQlabParams("labels", { ...DEFAULT_QLAB_FORM, labelMethod: "bollinger" });
    expect(band.k_sigma).toBe(DEFAULT_QLAB_FORM.kSigma);
    const fixed = buildQlabParams("labels", { ...DEFAULT_QLAB_FORM, labelMethod: "fixed_horizon" });
    expect("k_sigma" in fixed).toBe(false);
  });
});

describe("holdingsMatrix", () => {
  it("returns an empty matrix when there are no rebalance snapshots", () => {
    expect(holdingsMatrix(undefined)).toEqual({ symbols: [], dates: [], values: [] });
    expect(holdingsMatrix([])).toEqual({ symbols: [], dates: [], values: [] });
  });

  it("gives each held name an equal weight and a real zero when it is not held", () => {
    const m = holdingsMatrix([
      { date: "2024-01-01", holdings: ["AAA", "BBB"] },
      { date: "2024-01-08", holdings: ["AAA", "CCC"] },
    ]);
    expect(m.dates).toEqual(["2024-01-01", "2024-01-08"]);
    const row = (sym: string) => m.values[m.symbols.indexOf(sym)];
    expect(row("AAA")).toEqual([0.5, 0.5]);
    expect(row("BBB")).toEqual([0.5, 0]);
    expect(row("CCC")).toEqual([0, 0.5]);
  });

  it("orders the rows by how often each name was held, then by name", () => {
    const m = holdingsMatrix([
      { date: "d1", holdings: ["ZZZ", "AAA"] },
      { date: "d2", holdings: ["AAA", "MMM"] },
      { date: "d3", holdings: ["AAA", "ZZZ"] },
    ]);
    expect(m.symbols).toEqual(["AAA", "ZZZ", "MMM"]);
  });

  it("keeps a rebalance with no holdings as a gap, never as zero", () => {
    const m = holdingsMatrix([
      { date: "d1", holdings: ["AAA"] },
      { date: "d2", holdings: [] },
    ]);
    expect(m.values[0]).toEqual([1, null]);
  });
});

describe("QLAB signals formatting", () => {
  it("shows a dash for a missing score and a signed value otherwise", () => {
    expect(fmtScore(null)).toBe("—");
    expect(fmtScore(0.4217)).toBe("+0.422");
    expect(fmtScore(-0.1)).toBe("-0.100");
  });

  it("formats a hit-rate interval and dashes an incomplete one", () => {
    expect(fmtInterval([0.41, 0.68])).toBe("[41.0%, 68.0%]");
    expect(fmtInterval([null, 0.6])).toBe("—");
    expect(fmtInterval(null)).toBe("—");
  });

  it("formats bar age in days and hours", () => {
    expect(fmtAge(900000)).toBe("10d 10h");
    expect(fmtAge(7200)).toBe("2h");
    expect(fmtAge(null)).toBe("—");
  });

  it("builds the signals request from the universe, index and label horizon", () => {
    const params = buildQlabParams("signals", {
      ...DEFAULT_QLAB_FORM,
      universe: "AAPL, MSFT",
      signalHorizon: 5,
    });
    expect(params).toEqual({
      mode: "signals",
      universe: "AAPL, MSFT",
      index: "none",
      universe_size: 15,
      signal_horizon: 5,
    });
  });

  it("sends the chosen index constituents for ranked signals", () => {
    const params = buildQlabParams("signals", { ...DEFAULT_QLAB_FORM, index: "SPX", universeSize: 10 });
    expect(params).toMatchObject({ mode: "signals", index: "SPX", universe_size: 10 });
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
