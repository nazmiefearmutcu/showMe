import { describe, expect, it } from "vitest";
import { basketNotice, parseBasket } from "./basket";
import {
  dteRequestParams,
  IV_METHOD_IDS,
  ivMethodRequestParams,
  ivMethodsFromSeed,
  sourceCaption,
} from "./control-source";
import { dteBandsFromBounds } from "./surface-grid";

describe("IV method and DTE request parameters", () => {
  it("sends nothing for the seed defaults so the backend default applies", () => {
    expect(ivMethodRequestParams("provider")).toEqual({});
    expect(dteRequestParams("all")).toEqual({});
  });

  it("maps each solver to iv_method", () => {
    for (const method of IV_METHOD_IDS.filter((m) => m !== "provider")) {
      expect(ivMethodRequestParams(method)).toEqual({ iv_method: method });
    }
  });

  it("maps the seed-derived DTE presets to dte_min and dte_max in days", () => {
    // The IVOL seed declares dte_max options 30, 90, 365: each preset starts one day after the previous bound.
    const bands = dteBandsFromBounds([30, 90, 365]);
    expect(dteRequestParams("30", bands)).toEqual({ dte_min: 1, dte_max: 30 });
    expect(dteRequestParams("90", bands)).toEqual({ dte_min: 31, dte_max: 90 });
    expect(dteRequestParams("365", bands)).toEqual({ dte_min: 91, dte_max: 365 });
  });

  it("sends nothing for a preset id the seed does not declare", () => {
    expect(dteRequestParams("30", {})).toEqual({});
  });
});

describe("source caption", () => {
  it("names the seed default when the value is the default", () => {
    expect(
      sourceCaption({
        current: "Provider IV",
        defaultLabel: "Provider IV",
        isDefault: true,
      }),
    ).toBe("default Provider IV (seed)");
  });

  it("names the user's value and the seed default it replaced", () => {
    expect(
      sourceCaption({ current: "Brent", defaultLabel: "Provider IV", isDefault: false }),
    ).toBe("Brent (you); seed default Provider IV");
  });
});

describe("basket input", () => {
  it("parses commas, semicolons and spaces, upper-cases and removes repeats and junk", () => {
    expect(parseBasket("spy, qqq; spy  brk.b ! ^VIX")).toEqual([
      "SPY",
      "QQQ",
      "BRK.B",
      "^VIX",
    ]);
    expect(parseBasket("   ")).toEqual([]);
  });

  it("is silent when the basket names only the surface underlying", () => {
    expect(basketNotice(["SPY"], "SPY", "IVOL")).toBeNull();
    expect(basketNotice([], "SPY", "IVOL")).toBeNull();
  });

  it("states the surface is not supported and names the symbols it did not use", () => {
    const notice = basketNotice(["SPY", "AAPL", "MSFT"], "SPY", "IVOL");
    expect(notice).toContain("Basket surfaces are not supported for IVOL");
    expect(notice).toContain("shows SPY only");
    expect(notice).toContain("not used: AAPL, MSFT");
  });
});

describe("IVOL strip values from the seed", () => {
  it("keeps only the IV methods the pane can label, in seed order", () => {
    expect(ivMethodsFromSeed(["newton", "provider"])).toEqual(["newton", "provider"]);
    expect(ivMethodsFromSeed(["provider", "secant", "brent"])).toEqual(["provider", "brent"]);
  });

  it("falls back to the local IV method list when the seed offers none usable", () => {
    expect(ivMethodsFromSeed(undefined)).toEqual(IV_METHOD_IDS);
    expect(ivMethodsFromSeed([])).toEqual(IV_METHOD_IDS);
    expect(ivMethodsFromSeed(["secant"])).toEqual(IV_METHOD_IDS);
  });
});
