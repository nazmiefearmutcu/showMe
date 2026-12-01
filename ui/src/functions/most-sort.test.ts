/**
 * MOST sort persistence: a sort change is written once after the quiet period,
 * a pending choice is read back on remount, and a bad stored value falls back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOST_SORT_KEY, mostSortWriter, queueMostSort, readMostSort } from "./most-sort";

const OPTIONS = ["volume", "abs_change", "dollar_volume"] as const;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  mostSortWriter.cancel();
});

afterEach(() => {
  mostSortWriter.cancel();
  vi.useRealTimers();
  localStorage.clear();
});

describe("MOST sort persistence", () => {
  it("falls back to the default when nothing is stored", () => {
    expect(readMostSort(OPTIONS, "volume")).toBe("volume");
  });

  it("reads a valid stored sort in the usePersistentOption format", () => {
    localStorage.setItem(MOST_SORT_KEY, "abs_change");
    expect(readMostSort(OPTIONS, "volume")).toBe("abs_change");
  });

  it("ignores a stored value that is not a known option", () => {
    localStorage.setItem(MOST_SORT_KEY, "bogus");
    expect(readMostSort(OPTIONS, "volume")).toBe("volume");
  });

  it("writes once after the quiet period, not on every change", () => {
    localStorage.setItem(MOST_SORT_KEY, "volume");
    const setItem = vi.spyOn(localStorage, "setItem");
    queueMostSort("abs_change");
    queueMostSort("dollar_volume");
    queueMostSort("abs_change");
    expect(setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(260);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledWith(MOST_SORT_KEY, "abs_change");
    setItem.mockRestore();
  });

  it("reads the pending choice back before the debounced write lands", () => {
    localStorage.setItem(MOST_SORT_KEY, "volume");
    queueMostSort("dollar_volume");
    expect(readMostSort(OPTIONS, "volume")).toBe("dollar_volume");
    expect(localStorage.getItem(MOST_SORT_KEY)).toBe("volume");
  });

  it("flushes the pending write immediately when asked (unmount, pagehide)", () => {
    queueMostSort("abs_change");
    mostSortWriter.flush();
    expect(localStorage.getItem(MOST_SORT_KEY)).toBe("abs_change");
  });

  it("survives a storage failure without throwing", () => {
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    queueMostSort("abs_change");
    expect(() => vi.advanceTimersByTime(260)).not.toThrow();
    setItem.mockRestore();
  });
});
