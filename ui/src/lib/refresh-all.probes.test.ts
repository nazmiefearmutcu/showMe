import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toastApi = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("./toast", () => ({ toast: toastApi }));

import { refreshAllPanes } from "./refresh-all";
import {
  registerRefreshEntry,
  registerStatusProbe,
  runStatusProbes,
} from "./refresh-registry";

const cleanups: Array<() => void> = [];
beforeEach(() => {
  toastApi.info.mockReset();
  toastApi.warn.mockReset();
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe("status probes", () => {
  it("runs every registered probe and stops running one after it is unregistered", () => {
    const a = vi.fn();
    const b = vi.fn();
    cleanups.push(registerStatusProbe(a));
    const unregisterB = registerStatusProbe(b);
    expect(runStatusProbes()).toBeGreaterThanOrEqual(2);
    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
    unregisterB();
    b.mockClear();
    runStatusProbes();
    expect(b).not.toHaveBeenCalled();
  });

  it("skips a throwing probe without stopping the others", () => {
    const after = vi.fn();
    cleanups.push(
      registerStatusProbe(() => {
        throw new Error("probe down");
      }),
    );
    cleanups.push(registerStatusProbe(after));
    expect(() => runStatusProbes()).not.toThrow();
    expect(after).toHaveBeenCalled();
  });
});

describe("refreshAllPanes with status probes", () => {
  it("re-checks the sidecar status alongside the live panes and reports it in the toast", () => {
    const refetch = vi.fn();
    const probe = vi.fn();
    cleanups.push(registerRefreshEntry({ refetch, isActive: () => true }));
    cleanups.push(registerStatusProbe(probe));
    const result = refreshAllPanes();
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(result.probed).toBe(1);
    expect(toastApi.info).toHaveBeenCalledWith(
      expect.stringMatching(/^Refreshing \d+ live panes?$/),
      expect.stringContaining("Sidecar status re-checked."),
    );
  });

  it("still re-checks the status and says so when no pane is visible", () => {
    const probe = vi.fn();
    cleanups.push(registerRefreshEntry({ refetch: vi.fn(), isActive: () => false }));
    cleanups.push(registerStatusProbe(probe));
    const result = refreshAllPanes();
    expect(probe).toHaveBeenCalled();
    expect(result.refreshed).toBe(0);
    expect(toastApi.info).toHaveBeenCalledWith("Status re-checked", expect.any(String));
    expect(toastApi.warn).not.toHaveBeenCalled();
  });
});
