/**
 * MOST — persisted column widths and order, and the symbol row menu opened by
 * right-click or Shift+F10. useFunction and the router are mocked; nothing
 * touches the sidecar.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
vi.mock("@/lib/useFunction", () => ({
  useFunction: () => mockReturn.current,
}));
vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

import { MOSTPane } from "./MOST";

function makeRow(over: Record<string, unknown> = {}) {
  return {
    symbol: "NVDA",
    name: "NVIDIA",
    asset_class: "equity",
    exchange: "NASDAQ",
    last: 198.45,
    volume: 310_000_000,
    dollar_volume: 198.45 * 310_000_000,
    change_pct: 2.1,
    quote_state: "live",
    ...over,
  };
}

function mockOk(rows: unknown[]) {
  mockReturn.current = {
    state: "ok",
    data: {
      data: {
        status: "ok",
        rows,
        universe: rows.map((r) => (r as { symbol: string }).symbol),
        universe_size: rows.length,
        live: true,
        as_of: "2026-06-08T10:11:28.250007+00:00",
      },
      metadata: { live: true },
      sources: ["yfinance"],
      elapsed_ms: 120,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
  localStorage.clear();
});

/** Column labels from the Columns menu, in display order (from the "later" move buttons). Opens the menu only when it is closed. */
async function menuLabelOrder(): Promise<string[]> {
  if (!screen.queryByRole("group", { name: "Visible columns" })) {
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  }
  const group = await screen.findByRole("group", { name: "Visible columns" });
  return within(group)
    .getAllByRole("button", { name: /later$/ })
    .map((b) =>
      (b.getAttribute("aria-label") ?? "").replace(/^Move /, "").replace(/ later$/, ""),
    );
}

function colWidthFor(label: string): string {
  const headers = screen
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.replace(/[▲▼⇅]/g, "").trim() ?? "");
  const idx = headers.indexOf(label);
  const cols = document.querySelectorAll("table colgroup col");
  return idx >= 0 ? ((cols[idx] as HTMLElement | undefined)?.style.width ?? "") : "";
}

describe("MOST — persisted layout", () => {
  it("keeps a dragged column width and the moved column order after a remount", async () => {
    mockOk([makeRow()]);
    const first = render(<MOSTPane code="MOST" />);
    await screen.findByRole("button", { name: "Open DES for NVDA" });
    const handle = first.container.querySelector<HTMLElement>('[data-resize-key="last"]');
    expect(handle).not.toBeNull();
    fireEvent.mouseDown(handle!, { clientX: 100 });
    fireEvent(window, new MouseEvent("mousemove", { clientX: 160 }));
    fireEvent.mouseUp(window);
    // The Last column starts at its declared width (96px); a 60px drag adds to it.
    expect(colWidthFor("Last")).toBe("156px");

    const before = await menuLabelOrder();
    expect(before.indexOf("Vol")).toBeGreaterThan(before.indexOf("Δ %"));
    fireEvent.click(screen.getByRole("button", { name: "Move Vol earlier" }));
    const moved = await menuLabelOrder();
    expect(moved.indexOf("Vol")).toBeLessThan(moved.indexOf("Δ %"));

    await waitFor(() => {
      const map = JSON.parse(localStorage.getItem("showme.grid.layout") ?? "{}");
      expect(map.most?.widths?.last).toBe(156);
      expect(map.most?.order).toEqual(moved.map(labelToKey));
    });
    first.unmount();

    mockOk([makeRow()]);
    render(<MOSTPane code="MOST" />);
    await screen.findByRole("button", { name: "Open DES for NVDA" });
    expect(colWidthFor("Last")).toBe("156px");
    expect(await menuLabelOrder()).toEqual(moved);
  });

  it("resets the saved widths and order", async () => {
    mockOk([makeRow()]);
    const { container } = render(<MOSTPane code="MOST" />);
    await screen.findByRole("button", { name: "Open DES for NVDA" });
    const handle = container.querySelector<HTMLElement>('[data-resize-key="last"]');
    fireEvent.mouseDown(handle!, { clientX: 100 });
    fireEvent(window, new MouseEvent("mousemove", { clientX: 160 }));
    fireEvent.mouseUp(window);
    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    await waitFor(() => expect(colWidthFor("Last")).not.toBe("156px"));
    await waitFor(() => {
      const map = JSON.parse(localStorage.getItem("showme.grid.layout") ?? "{}");
      expect(map.most).toEqual({ widths: {}, order: [] });
    });
  });
});

describe("MOST — symbol row menu", () => {
  it("opens the row menu on right-click", async () => {
    mockOk([makeRow()]);
    render(<MOSTPane code="MOST" />);
    const symbol = await screen.findByRole("button", { name: "Open DES for NVDA" });
    fireEvent.contextMenu(symbol.closest("tr")!, { clientX: 200, clientY: 160 });
    const menu = screen.getByRole("menu", { name: "Actions for NVDA" });
    expect(
      within(menu).getByRole("menuitem", { name: "Open in GP chart" }),
    ).toBeInTheDocument();
    expect(
      within(menu).getByRole("menuitem", { name: "Backtest this symbol (BTFW)" }),
    ).toBeInTheDocument();
  });

  it("opens the row menu from the keyboard with Shift+F10", async () => {
    mockOk([makeRow()]);
    render(<MOSTPane code="MOST" />);
    const symbol = await screen.findByRole("button", { name: "Open DES for NVDA" });
    fireEvent.keyDown(symbol.closest("td")!, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu", { name: "Actions for NVDA" })).toBeInTheDocument();
  });
});

/** Maps a Columns menu label back to its column key, for the stored-order assertion. */
function labelToKey(label: string): string {
  const map: Record<string, string> = {
    Name: "name",
    Class: "asset_class",
    Venue: "exchange",
    Last: "last",
    "Δ %": "change_pct",
    Vol: "volume",
    "$ Vol": "dollar_volume",
    State: "quote_state",
  };
  return map[label] ?? label;
}
