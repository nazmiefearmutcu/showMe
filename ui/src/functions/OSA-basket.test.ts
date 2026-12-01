/**
 * OSA basket planning: OCC symbols, all-or-nothing resolution with the
 * failing leg named, and sell-first ordering.
 */
import { describe, expect, it } from "vitest";
import {
  legResolutionProblem,
  occSymbol,
  planOptionBasket,
  planPaperBasket,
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

describe("freeze quantity", () => {
  it("refuses a leg whose quantity exceeds a published freeze quantity", () => {
    expect(legResolutionProblem(leg({ qty: 3, freezeQuantity: 2 }), TODAY)).toBe(
      "quantity 3 exceeds the freeze quantity 2; split the order",
    );
    const plan = planOptionBasket([leg(), leg({ qty: -5, freezeQuantity: 4 })], TODAY);
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.failures.map((f) => f.index)).toEqual([1]);
  });

  it("does not check a leg when no freeze quantity is published (null)", () => {
    expect(legResolutionProblem(leg({ qty: 50, freezeQuantity: null }), TODAY)).toBeNull();
    expect(legResolutionProblem(leg({ qty: 50 }), TODAY)).toBeNull();
  });
});

describe("planPaperBasket", () => {
  it("prices each leg from the model premium per contract (premium x 100), sells first", () => {
    const plan = planPaperBasket(
      [leg({ strike: 200, qty: 2 }), leg({ strike: 190, qty: -1 })],
      [3.25, 5.1],
      "paper:pf_0123456789ab",
      TODAY,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.legs.map((l) => [l.index, l.side, l.quantity, l.order_type])).toEqual([
      [1, "sell", 1, "market"],
      [0, "buy", 2, "market"],
    ]);
    expect(plan.legs[0].model_price).toBe(510);
    expect(plan.legs[1].model_price).toBe(325);
    expect(plan.legs[0].symbol).toBe("AAPL  261218C00190000");
    expect(plan.legs.every((l) => l.broker === "paper:pf_0123456789ab")).toBe(true);
  });

  it("refuses the whole basket and names the leg with no premium, sending nothing", () => {
    const plan = planPaperBasket(
      [leg(), leg({ strike: 200 }), leg({ strike: 210, qty: -1 })],
      [3, null, undefined],
      "paper:pf_0123456789ab",
      TODAY,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.failures).toEqual([
      { index: 1, reason: "no model premium for this leg yet" },
      { index: 2, reason: "no model premium for this leg yet" },
    ]);
  });

  it("passes the contract refusal through, naming the failing leg by position", () => {
    const plan = planPaperBasket(
      [leg(), leg({ expiry: null })],
      [3, 4],
      "paper:pf_0123456789ab",
      TODAY,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.failures[0]).toEqual({ index: 1, reason: "expiry is not set" });
  });
});


describe("planPaperBasket model inputs (re-marking)", () => {
  it("carries vol, rate and dividend yield on legs that have a vol", () => {
    const plan = planPaperBasket(
      [leg({ strike: 200 }), leg({ strike: 190, qty: -1 })],
      [3.25, 5.1],
      "paper:pf_0123456789ab",
      TODAY,
      { vols: [0.3, null], rate: 0.045, divYield: 0.01 },
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const byIndex = new Map(plan.legs.map((l) => [l.index, l]));
    expect(byIndex.get(0)).toMatchObject({ model_iv: 0.3, model_rate: 0.045, model_div_yield: 0.01 });
    // No vol entered: the leg is still placed at its model price, but carries no re-mark inputs.
    expect(byIndex.get(1)?.model_iv).toBeUndefined();
    expect(byIndex.get(1)?.model_price).toBe(510);
  });

  it("omits model inputs entirely when none are given", () => {
    const plan = planPaperBasket([leg()], [3], "paper:pf_0123456789ab", TODAY);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect("model_iv" in plan.legs[0]).toBe(false);
  });

  it("refuses a non-positive or non-finite vol as a model input", () => {
    const plan = planPaperBasket(
      [leg()],
      [3],
      "paper:pf_0123456789ab",
      TODAY,
      { vols: [0], rate: 0, divYield: 0 },
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.legs[0].model_iv).toBeUndefined();
  });
});

describe("planPaperBasket EXP Y against the expiry date", () => {
  it("accepts an EXP Y that agrees with the expiry date (21:00 UTC stand-in)", () => {
    // 2026-11-29 12:00 UTC to 2026-12-18 21:00 UTC is 19.375 days, about 0.0531 years.
    const plan = planPaperBasket(
      [leg({ expiryYears: 0.053 })],
      [3],
      "paper:pf_0123456789ab",
      TODAY,
    );
    expect(plan.ok).toBe(true);
  });

  it("refuses the whole basket, naming the leg, when EXP Y disagrees with the date", () => {
    const plan = planPaperBasket(
      [leg({ strike: 200 }), leg({ strike: 190, qty: -1, expiryYears: 0.3 })],
      [3, 5],
      "paper:pf_0123456789ab",
      TODAY,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.failures).toHaveLength(1);
    expect(plan.failures[0].index).toBe(1);
    expect(plan.failures[0].reason).toMatch(/EXP Y 0\.300 disagrees/);
  });
});
