/**
 * The debounced settings writer: one write per scope after a quiet period, the
 * newest value wins, pending values are readable, and flush and cancel behave.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDebouncedWriter, SETTINGS_SAVE_MS } from "./debounced-writer";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createDebouncedWriter", () => {
  it("writes once after the quiet period and keeps the newest value", () => {
    const write = vi.fn();
    const w = createDebouncedWriter<number>(write, 100);
    w.queue("a", 1);
    w.queue("a", 2);
    w.queue("a", 3);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("a", 3);
  });

  it("restarts the quiet period on every queue", () => {
    const write = vi.fn();
    const w = createDebouncedWriter<number>(write, 100);
    w.queue("a", 1);
    vi.advanceTimersByTime(80);
    w.queue("a", 2);
    vi.advanceTimersByTime(80);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(write).toHaveBeenCalledWith("a", 2);
  });

  it("uses the shared default delay when none is given", () => {
    const write = vi.fn();
    const w = createDebouncedWriter<string>(write);
    w.queue("s", "x");
    vi.advanceTimersByTime(SETTINGS_SAVE_MS - 1);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledWith("s", "x");
  });

  it("exposes pending values with has and peek until they are written", () => {
    const write = vi.fn();
    const w = createDebouncedWriter<string[]>(write, 100);
    expect(w.has("a")).toBe(false);
    w.queue("a", ["x"]);
    expect(w.has("a")).toBe(true);
    expect(w.peek("a")).toEqual(["x"]);
    expect(w.peek("b")).toBeUndefined();
    vi.advanceTimersByTime(100);
    expect(w.has("a")).toBe(false);
  });

  it("flush writes every pending scope now and clears the timer", () => {
    const write = vi.fn();
    const w = createDebouncedWriter<number>(write, 100);
    w.queue("a", 1);
    w.queue("b", 2);
    w.flush();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledWith("a", 1);
    expect(write).toHaveBeenCalledWith("b", 2);
    vi.advanceTimersByTime(500);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("cancel drops one scope and leaves the others pending", () => {
    const write = vi.fn();
    const w = createDebouncedWriter<number>(write, 100);
    w.queue("a", 1);
    w.queue("b", 2);
    w.cancel("a");
    vi.advanceTimersByTime(100);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("b", 2);
  });

  it("cancel with no scope drops everything", () => {
    const write = vi.fn();
    const w = createDebouncedWriter<number>(write, 100);
    w.queue("a", 1);
    w.cancel();
    w.flush();
    vi.advanceTimersByTime(500);
    expect(write).not.toHaveBeenCalled();
  });
});
