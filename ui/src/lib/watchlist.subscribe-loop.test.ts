/**
 * Regression (QA 2026-11-29): MSENT and the news held-symbol filter subscribe
 * with a listener that reloads the watchlist. When every load published, the
 * reload re-published and the page froze in an endless microtask loop.
 */
import { afterEach, describe, expect, it } from "vitest";
import { loadWatchlist, saveWatchlist, subscribeWatchlist } from "./watchlist";

describe("watchlist subscribe + reload", () => {
  let unsubscribe: (() => void) | null = null;
  afterEach(() => {
    unsubscribe?.();
    unsubscribe = null;
    localStorage.clear();
  });

  it("a listener that reloads the watchlist settles instead of looping", async () => {
    let calls = 0;
    unsubscribe = subscribeWatchlist(() => {
      calls += 1;
      if (calls > 50) throw new Error("listener loop");
      void loadWatchlist();
    });
    await loadWatchlist();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(calls).toBeLessThanOrEqual(2);
  });

  it("still notifies when the rows really change", async () => {
    let calls = 0;
    await loadWatchlist();
    unsubscribe = subscribeWatchlist(() => {
      calls += 1;
    });
    await saveWatchlist([{ symbol: "AAPL" } as never]);
    expect(calls).toBeGreaterThanOrEqual(1);
  });
});
