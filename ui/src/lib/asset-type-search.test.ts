import { describe, expect, it } from "vitest";
import { parseAssetTypeScope } from "./asset-type-search";

describe("parseAssetTypeScope", () => {
  it("maps each asset-type prefix to its backend class", () => {
    expect(parseAssetTypeScope("/stock apple")).toEqual({
      assetClass: "EQUITY",
      term: "apple",
      prefix: "stock",
    });
    expect(parseAssetTypeScope("/crypto btc")).toEqual({
      assetClass: "CRYPTO",
      term: "btc",
      prefix: "crypto",
    });
    expect(parseAssetTypeScope("/fx eur")?.assetClass).toBe("FX");
    expect(parseAssetTypeScope("/etf spy")?.assetClass).toBe("ETF");
    expect(parseAssetTypeScope("/index spx")?.assetClass).toBe("INDEX");
  });

  it("accepts a bare prefix with an empty term and is case-insensitive", () => {
    expect(parseAssetTypeScope("/CRYPTO")).toEqual({
      assetClass: "CRYPTO",
      term: "",
      prefix: "crypto",
    });
  });

  it("returns null for ordinary symbols and unknown prefixes", () => {
    expect(parseAssetTypeScope("AAPL")).toBeNull();
    expect(parseAssetTypeScope("/foo bar")).toBeNull();
    expect(parseAssetTypeScope("")).toBeNull();
  });
});
