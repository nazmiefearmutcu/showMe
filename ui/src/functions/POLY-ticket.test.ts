/**
 * POLY-ticket: pure validation and cost maths for the prediction-market order preview.
 * No network, no account. Every figure below is worked out by hand in the test.
 */
import { describe, expect, it } from "vitest";
import {
  buildTicketPayload,
  expectedValue,
  immediatePrice,
  maxGain,
  maxLoss,
  orderNotional,
  parseTicketNumber,
  snapToTick,
  validatePrice,
  validateSize,
} from "./POLY-ticket";

describe("validatePrice", () => {
  it("accepts a price on the tick grid strictly inside (0, 1)", () => {
    expect(validatePrice(0.62, 0.01)).toEqual({ ok: true, message: null });
    expect(validatePrice(0.624, 0.001)).toEqual({ ok: true, message: null });
  });

  it("rejects 0 and 1 and anything outside the unit interval", () => {
    expect(validatePrice(0, 0.01).ok).toBe(false);
    expect(validatePrice(1, 0.01).ok).toBe(false);
    expect(validatePrice(1.2, 0.01).ok).toBe(false);
    expect(validatePrice(-0.1, 0.01).ok).toBe(false);
  });

  it("rejects a price that is not a multiple of the tick", () => {
    const check = validatePrice(0.625, 0.01);
    expect(check.ok).toBe(false);
    expect(check.message).toContain("multiple of the tick size 0.01");
  });

  it("blocks validation when the tick size is unknown instead of assuming one", () => {
    const check = validatePrice(0.62, null);
    expect(check.ok).toBe(false);
    expect(check.message).toContain("Tick size is not available");
  });

  it("reports a missing or non-numeric price without a zero default", () => {
    expect(validatePrice(null, 0.01).ok).toBe(false);
    expect(validatePrice(Number.NaN, 0.01).ok).toBe(false);
  });
});

describe("validateSize", () => {
  it("requires a positive number of shares", () => {
    expect(validateSize(null, 5).ok).toBe(false);
    expect(validateSize(0, null).ok).toBe(false);
    expect(validateSize(-3, null).ok).toBe(false);
  });

  it("enforces the market minimum when one is published", () => {
    expect(validateSize(4, 5).ok).toBe(false);
    expect(validateSize(5, 5)).toEqual({ ok: true, message: null });
    expect(validateSize(4, 5).message).toBe(
      "Minimum order size for this market is 5 shares.",
    );
  });

  it("only checks positivity when the minimum is not published", () => {
    expect(validateSize(0.5, null).ok).toBe(true);
  });
});

describe("cost, proceeds and max loss", () => {
  it("BUY 100 at 0.62: cost 62, max loss 62, max gain 38", () => {
    expect(orderNotional(0.62, 100)).toBeCloseTo(62, 10);
    expect(maxLoss("BUY", 0.62, 100)).toBeCloseTo(62, 10);
    expect(maxGain("BUY", 0.62, 100)).toBeCloseTo(38, 10);
  });

  it("SELL 100 at 0.62: proceeds 62, max loss 38, max gain 62", () => {
    expect(orderNotional(0.62, 100)).toBeCloseTo(62, 10);
    expect(maxLoss("SELL", 0.62, 100)).toBeCloseTo(38, 10);
    expect(maxGain("SELL", 0.62, 100)).toBeCloseTo(62, 10);
  });

  it("returns null for missing inputs instead of zero", () => {
    expect(orderNotional(null, 100)).toBeNull();
    expect(maxLoss("BUY", 0.5, null)).toBeNull();
    expect(maxGain("SELL", 0.5, 0)).toBeNull();
  });
});

describe("expected value from a probability", () => {
  it("BUY 100 at 0.62 with a 0.60 fair probability loses 2", () => {
    expect(expectedValue("BUY", 0.62, 100, 0.6)).toBeCloseTo(-2, 10);
  });

  it("SELL 100 at 0.62 with a 0.60 fair probability gains 2", () => {
    expect(expectedValue("SELL", 0.62, 100, 0.6)).toBeCloseTo(2, 10);
  });

  it("is a gap when no probability is known (no mid in the book)", () => {
    expect(expectedValue("BUY", 0.62, 100, null)).toBeNull();
    expect(expectedValue("BUY", 0.62, 100, 1.4)).toBeNull();
  });
});

describe("book helpers", () => {
  it("picks the fill price: best ask for BUY, best bid for SELL", () => {
    const book = { best_bid: 0.6, best_ask: 0.64 };
    expect(immediatePrice("BUY", book)).toBe(0.64);
    expect(immediatePrice("SELL", book)).toBe(0.6);
    expect(immediatePrice("BUY", { best_bid: null, best_ask: null })).toBeNull();
  });

  it("snaps a mid to the nearest tick", () => {
    expect(snapToTick(0.625, 0.01)).toBe(0.63);
    expect(snapToTick(0.6234, 0.001)).toBe(0.623);
  });

  it("keeps enough decimals for a tick that is not a power of ten", () => {
    // 0.625 is on the 0.005 grid; two decimals would print 0.63, which is off the grid.
    expect(snapToTick(0.6234, 0.005)).toBe(0.625);
  });
});

describe("payload and parsing", () => {
  it("builds the exact payload and marks it as not submitted", () => {
    const payload = buildTicketPayload({
      slug: "fed-cut",
      conditionId: "0xabc",
      outcome: "Yes",
      tokenId: "111",
      side: "BUY",
      price: 0.62,
      size: 10,
      orderType: "GTC",
      tick: 0.01,
    });
    expect(payload).toMatchObject({
      venue: "polymarket",
      market_slug: "fed-cut",
      condition_id: "0xabc",
      outcome: "Yes",
      token_id: "111",
      side: "BUY",
      price: 0.62,
      size: 10,
      order_type: "GTC",
      tick_size: 0.01,
      submitted: false,
    });
    expect(payload.notional_usd).toBeCloseTo(6.2, 10);
  });

  it("parses typed numbers and treats blank or junk as null", () => {
    expect(parseTicketNumber("0,62")).toBe(0.62);
    expect(parseTicketNumber("  ")).toBeNull();
    expect(parseTicketNumber("abc")).toBeNull();
  });
});
