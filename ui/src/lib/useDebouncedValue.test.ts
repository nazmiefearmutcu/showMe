import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDebouncedValue } from "./useDebouncedValue";

describe("useDebouncedValue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the first value straight away so a persisted setting loads without delay", () => {
    const { result } = renderHook(() => useDebouncedValue("SPY", 400));
    expect(result.current).toBe("SPY");
  });

  it("keeps the previous value until the input has settled for the full delay", () => {
    const { result, rerender } = renderHook(
      ({ value }: { value: string }) => useDebouncedValue(value, 400),
      { initialProps: { value: "SPY" } },
    );
    rerender({ value: "S" });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    rerender({ value: "SP" });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.current).toBe("SPY");
    rerender({ value: "QQQ" });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(result.current).toBe("QQQ");
  });

  it("never emits an intermediate value that was replaced before the delay ended", () => {
    const seen: string[] = [];
    const { rerender } = renderHook(
      ({ value }: { value: string }) => {
        const settled = useDebouncedValue(value, 400);
        seen.push(settled);
        return settled;
      },
      { initialProps: { value: "SPY" } },
    );
    for (const value of ["S", "SP", "SPX", "SPY"]) {
      rerender({ value });
      act(() => {
        vi.advanceTimersByTime(100);
      });
    }
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(seen).not.toContain("S");
    expect(seen).not.toContain("SP");
    expect(seen).not.toContain("SPX");
    expect(seen[seen.length - 1]).toBe("SPY");
  });
});
