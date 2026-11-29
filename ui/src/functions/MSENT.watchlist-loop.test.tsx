/**
 * MSENT with the REAL watchlist store (not mocked): mounting must not reload the watchlist from its
 * own change listener. That loop (load -> publish -> listener -> load ...) ran as an endless chain of
 * microtasks outside Tauri and froze the whole page, so a macrotask after mount never ran.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { saveWatchlist, watchlistSnapshot } from "@/lib/watchlist";
import { MSENTPane } from "./MSENT";

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({ state: "loading", data: null, error: null, refetch: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("MSENT watchlist subscription", () => {
  it("mounts with the real watchlist store and lets a macrotask run (no reload loop)", async () => {
    localStorage.setItem("showme.watchlist", JSON.stringify({ rows: [{ symbol: "AAPL" }] }));
    render(<MSENTPane code="MSENT" />);
    // If the listener reloaded the watchlist, the microtask chain would never yield and this
    // timer would never fire: the test would time out instead of passing.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(watchlistSnapshot()?.map((r) => r.symbol)).toEqual(["AAPL"]);
  }, 5000);

  it("follows a watchlist change published elsewhere", async () => {
    render(<MSENTPane code="MSENT" />);
    await act(async () => {
      await saveWatchlist([{ symbol: "NVDA" } as never]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(watchlistSnapshot()?.map((r) => r.symbol)).toEqual(["NVDA"]);
  }, 5000);
});
