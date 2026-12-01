/**
 * Symbol row context menu: routes to panes, stages a backtest, adds and removes
 * list membership through the real watchlist store, and handles keyboard and
 * dismissal. The router is mocked; nothing touches the network.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
import { navigate } from "@/lib/router";
import { SymbolRowMenu } from "./symbol-row-menu";
import {
  addSymbolToList,
  clearWatchlist,
  createWatchlist,
  loadWatchlistStore,
  resetWatchlistStoreForTests,
} from "@/lib/watchlist";
import { useBacktestHandoffStore } from "@/lib/backtest-handoff";

const ANCHOR = { x: 40, y: 60 };

beforeEach(async () => {
  resetWatchlistStoreForTests();
  localStorage.clear();
  await clearWatchlist();
  useBacktestHandoffStore.setState({ pending: null });
  vi.mocked(navigate).mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderMenu(overrides: Partial<Parameters<typeof SymbolRowMenu>[0]> = {}) {
  const onClose = vi.fn();
  const utils = render(
    <SymbolRowMenu symbol="AAPL" anchor={ANCHOR} onClose={onClose} {...overrides} />,
  );
  return { onClose, ...utils };
}

describe("SymbolRowMenu — routing actions", () => {
  it("lists the open-in, backtest and copy actions with the first one focused", () => {
    renderMenu();
    const menu = screen.getByRole("menu", { name: "Actions for AAPL" });
    const items = within(menu)
      .getAllByRole("menuitem")
      .map((b) => b.textContent);
    expect(items.slice(0, 5)).toEqual([
      "Open in DES",
      "Open in GP chart",
      "Open in News",
      "Backtest this symbol (BTFW)",
      "Copy symbol",
    ]);
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Open in DES" }),
    );
  });

  it("opens the company news pane for the symbol and closes", () => {
    const { onClose } = renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in News" }));
    expect(navigate).toHaveBeenCalledWith("/symbol/AAPL/CN");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens the description pane for the symbol", () => {
    renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in DES" }));
    expect(navigate).toHaveBeenCalledWith("/symbol/AAPL/DES");
  });

  it("stages the symbol for the backtest pane and routes there", () => {
    renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Backtest this symbol (BTFW)" }));
    expect(useBacktestHandoffStore.getState().pending?.symbols).toEqual(["AAPL"]);
    expect(navigate).toHaveBeenCalledWith("/symbol/AAPL/BTFW");
  });

  it("copies the symbol to the clipboard", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy symbol" }));
    expect(writeText).toHaveBeenCalledWith("AAPL");
  });
});

describe("SymbolRowMenu — list membership", () => {
  it("adds the symbol to another list and reports the result", async () => {
    const created = await createWatchlist("Tech");
    const onListsChanged = vi.fn();
    renderMenu({ onListsChanged });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add to Tech" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Added AAPL to Tech."),
    );
    const store = await loadWatchlistStore();
    expect(
      store.lists.find((l) => l.id === created?.id)?.rows.map((r) => r.symbol),
    ).toContain("AAPL");
    expect(onListsChanged).toHaveBeenCalled();
    // Once present, the list is shown as already containing the symbol.
    expect(
      await screen.findByRole("menuitem", { name: "Tech (already in list)" }),
    ).toBeDisabled();
  });

  it("offers removal only from lists that hold the symbol", async () => {
    const created = await createWatchlist("Tech");
    await addSymbolToList(created!.id, "AAPL");
    const onRemoveFromList = vi.fn();
    const onListsChanged = vi.fn();
    const { onClose } = renderMenu({ onRemoveFromList, onListsChanged });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Tech" }));
    await waitFor(() => expect(onRemoveFromList).toHaveBeenCalledWith(created!.id, "AAPL"));
    expect(onListsChanged).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("removes the symbol through the store when no override is given", async () => {
    const created = await createWatchlist("Tech");
    await addSymbolToList(created!.id, "AAPL");
    renderMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Tech" }));
    await waitFor(async () => {
      const store = await loadWatchlistStore();
      expect(store.lists.find((l) => l.id === created!.id)?.rows).toEqual([]);
    });
  });
});

describe("SymbolRowMenu — keyboard and dismissal", () => {
  it("moves between items with the arrow keys and wraps", () => {
    renderMenu();
    const menu = screen.getByRole("menu");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Open in GP chart" }),
    );
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    // Up from the first item wraps to the last enabled item.
    const items = within(menu)
      .getAllByRole("menuitem")
      .filter((b) => !(b as HTMLButtonElement).disabled);
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it("closes on Escape", () => {
    const { onClose } = renderMenu();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a press outside the menu but not inside it", () => {
    const { onClose } = renderMenu();
    fireEvent.mouseDown(screen.getByRole("menu"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the menu on screen when the anchor is near the edge", () => {
    renderMenu({ anchor: { x: 99999, y: 99999 } });
    const menu = screen.getByRole("menu");
    const left = parseFloat(menu.style.left);
    const top = parseFloat(menu.style.top);
    expect(left).toBeLessThanOrEqual(window.innerWidth);
    expect(top).toBeLessThanOrEqual(window.innerHeight);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
  });
});
