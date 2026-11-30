/**
 * ARENA view-model helpers added for the finish pass: gap-aware trend series,
 * stop and token formatting, and the prompt proof shown next to each decision.
 */
import { describe, expect, it } from "vitest";
import {
  finiteValueCount,
  fmtPromptProof,
  fmtStopExits,
  fmtStops,
  fmtTokens,
  trendWithGaps,
  type ArenaEquitySeries,
} from "./arena-model";

const MIN = 60_000;

describe("trendWithGaps", () => {
  it("returns one value per completed round in order", () => {
    const series: ArenaEquitySeries = {
      agent: "A",
      points: [
        { t: 0, v: 100 },
        { t: 15 * MIN, v: 101 },
        { t: 30 * MIN, v: 99 },
      ],
    };
    expect(trendWithGaps(series, 900)).toEqual([100, 101, 99]);
  });

  it("inserts a null break where the rounds jump by more than 1.5 round lengths", () => {
    const series: ArenaEquitySeries = {
      agent: "A",
      points: [
        { t: 0, v: 100 },
        { t: 15 * MIN, v: 101 },
        // Market unavailable for three rounds: the line must break, not join across them.
        { t: 60 * MIN, v: 104 },
        { t: 75 * MIN, v: 103 },
      ],
    };
    expect(trendWithGaps(series, 900)).toEqual([100, 101, null, 104, 103]);
  });

  it("never turns a missing or non-finite equity into zero", () => {
    const series: ArenaEquitySeries = {
      agent: "A",
      points: [
        { t: 0, v: 100 },
        { t: 15 * MIN, v: Number.NaN },
        { t: 30 * MIN, v: 102 },
      ],
    };
    const values = trendWithGaps(series, 900);
    expect(values).toEqual([100, null, 102]);
    expect(values).not.toContain(0);
  });

  it("is empty when the agent has no series", () => {
    expect(trendWithGaps(undefined, 900)).toEqual([]);
  });
});

describe("finiteValueCount", () => {
  it("counts values and ignores gaps", () => {
    expect(finiteValueCount([1, null, 2, null])).toBe(2);
    expect(finiteValueCount([])).toBe(0);
  });
});

describe("fmtStops and fmtStopExits", () => {
  it("names each stop and its level", () => {
    expect(fmtStops({ "BTC-USD": 60000, "ETH-USD": 2950.5 })).toBe(
      "BTC-USD at 60,000.00, ETH-USD at 2,950.50",
    );
    expect(fmtStops(undefined)).toBe("");
  });

  it("returns null when an agent had no stop exits, never zero", () => {
    expect(fmtStopExits([])).toBeNull();
    expect(fmtStopExits(undefined)).toBeNull();
    expect(fmtStopExits([{ symbol: "BTC-USD", fill_price: 58100 }])).toBe(
      "BTC-USD at 58,100.00",
    );
    expect(fmtStopExits([{ symbol: "BTC-USD", fill_price: null }])).toBe("BTC-USD at —");
  });
});

describe("fmtTokens and fmtPromptProof", () => {
  it("shows reported token use and dashes a missing side", () => {
    expect(fmtTokens({ input_tokens: 1200, output_tokens: 80 })).toBe(
      "1,200 in / 80 out tokens",
    );
    expect(fmtTokens({ input_tokens: 5 })).toBe("5 in / — out tokens");
    expect(fmtTokens({})).toBeNull();
  });

  it("shows the first twelve hash digits and the size of the prompt", () => {
    const sha = "abcdef0123456789".padEnd(64, "0");
    expect(fmtPromptProof({ prompt_sha256: sha, prompt_chars: 4321 })).toBe(
      "prompt sha256 abcdef012345, 4,321 chars",
    );
    expect(fmtPromptProof({})).toBeNull();
  });
});
