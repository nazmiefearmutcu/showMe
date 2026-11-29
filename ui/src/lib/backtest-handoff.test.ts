/**
 * One-shot BTFW handoff: symbol cleanup, staging, single consumption, and the
 * open-with helper that stages a list and routes to BTFW.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_BACKTEST_HANDOFF_SYMBOLS,
  cleanHandoffSymbols,
  openBacktestWith,
  useBacktestHandoffStore,
} from "./backtest-handoff";

vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
import { navigate } from "@/lib/router";

beforeEach(() => {
  useBacktestHandoffStore.setState({ pending: null });
  vi.mocked(navigate).mockClear();
});

describe("cleanHandoffSymbols", () => {
  it("trims, upper-cases, drops blanks and keeps the first of each duplicate", () => {
    expect(cleanHandoffSymbols([" aapl ", "", "MSFT", "aapl", "  ", "nvda"])).toEqual([
      "AAPL",
      "MSFT",
      "NVDA",
    ]);
  });

  it("caps a long list rather than rejecting it", () => {
    const many = Array.from(
      { length: MAX_BACKTEST_HANDOFF_SYMBOLS + 10 },
      (_, i) => `S${i}`,
    );
    expect(cleanHandoffSymbols(many)).toHaveLength(MAX_BACKTEST_HANDOFF_SYMBOLS);
  });

  it("records how many unique symbols were left out by the cap", () => {
    const many = Array.from(
      { length: MAX_BACKTEST_HANDOFF_SYMBOLS + 10 },
      (_, i) => `S${i}`,
    );
    useBacktestHandoffStore.getState().stage(many, "watchlist");
    const taken = useBacktestHandoffStore.getState().consume();
    expect(taken?.symbols).toHaveLength(MAX_BACKTEST_HANDOFF_SYMBOLS);
    expect(taken?.dropped).toBe(10);
  });

  it("reports zero dropped for a list under the cap", () => {
    useBacktestHandoffStore.getState().stage(["AAPL", "aapl", "MSFT"], "row");
    expect(useBacktestHandoffStore.getState().consume()?.dropped).toBe(0);
  });
});

describe("backtest handoff store", () => {
  it("stages a cleaned list and consumes it exactly once", () => {
    const store = useBacktestHandoffStore.getState();
    store.stage(["msft", "aapl"], "watchlist");
    const first = useBacktestHandoffStore.getState().consume();
    expect(first?.symbols).toEqual(["MSFT", "AAPL"]);
    expect(first?.source).toBe("watchlist");
    expect(useBacktestHandoffStore.getState().consume()).toBeNull();
  });

  it("replaces an earlier unconsumed list with the newest one", () => {
    useBacktestHandoffStore.getState().stage(["AAPL"], "row");
    useBacktestHandoffStore.getState().stage(["NVDA", "AMD"], "screener");
    expect(useBacktestHandoffStore.getState().consume()?.symbols).toEqual(["NVDA", "AMD"]);
  });

  it("ignores an empty list", () => {
    useBacktestHandoffStore.getState().stage(["  ", ""], "screener");
    expect(useBacktestHandoffStore.getState().pending).toBeNull();
  });
});

describe("openBacktestWith", () => {
  it("stages the whole list and routes to BTFW on its first symbol", () => {
    expect(openBacktestWith(["aapl", "msft"], "watchlist")).toBe(true);
    expect(useBacktestHandoffStore.getState().pending?.symbols).toEqual(["AAPL", "MSFT"]);
    expect(navigate).toHaveBeenCalledWith("/symbol/AAPL/BTFW");
  });

  it("does nothing and reports false for an empty selection", () => {
    expect(openBacktestWith([], "screener")).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(useBacktestHandoffStore.getState().pending).toBeNull();
  });
});
