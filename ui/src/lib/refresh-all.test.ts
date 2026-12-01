import { beforeEach, describe, expect, it, vi } from "vitest";

const toastApi = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("./toast", () => ({ toast: toastApi }));

import { currentHomeRefreshEpoch } from "@/panes/welcome-grid/home-refresh";
import { refreshAllPanes } from "./refresh-all";
import { registerRefreshEntry } from "./refresh-registry";

beforeEach(() => {
  toastApi.info.mockReset();
  toastApi.warn.mockReset();
});

describe("refreshAllPanes", () => {
  it("refetches active panes, bumps the home epoch and toasts the count", () => {
    const refetch = vi.fn();
    const unregister = registerRefreshEntry({ refetch, isActive: () => true });
    const epochBefore = currentHomeRefreshEpoch();
    const result = refreshAllPanes();
    unregister();
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(result.refreshed).toBeGreaterThanOrEqual(1);
    expect(currentHomeRefreshEpoch()).toBe(epochBefore + 1);
    expect(toastApi.info).toHaveBeenCalledWith(
      expect.stringMatching(/^Refreshing \d+ live panes?$/),
      expect.any(String),
    );
  });

  it("says so when no pane is active", () => {
    const unregister = registerRefreshEntry({ refetch: vi.fn(), isActive: () => false });
    const result = refreshAllPanes();
    unregister();
    expect(result.refreshed).toBe(0);
    expect(toastApi.warn).toHaveBeenCalledWith("Nothing to refresh", expect.any(String));
  });
});
