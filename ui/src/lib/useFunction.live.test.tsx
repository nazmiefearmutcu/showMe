import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaneVisibilityContext } from "./pane-visibility";
import { functionLiveInterval } from "./function-live-policy";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./functions", async () => ({ ...await vi.importActual<typeof import("./functions")>("./functions"), runFunction: run }));
import { useFunction } from "./useFunction";

const payload = (n: number) => ({ data: { value: n }, metadata: {}, sources: [], warnings: [] });
async function advance(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => { vi.useFakeTimers(); run.mockReset().mockResolvedValue(payload(1)); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("automatic function display updates", () => {
  it("updates after settling, retaining displayed data during the next request", async () => {
    const hook = renderHook(() => useFunction({ code: "MAP" }));
    await advance();
    expect(hook.result.current.data?.data).toEqual({ value: 1 });
    let finish!: (value: unknown) => void;
    run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await advance(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(hook.result.current.state).toBe("refreshing");
    expect(hook.result.current.data?.data).toEqual({ value: 1 });
    await advance(180_000);
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => finish(payload(2)));
    await advance(59_999);
    expect(run).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("queues one explicit invalidation while a request is pending", async () => {
    let finish!: (value: unknown) => void;
    run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const hook = renderHook(() => useFunction({ code: "MAP" }));
    act(() => { hook.result.current.refetch(); hook.result.current.refetch(); });
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => finish(payload(2)));
    await advance();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("preserves last-good data when the provider reports an unavailable payload", async () => {
    const hook = renderHook(() => useFunction({ code: "MAP" }));
    await advance();
    run.mockResolvedValueOnce({ ...payload(0), data: { status: "provider_unavailable", reason: "Offline" } });
    await advance(60_000);
    expect(hook.result.current.state).toBe("error");
    expect(hook.result.current.data?.data).toEqual({ value: 1 });
    expect(hook.result.current.error?.message).toBe("Offline");
  });

  it("pauses when a pane is out of view and catches up once when it returns", async () => {
    let visible = true;
    const wrapper = ({ children }: { children: ReactNode }) => <PaneVisibilityContext.Provider value={visible}>{children}</PaneVisibilityContext.Provider>;
    const hook = renderHook(() => useFunction({ code: "MAP" }), { wrapper });
    await advance();
    visible = false;
    hook.rerender();
    await advance(180_000);
    expect(run).toHaveBeenCalledTimes(1);
    visible = true;
    hook.rerender();
    await advance();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("backs off errors and restores the normal cadence after recovery", async () => {
    run.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    const hook = renderHook(() => useFunction({ code: "MAP" }));
    await advance();
    expect(hook.result.current.state).toBe("error");
    await advance(119_999);
    expect(run).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(run).toHaveBeenCalledTimes(2);
    await advance(239_999);
    expect(run).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(run).toHaveBeenCalledTimes(3);
    await advance(60_000);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it.each(["CDE", "EXEC", "ASK", "AGENT", "TLDR", "PORT_OPT", "UNKNOWN"])("never periodically repeats %s", async code => {
    renderHook(() => useFunction({ code }));
    await advance(7_200_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps slow reference cadence and does not duplicate a native polling owner", async () => {
    renderHook(() => useFunction({ code: "DES" }));
    renderHook(() => useFunction({ code: "WEI" }));
    await advance(300_000);
    expect(run).toHaveBeenCalledTimes(2);
    await advance(3_300_000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("only permits audited read actions", () => {
    expect(functionLiveInterval("BQUANT")).toBe(60_000);
    expect(functionLiveInterval("VCAP", { action: "query" })).toBe(3_600_000);
    expect(functionLiveInterval("MAP", { action: "delete" })).toBeNull();
    expect(functionLiveInterval("MAP", { execute_functions: true })).toBeNull();
    expect(functionLiveInterval("LOTS", { action: "sell" })).toBeNull();
    expect(functionLiveInterval("FXGO", { qty: 1 })).toBeNull();
    expect(functionLiveInterval("LOTS", { action: "summary" })).toBe(30_000);
    expect(functionLiveInterval("MAP", { execute_functions: "true" })).toBeNull();
  });
});
