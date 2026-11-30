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
import {
  addSymbol,
  addSymbolToList,
  clearWatchlist,
  createWatchlist,
  DEFAULT_WATCHLIST_ID,
  resetWatchlistStoreForTests,
  setActiveWatchlist,
} from "@/lib/watchlist";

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

describe("WATCH — sort per list", () => {
  it("switching lists shows the new list's saved sort, not the previous list's", async () => {
    await addSymbol("AAPL");
    const second = await createWatchlist("Second");
    if (!second) throw new Error("second list not created");
    await addSymbolToList(second.id, "MSFT");
    // createWatchlist makes the new list active; return to the default list first.
    await setActiveWatchlist(DEFAULT_WATCHLIST_ID);
    localStorage.setItem(
      "showme.watch.sort",
      JSON.stringify({ [DEFAULT_WATCHLIST_ID]: { key: "symbol", dir: "ascending" } }),
    );
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    expect(
      (await screen.findByRole("columnheader", { name: /Symbol/ })).getAttribute("aria-sort"),
    ).toBe("ascending");
    fireEvent.click(await screen.findByRole("button", { name: /^Second/ }));
    await waitFor(() => {
      expect(
        screen.getByRole("columnheader", { name: /Notional/ }).getAttribute("aria-sort"),
      ).toBe("descending");
    });
    // The previous list's symbol sort must not leak into this list.
    expect(screen.getByRole("columnheader", { name: /Symbol/ }).getAttribute("aria-sort")).toBeNull();
  });

  it("keeps a cleared sort cleared after a reload", async () => {
    await addSymbol("AAPL");
    localStorage.setItem(
      "showme.watch.sort",
      JSON.stringify({ [DEFAULT_WATCHLIST_ID]: { key: "", dir: "none" } }),
    );
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    // A cleared sort carries no aria-sort on any header.
    const header = await screen.findByRole("columnheader", { name: /Notional/ });
    expect(header.getAttribute("aria-sort")).toBeNull();
  });
});

describe("WATCH — row actions", () => {
  it("a denied clipboard write is swallowed, not an unhandled rejection", async () => {
    await addSymbol("AAPL");
    const writeText = vi.fn(() => Promise.reject(new Error("denied")));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy symbol AAPL" }));
    expect(writeText).toHaveBeenCalledWith("AAPL");
    await new Promise((resolve) => setTimeout(resolve, 0));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  });

  it("opens the chart and backtest panes for a row without a context menu", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open AAPL in chart (GP)" }));
    expect(router.navigate).toHaveBeenCalledWith("/symbol/AAPL/GP");
    fireEvent.click(screen.getByRole("button", { name: "Backtest AAPL (BTFW)" }));
    expect(router.navigate).toHaveBeenCalledWith("/symbol/AAPL/BTFW");
  });
});

describe("WATCH — debounced sort and hide writes", () => {
  it("does not write the sort on the click, only after the quiet period", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    fireEvent.click(await screen.findByRole("columnheader", { name: /Symbol/ }));
    expect(localStorage.getItem("showme.watch.sort")).toBeNull();
    await waitFor(() => expect(localStorage.getItem("showme.watch.sort")).toContain("symbol"));
  });

  it("writes a pending sort when the pane unmounts inside the quiet period", async () => {
    await addSymbol("AAPL");
    const view = render(<WATCHPane code="WATCH" symbol={undefined} />);
    fireEvent.click(await screen.findByRole("columnheader", { name: /Symbol/ }));
    view.unmount();
    expect(localStorage.getItem("showme.watch.sort")).toContain("symbol");
  });

  it("restores the newest hide choice after a remount", async () => {
    await addSymbol("AAPL");
    const view = render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Notional" }));
    view.unmount();
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    expect(
      screen.queryAllByRole("columnheader").map((h) => h.textContent ?? ""),
    ).not.toContain("Notional");
  });
});
