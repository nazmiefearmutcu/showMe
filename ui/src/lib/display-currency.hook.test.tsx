/** useDisplayCurrency: the saved currency as a value that re-renders its caller on change. */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __resetFxForTests,
  DISPLAY_CURRENCY_KEY,
  readDisplayCurrency,
  useDisplayCurrency,
  writeDisplayCurrency,
} from "./display-currency";

beforeEach(() => {
  __resetFxForTests();
  try {
    localStorage.removeItem(DISPLAY_CURRENCY_KEY);
  } catch {
    /* storage unavailable: nothing to clear */
  }
});

afterEach(() => {
  __resetFxForTests();
});

describe("useDisplayCurrency", () => {
  it("starts on USD when nothing is saved", () => {
    const { result } = renderHook(() => useDisplayCurrency());
    expect(result.current).toBe("USD");
  });

  it("re-renders its caller with the new currency when it changes", () => {
    const { result } = renderHook(() => useDisplayCurrency());
    act(() => {
      writeDisplayCurrency("EUR");
    });
    expect(result.current).toBe("EUR");
    expect(readDisplayCurrency()).toBe("EUR");
  });

  it("reads an unknown saved code as USD", () => {
    try {
      localStorage.setItem(DISPLAY_CURRENCY_KEY, "XXX");
    } catch {
      return;
    }
    const { result } = renderHook(() => useDisplayCurrency());
    expect(result.current).toBe("USD");
  });
});
