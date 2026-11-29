import { beforeEach, describe, expect, it, vi } from "vitest";

const runFunctionMock = vi.fn();
vi.mock("./functions", () => ({
  runFunction: (...args: unknown[]) => runFunctionMock(...args),
}));

import {
  createListFromBasketPreset,
  loadBasketPresets,
  parseBasketCatalog,
  type BasketPreset,
} from "./basket-presets";
import {
  __activeRowsForTests,
  listWatchlists,
  resetWatchlistStoreForTests,
} from "./watchlist";

const CATALOG_ROWS = [
  {
    basket: "india",
    basket_label: "India NSE large caps",
    symbol: "RELIANCE.NS",
    name: "Reliance Industries",
    last: null,
  },
  {
    basket: "india",
    basket_label: "India NSE large caps",
    symbol: "TCS.NS",
    name: "TCS",
    last: null,
  },
  {
    basket: "japan",
    basket_label: "Japan TSE large caps",
    symbol: "7203.T",
    name: "Toyota",
    last: null,
  },
  {
    basket: "india",
    basket_label: "India NSE large caps",
    symbol: "TCS.NS",
    name: "TCS again",
    last: null,
  },
  { basket: "", symbol: "NOBASKET", name: "ignored" },
  { basket: "japan", basket_label: "Japan TSE large caps", symbol: "", name: "ignored" },
];

describe("parseBasketCatalog", () => {
  it("groups the ASIA catalogue rows into presets in catalogue order, dropping duplicates and unnamed rows", () => {
    const presets = parseBasketCatalog({ rows: CATALOG_ROWS });
    expect(presets).toEqual([
      {
        basket: "india",
        label: "India NSE large caps",
        symbols: ["RELIANCE.NS", "TCS.NS"],
      },
      { basket: "japan", label: "Japan TSE large caps", symbols: ["7203.T"] },
    ]);
  });

  it("returns no presets for an unusable answer rather than guessing", () => {
    expect(parseBasketCatalog(undefined)).toEqual([]);
    expect(parseBasketCatalog({ rows: "nope" })).toEqual([]);
  });
});

describe("loadBasketPresets", () => {
  beforeEach(() => runFunctionMock.mockReset());

  it("asks the backend for the catalog view only, with no quote request", async () => {
    runFunctionMock.mockResolvedValue({ data: { rows: CATALOG_ROWS } });
    const presets = await loadBasketPresets();
    expect(runFunctionMock).toHaveBeenCalledWith("ASIA", {
      params: { view: "baskets", basket: "catalog" },
    });
    expect(presets.map((p) => p.basket)).toEqual(["india", "japan"]);
  });
});

describe("createListFromBasketPreset", () => {
  beforeEach(() => {
    resetWatchlistStoreForTests();
    localStorage.clear();
  });

  it("creates a WATCH list named after the basket and seeds it with its members through the list path", async () => {
    const preset: BasketPreset = {
      basket: "japan",
      label: "Japan TSE large caps",
      symbols: ["7203.T", "6758.T", "7203.T"],
    };
    const outcome = await createListFromBasketPreset(preset);
    expect(outcome.group?.name).toBe("Japan TSE large caps");
    expect(outcome.import?.added).toEqual(["7203.T", "6758.T"]);
    expect(outcome.import?.duplicates).toEqual(["7203.T"]);
    const names = listWatchlists().map((l) => l.name);
    expect(names).toContain("Japan TSE large caps");
    expect(__activeRowsForTests().map((r) => r.symbol)).toEqual(["7203.T", "6758.T"]);
  });
});
