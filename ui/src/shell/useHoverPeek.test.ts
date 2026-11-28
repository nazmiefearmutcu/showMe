/**
 * useHoverPeek — the hover-reveal contract of the collapsed Functions panel:
 * a pass-by never opens it, it opens one frame after mounting (so the slide
 * can play), it survives a brief exit, it stays while focused, and it stays
 * mounted for the exit transition.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { HOVER_PEEK_DEFAULTS, useHoverPeek } from "./useHoverPeek";

const { openDelay, closeDelay, exitMs } = HOVER_PEEK_DEFAULTS;

beforeEach(() => {
  vi.useFakeTimers();
  /* rAF is driven by the same fake clock: one 16 ms frame. */
  vi.stubGlobal("requestAnimationFrame", (cb: (time: number) => void) =>
    window.setTimeout(() => cb(0), 16),
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe("useHoverPeek", () => {
  it("does not open when the pointer only passes over the edge", () => {
    const { result } = renderHook(() => useHoverPeek());
    act(() => result.current.onTriggerEnter());
    advance(openDelay - 20);
    act(() => result.current.onTriggerLeave());
    advance(openDelay + closeDelay + exitMs + 100);
    expect(result.current.mounted).toBe(false);
    expect(result.current.open).toBe(false);
  });

  it("mounts closed after the dwell, then opens on the next frame", () => {
    const { result } = renderHook(() => useHoverPeek());
    act(() => result.current.onTriggerEnter());
    advance(openDelay);
    expect(result.current.mounted).toBe(true);
    expect(result.current.open).toBe(false); // painted in the closed pose first
    advance(16);
    expect(result.current.open).toBe(true);
  });

  it("a click opens without waiting for the dwell", () => {
    const { result } = renderHook(() => useHoverPeek());
    act(() => result.current.show());
    advance(16);
    expect(result.current.open).toBe(true);
  });

  it("keeps the panel when the pointer leaves and comes back within the grace period", () => {
    const { result } = renderHook(() => useHoverPeek());
    act(() => result.current.show());
    advance(16);
    act(() => result.current.onPanelLeave());
    advance(closeDelay - 50);
    act(() => result.current.onPanelEnter());
    advance(closeDelay + exitMs + 100);
    expect(result.current.open).toBe(true);
  });

  it("closes after the grace period and unmounts only after the exit transition", () => {
    const { result } = renderHook(() => useHoverPeek());
    act(() => result.current.show());
    advance(16);
    act(() => result.current.onPanelLeave());
    advance(closeDelay);
    expect(result.current.open).toBe(false);
    expect(result.current.mounted).toBe(true); // still there for the slide-out
    advance(exitMs);
    expect(result.current.mounted).toBe(false);
  });

  it("stays open while it holds focus, and closes once focus and pointer are both gone", () => {
    const { result } = renderHook(() => useHoverPeek());
    act(() => result.current.show());
    advance(16);
    act(() => result.current.onPanelFocus());
    act(() => result.current.onPanelLeave());
    advance(closeDelay + exitMs + 100);
    expect(result.current.open).toBe(true);
    act(() => result.current.onPanelBlur());
    advance(closeDelay);
    expect(result.current.open).toBe(false);
  });

  it("hide closes at once and re-opening during the exit cancels the unmount", () => {
    const { result } = renderHook(() => useHoverPeek());
    act(() => result.current.show());
    advance(16);
    act(() => result.current.hide());
    expect(result.current.open).toBe(false);
    advance(exitMs / 2);
    act(() => result.current.show());
    advance(exitMs);
    expect(result.current.mounted).toBe(true);
    expect(result.current.open).toBe(true);
  });
});
