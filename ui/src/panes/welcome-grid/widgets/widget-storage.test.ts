import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  readChoice,
  readSymbolList,
  readWidgetValue,
  useChoice,
  useSymbolList,
  widgetStorageKey,
  writeWidgetValue,
} from "./widget-storage";

describe("widget storage", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("namespaces keys per widget preference", () => {
    expect(widgetStorageKey("ticker-symbols")).toBe("showme.home.widget.v1.ticker-symbols");
  });

  it("falls back to the defaults when nothing valid is stored", () => {
    expect(readSymbolList("ticker-symbols", ["SPY"])).toEqual(["SPY"]);
    writeWidgetValue("ticker-symbols", "garbage");
    expect(readSymbolList("ticker-symbols", ["SPY"])).toEqual(["SPY"]);
  });

  it("keeps an intentionally empty list instead of restoring the defaults", () => {
    writeWidgetValue("ticker-symbols", []);
    expect(readSymbolList("ticker-symbols", ["SPY"])).toEqual([]);
  });

  it("reads corrupt JSON as absent", () => {
    window.localStorage.setItem(widgetStorageKey("broken"), "{not json");
    expect(readWidgetValue("broken")).toBeUndefined();
  });

  it("does not throw when storage is blocked", () => {
    const original = window.localStorage;
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    };
    Object.defineProperty(window, "localStorage", { configurable: true, value: blocked });
    try {
      expect(readWidgetValue("x")).toBeUndefined();
      expect(() => writeWidgetValue("x", ["A"])).not.toThrow();
      expect(readSymbolList("x", ["A"])).toEqual(["A"]);
    } finally {
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        value: original,
      });
    }
  });

  it("restricts a persisted choice to the allowed values", () => {
    writeWidgetValue("macro", "DGS10");
    expect(readChoice("macro", ["CPIAUCSL", "DGS10"] as const, "CPIAUCSL")).toBe("DGS10");
    writeWidgetValue("macro", "NOPE");
    expect(readChoice("macro", ["CPIAUCSL", "DGS10"] as const, "CPIAUCSL")).toBe(
      "CPIAUCSL",
    );
  });

  it("useSymbolList normalises and persists updates", () => {
    const { result } = renderHook(() => useSymbolList("pulse", ["SPY"]));
    act(() => result.current[1]([" aapl ", "AAPL", "msft"]));
    expect(result.current[0]).toEqual(["AAPL", "MSFT"]);
    expect(readSymbolList("pulse", ["SPY"])).toEqual(["AAPL", "MSFT"]);
  });

  it("useChoice persists the selected value", () => {
    const { result } = renderHook(() => useChoice("series", ["A", "B"] as const, "A"));
    act(() => result.current[1]("B"));
    expect(result.current[0]).toBe("B");
    expect(readChoice("series", ["A", "B"] as const, "A")).toBe("B");
  });
});
