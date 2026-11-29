import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { FunctionCallResult } from "@/lib/functions";
import { useProgressivePage, type ProgressivePageInput } from "./useProgressivePage";

type Payload = { rows: string[] };

function page(rows: string[]): FunctionCallResult<Payload> {
  return { data: { rows } } as unknown as FunctionCallResult<Payload>;
}

function input(
  over: Partial<ProgressivePageInput<Payload>>,
): ProgressivePageInput<Payload> {
  return {
    state: "ok",
    data: undefined,
    error: undefined,
    resetKey: "MACRO|48",
    limit: 50,
    ...over,
  };
}

describe("useProgressivePage", () => {
  it("passes a first load straight through", () => {
    const { result } = renderHook(
      (p: ProgressivePageInput<Payload>) => useProgressivePage(p),
      {
        initialProps: input({ state: "loading" }),
      },
    );
    expect(result.current.state).toBe("loading");
    expect(result.current.data).toBeUndefined();
    expect(result.current.loadingMore).toBe(false);
  });

  it("keeps the loaded rows on screen while a larger page loads", () => {
    const first = page(["a", "b"]);
    const { result, rerender } = renderHook(
      (p: ProgressivePageInput<Payload>) => useProgressivePage(p),
      { initialProps: input({ state: "ok", data: first, limit: 50 }) },
    );
    rerender(input({ state: "loading", data: undefined, limit: 100 }));
    expect(result.current.state).toBe("refreshing");
    expect(result.current.data).toBe(first);
    expect(result.current.loadingMore).toBe(true);
  });

  it("keeps the rows when the limit changes before the state flips to loading", () => {
    const first = page(["a", "b"]);
    const { result, rerender } = renderHook(
      (p: ProgressivePageInput<Payload>) => useProgressivePage(p),
      { initialProps: input({ state: "ok", data: first, limit: 50 }) },
    );
    rerender(input({ state: "ok", data: first, limit: 100 }));
    rerender(input({ state: "loading", data: undefined, limit: 100 }));
    expect(result.current.data).toBe(first);
    expect(result.current.loadingMore).toBe(true);
  });

  it("does not claim the window is complete in the render that first sees the larger limit", () => {
    const first = page(["a", "b"]);
    const { result, rerender } = renderHook(
      (p: ProgressivePageInput<Payload>) => useProgressivePage(p),
      { initialProps: input({ state: "ok", data: first, limit: 50 }) },
    );
    // Same old "ok" data, new limit: useFunction has not yet flipped to "loading".
    rerender(input({ state: "ok", data: first, limit: 100 }));
    expect(result.current.state).toBe("refreshing");
    expect(result.current.data).toBe(first);
    expect(result.current.loadingMore).toBe(true);
  });

  it("shows the larger page once it arrives and stops loading-more", () => {
    const first = page(["a", "b"]);
    const bigger = page(["a", "b", "c"]);
    const { result, rerender } = renderHook(
      (p: ProgressivePageInput<Payload>) => useProgressivePage(p),
      { initialProps: input({ state: "ok", data: first, limit: 50 }) },
    );
    rerender(input({ state: "loading", data: undefined, limit: 100 }));
    rerender(input({ state: "ok", data: bigger, limit: 100 }));
    expect(result.current.state).toBe("ok");
    expect(result.current.data).toBe(bigger);
    expect(result.current.loadingMore).toBe(false);
  });

  it("does not keep rows from another query", () => {
    const first = page(["a"]);
    const { result, rerender } = renderHook(
      (p: ProgressivePageInput<Payload>) => useProgressivePage(p),
      { initialProps: input({ state: "ok", data: first, resetKey: "MACRO|48" }) },
    );
    rerender(input({ state: "loading", data: undefined, resetKey: "FED|48", limit: 50 }));
    expect(result.current.state).toBe("loading");
    expect(result.current.data).toBeUndefined();
  });

  it("passes an error through instead of hiding it behind old rows", () => {
    const first = page(["a"]);
    const boom = new Error("awareness down");
    const { result, rerender } = renderHook(
      (p: ProgressivePageInput<Payload>) => useProgressivePage(p),
      { initialProps: input({ state: "ok", data: first, limit: 50 }) },
    );
    rerender(input({ state: "error", data: undefined, error: boom, limit: 100 }));
    expect(result.current.state).toBe("error");
    expect(result.current.error).toBe(boom);
    expect(result.current.loadingMore).toBe(false);
  });

  it("treats an auto-refresh at the same limit as a refresh, not as loading more", () => {
    const first = page(["a", "b"]);
    const { result, rerender } = renderHook(
      (p: ProgressivePageInput<Payload>) => useProgressivePage(p),
      { initialProps: input({ state: "ok", data: first, limit: 50 }) },
    );
    rerender(input({ state: "loading", data: undefined, limit: 50 }));
    expect(result.current.data).toBe(first);
    expect(result.current.loadingMore).toBe(false);
  });
});
