/**
 * Symbol-box suggestions follow what is typed (they used to be one fixed
 * list), and typing a ticker in lower case never invents a crypto pair.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SYMBOL_OPTIONS,
  SYMBOL_SUGGESTION_LIMIT,
  symbolSuggestions,
} from "./symbol-suggest";
import { normalizeSymbolInput } from "./symbols";

const UNIVERSE = [
  "AAPL",
  "META",
  "MET",
  "MSFT",
  "MRK",
  "NVDA",
  "CMG",
  "BTCUSDT",
  "ETHUSDT",
];

beforeEach(() => {
  localStorage.clear();
});

describe("symbolSuggestions", () => {
  it("offers the pane's symbol, recents and the default list while nothing is typed", () => {
    const out = symbolSuggestions("", "NVDA", ["TSLA"], UNIVERSE);
    expect(out.slice(0, 2)).toEqual(["NVDA", "TSLA"]);
    expect(out).toContain("AAPL");
    expect(out.length).toBeLessThanOrEqual(24);
    // the box still showing the current symbol counts as "nothing typed"
    expect(symbolSuggestions("nvda", "NVDA", ["TSLA"], UNIVERSE)).toEqual(out);
    expect(DEFAULT_SYMBOL_OPTIONS).toContain("BTCUSDT");
  });

  it("puts the exact ticker first, then prefix matches, shortest first", () => {
    expect(symbolSuggestions("me", "AAPL", [], UNIVERSE)).toEqual(["MET", "META"]);
    expect(symbolSuggestions("met", "AAPL", [], UNIVERSE)).toEqual(["MET", "META"]);
    expect(symbolSuggestions("meta", "AAPL", [], UNIVERSE)).toEqual(["META"]);
    expect(symbolSuggestions("m", "AAPL", [], UNIVERSE)).toEqual([
      "MET",
      "MRK",
      "META",
      "MSFT",
    ]);
  });

  it("matches regardless of case and never suggests a made-up USDT pair", () => {
    const lower = symbolSuggestions("meta", "AAPL", [], UNIVERSE);
    const upper = symbolSuggestions("META", "AAPL", [], UNIVERSE);
    expect(lower).toEqual(upper);
    expect(lower).not.toContain("METAUSDT");
    expect(normalizeSymbolInput("meta")).toBe("META");
    expect(normalizeSymbolInput("nvda")).toBe("NVDA");
  });

  it("falls back to 'contains' matches from two characters on", () => {
    expect(symbolSuggestions("mg", "AAPL", [], UNIVERSE)).toEqual(["CMG"]);
    expect(symbolSuggestions("g", "AAPL", [], UNIVERSE)).toEqual([]);
  });

  it("offers a known coin name as its pair, and searches recents too", () => {
    expect(symbolSuggestions("bitcoin", "AAPL", [], UNIVERSE)).toEqual(["BTCUSDT"]);
    expect(symbolSuggestions("btc", "AAPL", [], UNIVERSE)[0]).toBe("BTCUSDT");
    expect(symbolSuggestions("hoo", "AAPL", ["HOOD"], UNIVERSE)).toEqual(["HOOD"]);
  });

  it("caps the list", () => {
    const many = Array.from(
      { length: 60 },
      (_, i) => `A${String.fromCharCode(65 + (i % 26))}${i}`,
    );
    expect(symbolSuggestions("a", "MSFT", [], many).length).toBe(SYMBOL_SUGGESTION_LIMIT);
  });
});
