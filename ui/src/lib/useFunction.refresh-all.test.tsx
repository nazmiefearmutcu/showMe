import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaneVisibilityContext } from "./pane-visibility";
import { refreshRegisteredPanes } from "./refresh-registry";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./functions", async () => ({
  ...(await vi.importActual<typeof import("./functions")>("./functions")),
  runFunction: run,
}));
import { useFunction } from "./useFunction";

const payload = (n: number) => ({
  data: { value: n },
  metadata: {},
  sources: [],
  warnings: [],
});

beforeEach(() => {
  run.mockReset().mockResolvedValue(payload(1));
});
afterEach(() => cleanup());

describe("global refresh of useFunction panes", () => {
  it("refetches a mounted, visible pane when refresh-all runs", async () => {
    renderHook(() => useFunction({ code: "MAP", autoRefreshMs: false }));
    await act(async () => undefined);
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {
      refreshRegisteredPanes();
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("skips a pane that is out of view", async () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <PaneVisibilityContext.Provider value={false}>
        {children}
      </PaneVisibilityContext.Provider>
    );
    renderHook(() => useFunction({ code: "MAP", autoRefreshMs: false }), { wrapper });
    await act(async () => undefined);
    const callsBefore = run.mock.calls.length;
    await act(async () => {
      refreshRegisteredPanes();
    });
    expect(run.mock.calls.length).toBe(callsBefore);
  });

  it("does not refetch a disabled pane", async () => {
    renderHook(() => useFunction({ code: "MAP", enabled: false, autoRefreshMs: false }));
    await act(async () => undefined);
    const callsBefore = run.mock.calls.length;
    await act(async () => {
      refreshRegisteredPanes();
    });
    expect(run.mock.calls.length).toBe(callsBefore);
  });

  it("stops refetching after unmount", async () => {
    const hook = renderHook(() => useFunction({ code: "MAP", autoRefreshMs: false }));
    await act(async () => undefined);
    hook.unmount();
    const callsBefore = run.mock.calls.length;
    refreshRegisteredPanes();
    expect(run.mock.calls.length).toBe(callsBefore);
  });
});
