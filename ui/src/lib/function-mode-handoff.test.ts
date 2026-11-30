/**
 * Function sub-mode hand-off (wave 6): a signal-table link queues its mode, the target pane takes it once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navigateMock = vi.fn();
vi.mock("@/lib/router", () => ({
  navigate: (...args: unknown[]) => navigateMock(...args),
}));

import {
  FUNCTION_MODE_HANDOFF_KEY,
  queueFunctionMode,
  takeFunctionMode,
} from "./function-mode-handoff";
import { openFunctionTarget } from "./palette-actions";

beforeEach(() => {
  window.sessionStorage.clear();
  navigateMock.mockClear();
});
afterEach(() => {
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("function mode hand-off", () => {
  it("queues a mode for a code and hands it over once", () => {
    queueFunctionMode("qlab", "factor", "AAA");
    expect(takeFunctionMode("QLAB")).toEqual(
      expect.objectContaining({ code: "QLAB", mode: "factor", symbol: "AAA" }),
    );
    expect(takeFunctionMode("QLAB")).toBeNull();
  });

  it("leaves a hand-off for another code in place", () => {
    queueFunctionMode("MLSIG", "factor", null);
    expect(takeFunctionMode("QLAB")).toBeNull();
    expect(takeFunctionMode("MLSIG")?.mode).toBe("factor");
  });

  it("ignores a stale hand-off older than a minute", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    queueFunctionMode("QLAB", "factor", "AAA");
    vi.spyOn(Date, "now").mockReturnValue(1_000_000 + 61_000);
    expect(takeFunctionMode("QLAB")).toBeNull();
  });

  it("ignores a malformed stored value without throwing", () => {
    window.sessionStorage.setItem(FUNCTION_MODE_HANDOFF_KEY, "{not json");
    expect(takeFunctionMode("QLAB")).toBeNull();
    window.sessionStorage.setItem(
      FUNCTION_MODE_HANDOFF_KEY,
      JSON.stringify({ code: "QLAB" }),
    );
    expect(takeFunctionMode("QLAB")).toBeNull();
  });

  it("degrades to no hand-off when storage throws", () => {
    const blocked = vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      expect(() => queueFunctionMode("QLAB", "factor", "AAA")).not.toThrow();
      expect(takeFunctionMode("QLAB")).toBeNull();
    } finally {
      blocked.mockRestore();
    }
  });

  it("openFunctionTarget queues the mode before navigating, and without a mode queues nothing", () => {
    openFunctionTarget("qlab", "AAA", "factor");
    expect(navigateMock).toHaveBeenLastCalledWith("/symbol/AAA/QLAB");
    expect(takeFunctionMode("QLAB")?.mode).toBe("factor");

    openFunctionTarget("MLSIG", "AAA");
    expect(navigateMock).toHaveBeenLastCalledWith("/symbol/AAA/MLSIG");
    expect(takeFunctionMode("MLSIG")).toBeNull();
  });
});
