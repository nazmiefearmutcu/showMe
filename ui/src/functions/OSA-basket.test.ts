/**
 * OSA basket planning: OCC symbols, all-or-nothing resolution with the
 * failing leg named, and sell-first ordering.
 */
import { describe, expect, it } from "vitest";
import {
  legResolutionProblem,
  occSymbol,
  planOptionBasket,
  type BasketLegInput,
} from "./OSA-basket";

const TODAY = new Date("2026-11-29T12:00:00Z");

function leg(over: Partial<BasketLegInput> = {}): BasketLegInput {
  return {
    underlying: "AAPL",
    expiry: "2026-12-18",
    strike: 190,
    type: "CALL",
    qty: 1,
    ...over,
  };
}

describe("occSymbol", () => {
  it("builds the OCC layout: padded root, YYMMDD, C/P, strike x1000 in 8 digits", () => {
    expect(occSymbol("AAPL", "2026-12-18", "CALL", 190)).toBe("AAPL  261218C00190000");
    expect(occSymbol("spy", "2027-01-15", "PUT", 512.5)).toBe("SPY   270115P00512500");
  });

  it("rejects an invalid root, a non-date expiry, a bad type and an unrepresentable strike", () => {
    expect(occSymbol("", "2026-12-18", "CALL", 190)).toBeNull();
    expect(occSymbol("TOOLONGX", "2026-12-18", "CALL", 190)).toBeNull();
    expect(occSymbol("AAPL", "2026-02-30", "CALL", 190)).toBeNull();
    expect(occSymbol("AAPL", "2026-12-18", null, 190)).toBeNull();
    expect(occSymbol("AAPL", "2026-12-18", "CALL", 0)).toBeNull();
    expect(occSymbol("AAPL", "2026-12-18", "CALL", 190.0005)).toBeNull();
  });
});

describe("legResolutionProblem", () => {
  it("passes a fully specified leg", () => {
    expect(legResolutionProblem(leg(), TODAY)).toBeNull();
  });

  it("names the missing piece instead of guessing it", () => {
    expect(legResolutionProblem(leg({ expiry: null }), TODAY)).toBe("expiry is not set");
    expect(legResolutionProblem(leg({ strike: null }), TODAY)).toMatch(/strike/);
    expect(legResolutionProblem(leg({ underlying: null }), TODAY)).toMatch(/underlying/);
    expect(legResolutionProblem(leg({ type: null }), TODAY)).toMatch(/CALL or PUT/);
  });

  it("refuses an expired expiry and a zero or fractional quantity", () => {
    expect(legResolutionProblem(leg({ expiry: "2026-11-01" }), TODAY)).toBe(
      "expiry is already past",
    );
    expect(legResolutionProblem(leg({ qty: 0 }), TODAY)).toMatch(/non-zero/);
    expect(legResolutionProblem(leg({ qty: 1.5 }), TODAY)).toMatch(/whole number/);
  });
});

describe("planOptionBasket", () => {
  it("orders sells first, keeps the entry order within each side, and maps sides to buy/sell", () => {
    const plan = planOptionBasket(
      [
        leg({ strike: 200, qty: 1 }), // index 0: buy the hedge
        leg({ strike: 190, qty: -1 }), // index 1: sell the short
        leg({ strike: 210, qty: -2 }), // index 2: sell
      ],
      TODAY,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.legs.map((l) => [l.index, l.side, l.quantity])).toEqual([
      [1, "sell", 1],
      [2, "sell", 2],
      [0, "buy", 1],
    ]);
    expect(plan.legs[0].symbol).toBe("AAPL  261218C00190000");
  });

  it("refuses the whole basket when any leg fails, naming every failing leg", () => {
    const plan = planOptionBasket(
      [leg(), leg({ expiry: null }), leg({ strike: null, qty: -1 })],
      TODAY,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.failures.map((f) => f.index)).toEqual([1, 2]);
    expect(plan.failures[0].reason).toBe("expiry is not set");
  });

  it("refuses an empty strategy rather than sending nothing", () => {
    const plan = planOptionBasket([], TODAY);
    expect(plan.ok).toBe(false);
  });
});
