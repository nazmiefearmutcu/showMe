import { afterEach, describe, expect, it, vi } from "vitest";
import {
  refreshRegisteredPanes,
  registerRefreshEntry,
  registeredRefreshCount,
} from "./refresh-registry";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe("refresh registry", () => {
  it("refetches only active entries and counts the skipped ones", () => {
    const active = vi.fn();
    const hidden = vi.fn();
    cleanups.push(registerRefreshEntry({ refetch: active, isActive: () => true }));
    cleanups.push(registerRefreshEntry({ refetch: hidden, isActive: () => false }));
    const result = refreshRegisteredPanes();
    expect(active).toHaveBeenCalledTimes(1);
    expect(hidden).not.toHaveBeenCalled();
    expect(result).toEqual({ refreshed: 1, skipped: 1 });
  });

  it("removes an entry when its unregister function runs", () => {
    const refetch = vi.fn();
    const unregister = registerRefreshEntry({ refetch, isActive: () => true });
    const before = registeredRefreshCount();
    unregister();
    expect(registeredRefreshCount()).toBe(before - 1);
    refreshRegisteredPanes();
    expect(refetch).not.toHaveBeenCalled();
  });

  it("counts a throwing refetch as skipped, not refreshed", () => {
    const unregister = registerRefreshEntry({
      refetch: () => {
        throw new Error("boom");
      },
      isActive: () => true,
    });
    cleanups.push(unregister);
    const result = refreshRegisteredPanes();
    expect(result.skipped).toBeGreaterThanOrEqual(1);
  });

  it("treats a throwing isActive as inactive", () => {
    const refetch = vi.fn();
    cleanups.push(
      registerRefreshEntry({
        refetch,
        isActive: () => {
          throw new Error("no");
        },
      }),
    );
    refreshRegisteredPanes();
    expect(refetch).not.toHaveBeenCalled();
  });
});
