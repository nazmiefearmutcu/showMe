import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scheduleFunctionUpdate } from "./function-live-scheduler";
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
it("coalesces identical keys and honors an earlier returning pane deadline", () => {
  const a = vi.fn(), b = vi.fn();
  const stopA = scheduleFunctionUpdate("same", 60_000, a);
  const stopB = scheduleFunctionUpdate("same", 10_000, b);
  vi.advanceTimersByTime(9_999);
  expect(a).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(a).toHaveBeenCalledOnce();
  expect(b).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(60_000);
  expect(a).toHaveBeenCalledOnce();
  stopA(); stopB();
});
it("removes hidden listeners without cancelling a visible pane", () => {
  const a = vi.fn(), b = vi.fn();
  const stopA = scheduleFunctionUpdate("visible", 10_000, a);
  const stopB = scheduleFunctionUpdate("visible", 60_000, b);
  stopA();
  vi.advanceTimersByTime(10_000);
  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledOnce();
  stopB();
});
