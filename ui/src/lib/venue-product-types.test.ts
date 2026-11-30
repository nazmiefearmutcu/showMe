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
