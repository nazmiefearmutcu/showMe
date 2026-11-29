/**
 * WATCH — persisted sort, reset layout and row actions.
 *
 * Real lib/watchlist store (localStorage), live quote hook mocked, no network.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WATCHPane } from "./WATCH";
import * as marketData from "@/lib/market-data";
import * as store from "@/lib/store";
import * as router from "@/lib/router";
import { addSymbol, clearWatchlist, resetWatchlistStoreForTests } from "@/lib/watchlist";

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async () => ({ data: { ohlcv: [] } })),
}));
vi.mock("@/lib/tauri", () => ({ isInTauri: () => false, invoke: vi.fn() }));
vi.mock("@/lib/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/router")>();
  return { ...actual, navigate: vi.fn() };
});

beforeEach(async () => {
  resetWatchlistStoreForTests();
  localStorage.clear();
  await clearWatchlist();
  vi.spyOn(marketData, "useLiveQuotes").mockImplementation(((symbols: string[]) =>
    Object.fromEntries(
      symbols.map((symbol) => [
        symbol,
        {
          symbol,
          price: 100,
          changePct: 1.5,
          snapshot: { symbol, volume: 1000 },
          loading: false,
          refreshing: false,
          error: null,
          source: "test",
          sourceKind: "snapshot",
          transportState: "idle",
          fetchedAt: null,
          freshnessMs: null,
          stale: false,
          lastTick: null,
          lastTickAt: null,
          refetch: vi.fn(),
        },
      ]),
    )) as never);
  vi.spyOn(store, "useAppStore").mockImplementation(((
    selector: (s: { sidecarStatus: string; functionIndex: unknown[] }) => unknown,
  ) => selector({ sidecarStatus: "healthy", functionIndex: [] })) as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("WATCH — layout persistence", () => {
  it("opens sorted by notional, largest first, by default", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    const header = await screen.findByRole("columnheader", { name: /Notional/ });
    expect(header).toHaveAttribute("aria-sort", "descending");
  });

  it("persists a chosen sort per list and restores it on the next mount", async () => {
    await addSymbol("AAPL");
    const first = render(<WATCHPane code="WATCH" symbol={undefined} />);
    fireEvent.click(await screen.findByRole("columnheader", { name: /Symbol/ }));
    await waitFor(() => {
      const raw = localStorage.getItem("showme.watch.sort");
      expect(raw).toContain("symbol");
    });
    first.unmount();
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    const header = await screen.findByRole("columnheader", { name: /Symbol/ });
    expect(header.getAttribute("aria-sort")).not.toBe("none");
  });

  it("reset layout clears hidden columns and the persisted sort", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    fireEvent.click(await screen.findByRole("columnheader", { name: /Symbol/ }));
    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    await waitFor(() => {
      const map = JSON.parse(localStorage.getItem("showme.watch.sort") ?? "{}") as Record<
        string,
        unknown
      >;
      expect(Object.keys(map)).toEqual([]);
    });
    expect(
      (await screen.findByRole("columnheader", { name: /Notional/ })).getAttribute(
        "aria-sort",
      ),
    ).toBe("descending");
  });
});

describe("WATCH — row actions", () => {
  it("opens the chart and backtest panes for a row without a context menu", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open AAPL in chart (GP)" }));
    expect(router.navigate).toHaveBeenCalledWith("/symbol/AAPL/GP");
    fireEvent.click(screen.getByRole("button", { name: "Backtest AAPL (BTFW)" }));
    expect(router.navigate).toHaveBeenCalledWith("/symbol/AAPL/BTFW");
  });
});
