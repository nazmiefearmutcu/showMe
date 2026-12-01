import { describe, expect, it } from "vitest";
import { parseVenueProductTypes } from "./venue-product-types";

describe("parseVenueProductTypes", () => {
  it("keeps only the product types the venue declares, in the canonical order", () => {
    const out = parseVenueProductTypes({
      product_types: ["margin", "delivery", "options"],
      source: "declared",
    });
    expect(out.status).toBe("ready");
    expect(out.types).toEqual(["delivery", "margin"]);
    expect(out.source).toBe("declared");
  });

  it("is unavailable, not guessed, when the answer is missing or empty", () => {
    expect(parseVenueProductTypes(null).status).toBe("unavailable");
    expect(parseVenueProductTypes({}).status).toBe("unavailable");
    expect(parseVenueProductTypes({ product_types: [] }).types).toEqual([]);
    expect(parseVenueProductTypes({ product_types: ["options"] }).status).toBe(
      "unavailable",
    );
  });

  it("a single declared type is ready with exactly that type", () => {
    const out = parseVenueProductTypes({ product_types: ["intraday"] });
    expect(out).toMatchObject({ status: "ready", types: ["intraday"] });
  });
});

describe("parseVenueProductTypes selector metadata", () => {
  it("reads the selector flag, asset classes and every option with its placed state", () => {
    const out = parseVenueProductTypes({
      product_types: ["intraday"],
      selector: true,
      asset_classes: ["equity", "futures"],
      options: [
        { value: "delivery", placed: false, reason: "samco does not place delivery orders" },
        { value: "intraday", placed: true, reason: null },
        { value: "margin", placed: false, reason: "samco does not place margin orders" },
      ],
    });
    expect(out.status).toBe("ready");
    expect(out.selector).toBe(true);
    expect(out.assetClasses).toEqual(["equity", "futures"]);
    expect(out.options.map((o) => [o.value, o.placed])).toEqual([
      ["delivery", false],
      ["intraday", true],
      ["margin", false],
    ]);
    expect(out.options[0].reason).toContain("does not place delivery");
  });

  it("defaults to no selector and to placed-only options when the payload is older", () => {
    const out = parseVenueProductTypes({ product_types: ["delivery", "margin"] });
    expect(out.selector).toBe(false);
    expect(out.assetClasses).toEqual([]);
    expect(out.options).toEqual([
      { value: "delivery", placed: true, reason: null },
      { value: "margin", placed: true, reason: null },
    ]);
  });

  it("drops unknown option values rather than showing them", () => {
    const out = parseVenueProductTypes({
      product_types: ["delivery"],
      options: [{ value: "options", placed: true }, { value: "delivery", placed: true }],
    });
    expect(out.options.map((o) => o.value)).toEqual(["delivery"]);
  });
});
