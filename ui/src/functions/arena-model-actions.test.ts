/**
 * ARENA view-model for the action schema and the funding summary: a hold, a buy
 * with a stop, and a funding gap are each named, and nothing is shown as zero.
 */
import { describe, expect, it } from "vitest";
import { fmtActions, fundingNote, type ArenaFunding } from "./arena-model";

describe("fmtActions", () => {
  it("lists each symbol's validated action with its size and stop", () => {
    expect(
      fmtActions({
        "BTC-USD": { action: "buy", size: 0.5, stop: 60000 },
        "ETH-USD": { action: "sell", size: 0.25, stop: null },
        "SOL-USD": { action: "hold", size: null, stop: null },
      }),
    ).toBe("BTC-USD buy 0.50 stop 60,000.00, ETH-USD sell 0.25, SOL-USD hold");
  });

  it("returns an empty string for the legacy targets form, which has no actions", () => {
    expect(fmtActions(undefined)).toBe("");
    expect(fmtActions({})).toBe("");
  });

  it("shows a missing size as a dash rather than zero", () => {
    expect(fmtActions({ "BTC-USD": { action: "buy", size: null, stop: null } })).toBe(
      "BTC-USD buy —",
    );
  });
});

const SOURCE = "Binance USDT perpetual funding history (public, keyless)";

function funding(patch: Partial<ArenaFunding>): ArenaFunding {
  return { source: SOURCE, last_round: null, gaps: [], gap_count: 0, ...patch };
}

describe("fundingNote", () => {
  it("is null before any funding status exists", () => {
    expect(fundingNote(undefined)).toBeNull();
    expect(fundingNote(funding({}))).toBeNull();
  });

  it("counts the events charged in the last round", () => {
    expect(fundingNote(funding({ last_round: { status: "ok", events_charged: 3 } }))).toBe(
      `Funding charged on 3 events this round. Source: ${SOURCE}.`,
    );
    expect(
      fundingNote(funding({ last_round: { status: "ok", events_charged: 1 } })),
    ).toContain("on 1 event this round");
  });

  it("names a gap and says the interval was not charged", () => {
    const note = fundingNote(
      funding({
        last_round: { status: "gap", reason: "funding endpoint returned HTTP 500" },
        gap_count: 2,
      }),
    );
    expect(note).toContain(
      "Funding history unavailable this round; that interval is not charged",
    );
    expect(note).toContain("2 intervals not charged");
  });

  it("names a missing funding source", () => {
    expect(
      fundingNote(
        funding({ last_round: { status: "not_configured", reason: "no source" } }),
      ),
    ).toBe(`No funding source is configured: no source. Source: ${SOURCE}.`);
  });
});
