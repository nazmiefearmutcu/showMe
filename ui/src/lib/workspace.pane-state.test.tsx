import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { PaneRestoreKeyContext, oneOf, paneStateKey, usePaneState } from "./workspace";

const KEY_A = "r-aaaaaaaa11111111";
const KEY_B = "r-bbbbbbbb22222222";

function wrapperFor(key: string | null) {
  return ({ children }: { children: ReactNode }) =>
    createElement(PaneRestoreKeyContext.Provider, { value: key }, children);
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("usePaneState", () => {
  it("behaves like useState outside a leaf and stores nothing", () => {
    const { result } = renderHook(() => usePaneState("filter", "all"));
    expect(result.current[0]).toBe("all");
    act(() => result.current[1]("earnings"));
    expect(result.current[0]).toBe("earnings");
    expect(localStorage.length).toBe(0);
  });

  it("saves its value under the pane restore key", () => {
    const { result } = renderHook(() => usePaneState("filter", "all"), {
      wrapper: wrapperFor(KEY_A),
    });
    act(() => result.current[1]("dividend"));
    expect(JSON.parse(localStorage.getItem(paneStateKey(KEY_A, "filter")) ?? "null")).toBe(
      "dividend",
    );
  });

  it("brings the saved value back on a later mount with the same key", () => {
    const first = renderHook(() => usePaneState("filter", "all"), {
      wrapper: wrapperFor(KEY_A),
    });
    act(() => first.result.current[1]("ipo"));
    first.unmount();

    const second = renderHook(() => usePaneState("filter", "all"), {
      wrapper: wrapperFor(KEY_A),
    });
    expect(second.result.current[0]).toBe("ipo");
  });

  it("keeps panes with different keys apart", () => {
    const a = renderHook(() => usePaneState("filter", "all"), {
      wrapper: wrapperFor(KEY_A),
    });
    act(() => a.result.current[1]("split"));
    const b = renderHook(() => usePaneState("filter", "all"), {
      wrapper: wrapperFor(KEY_B),
    });
    expect(b.result.current[0]).toBe("all");
    expect(a.result.current[0]).toBe("split");
  });

  it("reads the value of the new key when the pane moves to another restore key", () => {
    localStorage.setItem(paneStateKey(KEY_B, "filter"), JSON.stringify("filing"));
    let currentKey = KEY_A;
    const Wrap = ({ children }: { children: ReactNode }) =>
      createElement(PaneRestoreKeyContext.Provider, { value: currentKey }, children);
    const { result, rerender } = renderHook(() => usePaneState("filter", "all"), {
      wrapper: Wrap,
    });
    expect(result.current[0]).toBe("all");
    currentKey = KEY_B;
    rerender();
    expect(result.current[0]).toBe("filing");
  });

  it("falls back to the default when the stored value fails validation", () => {
    localStorage.setItem(paneStateKey(KEY_A, "type"), JSON.stringify("bogus"));
    const isKnown = oneOf(["all", "earnings"] as const);
    const { result } = renderHook(() => usePaneState("type", "all", isKnown), {
      wrapper: wrapperFor(KEY_A),
    });
    expect(result.current[0]).toBe("all");
  });

  it("falls back to the default when the stored JSON is corrupt", () => {
    localStorage.setItem(paneStateKey(KEY_A, "query"), "{not json");
    const { result } = renderHook(() => usePaneState("query", ""), {
      wrapper: wrapperFor(KEY_A),
    });
    expect(result.current[0]).toBe("");
  });

  it("keeps working in memory when storage throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    const { result } = renderHook(() => usePaneState("filter", "all"), {
      wrapper: wrapperFor(KEY_A),
    });
    expect(result.current[0]).toBe("all");
    act(() => result.current[1]("earnings"));
    expect(result.current[0]).toBe("earnings");
  });

  it("applies functional updates against the latest value", () => {
    const { result } = renderHook(() => usePaneState("count", 0), {
      wrapper: wrapperFor(KEY_A),
    });
    act(() => result.current[1]((n) => n + 1));
    act(() => result.current[1]((n) => n + 1));
    expect(result.current[0]).toBe(2);
    expect(JSON.parse(localStorage.getItem(paneStateKey(KEY_A, "count")) ?? "0")).toBe(2);
  });

  it("does not write a default value on mount", () => {
    renderHook(() => usePaneState("filter", "all"), { wrapper: wrapperFor(KEY_A) });
    expect(localStorage.getItem(paneStateKey(KEY_A, "filter"))).toBeNull();
  });
});

describe("oneOf", () => {
  it("accepts only listed strings", () => {
    const isTone = oneOf(["ok", "warn"] as const);
    expect(isTone("ok")).toBe(true);
    expect(isTone("bad")).toBe(false);
    expect(isTone(1)).toBe(false);
  });
});
