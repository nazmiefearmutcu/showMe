/**
 * WATCH — named lists, typeahead, column chooser, filter and CSV controls.
 *
 * Runs against the real lib/watchlist store (localStorage, no Tauri) with the
 * live quote hook mocked, so no network is touched.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WATCHPane } from "./WATCH";
import * as marketData from "@/lib/market-data";
import * as store from "@/lib/store";
import {
  addSymbol,
  resetWatchlistStoreForTests,
  clearWatchlist,
  loadWatchlist,
} from "@/lib/watchlist";

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async () => ({ data: { ohlcv: [] } })),
}));

vi.mock("@/lib/tauri", () => ({
  isInTauri: () => false,
  invoke: vi.fn(),
}));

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

describe("WATCH — named lists", () => {
  it("creates a new list, makes it active and starts it empty", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    fireEvent.click(screen.getByRole("button", { name: "+ New" }));
    await waitFor(() => expect(screen.getByLabelText("List name")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("List name"), { target: { value: "Semis" } });
    fireEvent.keyDown(screen.getByLabelText("List name"), { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Semis/ })).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /^Semis/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText("Empty watchlist")).toBeInTheDocument();
  });

  it("requires a second click to delete a list", async () => {
    await addSymbol("AAPL");
    const { createWatchlist } = await import("@/lib/watchlist");
    await createWatchlist("Tech");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: /^Tech/ });
    fireEvent.click(screen.getByRole("button", { name: /^Tech/ }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Tech" }));
    expect(screen.getByRole("button", { name: "Confirm delete Tech" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete Tech" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Tech/ })).toBeNull());
  });
});

describe("WATCH — typeahead", () => {
  it("offers catalog matches for the draft and fills the input on Enter", async () => {
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    const input = screen.getByLabelText("Add symbol to watchlist");
    fireEvent.change(input, { target: { value: "AAP" } });
    const listbox = await screen.findByRole("listbox", { name: "Symbol suggestions" });
    expect(listbox.textContent).toContain("AAPL");
    expect(
      screen.getByText("suggestions from the local symbol catalog"),
    ).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((input as HTMLInputElement).value).toBe("AAPL");
  });

  it("shows no suggestion list while the draft is empty", () => {
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    expect(screen.queryByRole("listbox", { name: "Symbol suggestions" })).toBeNull();
  });
});

describe("WATCH — filter, columns and CSV", () => {
  it("filters rows by symbol text", async () => {
    await addSymbol("AAPL");
    await addSymbol("MSFT");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "MSFT" });
    fireEvent.change(screen.getByLabelText("Filter watchlist rows"), {
      target: { value: "msf" },
    });
    expect(screen.queryByRole("button", { name: "AAPL" })).toBeNull();
    expect(screen.getByRole("button", { name: "MSFT" })).toBeInTheDocument();
  });

  it("hides a column and remembers the choice per list", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Notional" }));
    expect(
      screen.queryAllByRole("columnheader").map((h) => h.textContent ?? ""),
    ).not.toContain("Notional");
    // The hide choice is written after the debounce window, so wait for the stored map.
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem("showme.watch.hiddenColumns") ?? "{}");
      const activeId = Object.keys(saved)[0];
      expect(saved[activeId]).toContain("notional");
    });
  });

  it("imports a CSV file and reports added, duplicate and invalid tickers", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    const file = new File(["symbol\nMSFT\nAAPL\nBAD TICKER\n"], "list.csv", {
      type: "text/csv",
    });
    const input = screen.getByLabelText("Import symbols from CSV") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
    const note = await screen.findByText(/Added 1/);
    expect(note.textContent).toContain("1 already present");
    expect(note.textContent).toContain("1 invalid: BAD TICKER");
    expect((await loadWatchlist()).map((r) => r.symbol)).toEqual(["AAPL", "MSFT"]);
  });
});

describe("WATCH — sorting and refresh controls", () => {
  it("sorts by symbol when its header is clicked", async () => {
    await addSymbol("MSFT");
    await addSymbol("AAPL");
    const { container } = render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    const header = screen.getByRole("columnheader", { name: /Symbol/ });
    fireEvent.click(header);
    const firstRow = container.querySelector("tbody tr");
    expect(firstRow?.textContent).toContain("AAPL");
  });

  it("pauses automatic updates and persists the chosen interval", async () => {
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Auto" }));
    expect(screen.getByRole("button", { name: "Paused" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByText("polling paused")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Refresh interval"), {
      target: { value: "15" },
    });
    expect(localStorage.getItem("showme.watch.refreshSeconds")).toBe("15");
  });
});

describe("WATCH — review fixes", () => {
  it("refuses an invalid typed ticker and explains why", async () => {
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    const input = screen.getByLabelText("Add symbol to watchlist");
    fireEvent.change(input, { target: { value: "bad ticker!" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByText(/is not a valid ticker/);
    expect(await loadWatchlist()).toEqual([]);
  });

  it("undo restores a removed row into its own list after the user switched lists", async () => {
    const {
      createWatchlist,
      setActiveWatchlist,
      loadWatchlistStore: loadStore,
    } = await import("@/lib/watchlist");
    await addSymbol("AAPL");
    const home = (await loadStore()).activeId;
    await createWatchlist("Other");
    await setActiveWatchlist(home);
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    fireEvent.click(screen.getByRole("button", { name: "Remove AAPL from watchlist" }));
    await screen.findByText("Removed AAPL");
    fireEvent.click(screen.getByRole("button", { name: /^Other/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Other/ })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(async () => {
      const store = await loadStore();
      const homeList = store.lists.find((l) => l.id === home);
      expect(homeList?.rows.map((r) => r.symbol)).toEqual(["AAPL"]);
    });
    const store = await loadStore();
    const other = store.lists.find((l) => l.name === "Other");
    expect(other?.rows).toEqual([]);
  });
});

/** Loads the persisted watchlist store (the same store the pane reads). */
async function loadStore() {
  const { loadWatchlistStore } = await import("@/lib/watchlist");
  return loadWatchlistStore();
}

/** Column header labels in display order (sort glyphs stripped). */
function headerLabels(): string[] {
  return screen
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.replace(/[▲▼⇅]/g, "").trim() ?? "");
}

/** Width (px) of the column at `label`, from the grid's colgroup, or "" when it has none. */
function colWidthFor(label: string): string {
  const idx = headerLabels().indexOf(label);
  const cols = document.querySelectorAll("table colgroup col");
  return idx >= 0 ? (cols[idx] as HTMLElement | undefined)?.style.width ?? "" : "";
}

describe("WATCH — column widths, order and row actions", () => {
  it("persists a dragged column width per list and restores it after a remount", async () => {
    await addSymbol("AAPL");
    const first = render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    const handle = first.container.querySelector<HTMLElement>('[data-resize-key="last"]');
    expect(handle).not.toBeNull();
    fireEvent.mouseDown(handle!, { clientX: 100 });
    fireEvent(window, new MouseEvent("mousemove", { clientX: 160 }));
    fireEvent.mouseUp(window);
    expect(colWidthFor("Last")).toBe("170px");
    const listId = (await loadStore()).activeId;
    // The write is debounced; wait for it before the pane unmounts.
    await waitFor(() => {
      const map = JSON.parse(localStorage.getItem("showme.grid.layout") ?? "{}");
      expect(map[listId]?.widths?.last).toBe(170);
    });
    first.unmount();

    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    expect(colWidthFor("Last")).toBe("170px");
  });

  it("moves a column earlier, keeps the order after a remount, and resets it", async () => {
    await addSymbol("AAPL");
    const first = render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    const before = headerLabels();
    expect(before.indexOf("Volume")).toBeGreaterThan(before.indexOf("Tag"));

    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Volume earlier" }));
    await waitFor(() => expect(headerLabels().indexOf("Volume")).toBeLessThan(headerLabels().indexOf("Tag")));
    const listId = (await loadStore()).activeId;
    await waitFor(() => {
      const map = JSON.parse(localStorage.getItem("showme.grid.layout") ?? "{}");
      const order: string[] = map[listId]?.order ?? [];
      expect(order.indexOf("volume")).toBeLessThan(order.indexOf("label"));
    });
    first.unmount();

    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    expect(headerLabels().indexOf("Volume")).toBeLessThan(headerLabels().indexOf("Tag"));

    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    await waitFor(() => expect(headerLabels()).toEqual(before));
    // Back to the declared width (110px for Last), not the dragged one.
    expect(colWidthFor("Last")).toBe("110px");
  });

  it("opens the row menu on right-click and from the keyboard with Shift+F10", async () => {
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    const symbolButton = await screen.findByRole("button", { name: "AAPL" });
    const row = symbolButton.closest("tr")!;
    fireEvent.contextMenu(row, { clientX: 300, clientY: 200 });
    expect(screen.getByRole("menu", { name: "Actions for AAPL" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.keyDown(symbolButton.closest("td")!, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu", { name: "Actions for AAPL" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Open in News" })).toBeInTheDocument();
  });

  it("hands every symbol in the list to the backtest pane", async () => {
    await addSymbol("AAPL");
    await addSymbol("MSFT");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    const { useBacktestHandoffStore } = await import("@/lib/backtest-handoff");
    useBacktestHandoffStore.setState({ pending: null });
    fireEvent.click(screen.getByRole("button", { name: "Open list in BTFW" }));
    expect(useBacktestHandoffStore.getState().pending?.symbols).toEqual(["AAPL", "MSFT"]);
    expect(window.location.hash).toBe("#/symbol/AAPL/BTFW");
  });
});
