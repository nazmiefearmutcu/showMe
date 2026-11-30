/**
 * MKT panel tables: default sort, header sorting, the Columns menu (hide, board
 * order, reset) and the persisted table settings. Quotes and the catalogue are
 * mocked; nothing touches the sidecar or the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

const fnState: { current: unknown } = { current: null };
const quoteMap: { current: Record<string, unknown> } = { current: {} };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => fnState.current,
}));
vi.mock("@/lib/market-data", () => ({
  useLiveQuotes: (symbols: string[]) => {
    const out: Record<string, unknown> = {};
    for (const s of symbols)
      out[s] = quoteMap.current[s] ?? {
        symbol: s,
        price: null,
        changePct: null,
        source: null,
        fetchedAt: null,
        transportState: "idle",
      };
    return out;
  },
}));

import { MKTPane } from "./MKT";
import { MKT_TABLE_SETTINGS_KEY } from "@/lib/mkt-table-settings";

const PANELS = [
  {
    id: "basket-tech",
    title: "Tech basket",
    kind: "basket",
    column: 0,
    symbols: ["AAA", "BBB", "CCC", "DDD"],
    names: { AAA: "Alpha Corp", BBB: "Beta Corp", CCC: "Gamma Corp", DDD: "Delta Corp" },
    source: "BASKET",
  },
];

function quote(symbol: string, price: number | null, changePct: number | null) {
  return {
    symbol,
    price,
    changePct,
    source: price == null ? null : "yahoo_chart",
    fetchedAt: price == null ? null : Date.now() - 1000,
    transportState: price == null ? "offline" : "live",
  };
}

function renderPane() {
  return render(<MKTPane code="MKT" />);
}

function rowOrder(): string[] {
  return Array.from(document.querySelectorAll("tbody tr")).map(
    (tr) => tr.getAttribute("data-symbol") ?? "",
  );
}

function headerButton(label: string): HTMLButtonElement {
  return screen.getByRole("button", { name: new RegExp(`^${label}`) }) as HTMLButtonElement;
}

beforeEach(() => {
  localStorage.clear();
  fnState.current = {
    state: "ok",
    data: {
      data: {
        status: "ok",
        as_of: "2026-11-29T10:00:00+00:00",
        source: "showme default board catalogue",
        panels: PANELS,
      },
    },
    error: undefined,
    refetch: () => undefined,
  };
  quoteMap.current = {
    AAA: quote("AAA", 100, 0.5),
    BBB: quote("BBB", 40, -2.1),
    CCC: quote("CCC", 250, 3.4),
    DDD: quote("DDD", null, null),
  };
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("MKT panel table sorting", () => {
  it("sorts change largest first by default and keeps the gap row last", () => {
    renderPane();
    expect(rowOrder()).toEqual(["CCC", "AAA", "BBB", "DDD"]);
    const chg = headerButton("Chg").closest("th") as HTMLElement;
    expect(chg.getAttribute("aria-sort")).toBe("descending");
    expect(screen.getByText(/Sorted by Chg, largest first/)).toBeTruthy();
  });

  it("sorts by a clicked header and reports it with aria-sort", () => {
    renderPane();
    fireEvent.click(headerButton("Last"));
    expect(rowOrder()).toEqual(["CCC", "AAA", "BBB", "DDD"]);
    const last = headerButton("Last").closest("th") as HTMLElement;
    expect(last.getAttribute("aria-sort")).toBe("descending");
    expect(headerButton("Chg").closest("th")?.getAttribute("aria-sort")).toBe("none");

    fireEvent.click(headerButton("Last"));
    expect(rowOrder()).toEqual(["BBB", "AAA", "CCC", "DDD"]);
    expect(last.getAttribute("aria-sort")).toBe("ascending");
  });

  it("cycles a text column through A to Z, Z to A and back to board order", () => {
    renderPane();
    // Names: Alpha (AAA), Beta (BBB), Delta (DDD), Gamma (CCC).
    fireEvent.click(headerButton("Name"));
    expect(rowOrder()).toEqual(["AAA", "BBB", "DDD", "CCC"]);
    fireEvent.click(headerButton("Name"));
    expect(rowOrder()).toEqual(["CCC", "DDD", "BBB", "AAA"]);
    fireEvent.click(headerButton("Name"));
    expect(rowOrder()).toEqual(["AAA", "BBB", "CCC", "DDD"]);
  });
});

describe("MKT Columns menu", () => {
  it("hides the change column from every panel table and shows it again", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    const menu = screen.getByRole("region", { name: "Table columns and sort" });
    fireEvent.click(within(menu).getByRole("checkbox", { name: "Chg" }));
    expect(screen.queryByRole("button", { name: /^Chg/ })).toBeNull();

    fireEvent.click(within(menu).getByRole("checkbox", { name: "Chg" }));
    expect(headerButton("Chg")).toBeTruthy();
  });

  it("hides the name column", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));
    expect(screen.queryByRole("button", { name: /^Name/ })).toBeNull();
    expect(screen.queryByText("Alpha Corp")).toBeNull();
  });

  it("board order clears the sort and reset restores the default sort and columns", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Chg" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Chg" }));

    fireEvent.click(screen.getByRole("button", { name: "Board order" }));
    expect(rowOrder()).toEqual(["AAA", "BBB", "CCC", "DDD"]);

    fireEvent.click(screen.getByRole("button", { name: "Reset columns" }));
    expect(rowOrder()).toEqual(["CCC", "AAA", "BBB", "DDD"]);
    expect(headerButton("Name")).toBeTruthy();
    expect(headerButton("Chg")).toBeTruthy();
  });

  it("keeps the Reset layout button for the board separate from the column reset", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    expect(screen.getByRole("button", { name: "Reset layout" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reset columns" })).toBeTruthy();
  });
});

describe("MKT table settings persistence", () => {
  it("saves the sort and hidden columns under the settings key after the quiet period", async () => {
    renderPane();
    fireEvent.click(headerButton("Last"));
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));

    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem(MKT_TABLE_SETTINGS_KEY) ?? "{}");
      expect(stored).toMatchObject({
        sort: { key: "last", dir: "descending" },
        hidden: ["name"],
      });
    });
  });

  it("restores the saved sort and hidden columns on the next visit", () => {
    localStorage.setItem(
      MKT_TABLE_SETTINGS_KEY,
      JSON.stringify({ sort: { key: "name", dir: "ascending" }, hidden: ["chg"] }),
    );
    renderPane();
    expect(rowOrder()).toEqual(["AAA", "BBB", "DDD", "CCC"]);
    expect(screen.queryByRole("button", { name: /^Chg/ })).toBeNull();
    const name = headerButton("Name").closest("th") as HTMLElement;
    expect(name.getAttribute("aria-sort")).toBe("ascending");
  });

  it("flushes a pending choice when the pane unmounts", () => {
    const first = renderPane();
    fireEvent.click(headerButton("Last"));
    first.unmount();
    const stored = JSON.parse(localStorage.getItem(MKT_TABLE_SETTINGS_KEY) ?? "{}");
    expect(stored.sort).toEqual({ key: "last", dir: "descending" });
  });

  it("keeps the table working when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    renderPane();
    fireEvent.click(headerButton("Name"));
    expect(rowOrder()).toEqual(["AAA", "BBB", "DDD", "CCC"]);
  });
});

function headerOrder(): string[] {
  return Array.from(document.querySelectorAll("thead th[data-column]")).map(
    (th) => th.getAttribute("data-column") ?? "",
  );
}

describe("MKT column order and width", () => {
  it("moves a column left from the Columns menu and the table header follows", () => {
    renderPane();
    expect(headerOrder()).toEqual(["symbol", "name", "last", "chg"]);
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Last left" }));
    expect(headerOrder()).toEqual(["symbol", "last", "name", "chg"]);
    expect(screen.getByRole("button", { name: "Move Symbol left" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("a move passes a hidden neighbour, so the header order visibly changes", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));
    expect(headerOrder()).toEqual(["symbol", "last", "chg"]);
    fireEvent.click(screen.getByRole("button", { name: "Move Last left" }));
    expect(headerOrder()).toEqual(["last", "symbol", "chg"]);
    // Chg is the last visible column, so moving it right has no visible target.
    expect(screen.getByRole("button", { name: "Move Chg right" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("the footer names the sort only while a sort is active", () => {
    renderPane();
    expect(screen.getByText(/Sorted by Chg, largest first, gaps last/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("button", { name: "Board order" }));
    expect(screen.getByText(/^Board order ·/)).toBeTruthy();
    expect(screen.queryByText(/gaps last/)).toBeNull();
  });

  it("opens the Columns menu on a right-click over the table header", () => {
    renderPane();
    expect(screen.queryByRole("region", { name: "Table columns and sort" })).toBeNull();
    const header = document.querySelector("thead") as HTMLElement;
    fireEvent.contextMenu(header);
    expect(screen.getByRole("region", { name: "Table columns and sort" })).toBeTruthy();
  });

  it("resizes a column with the arrow keys and applies the width to its header", () => {
    renderPane();
    const handle = screen.getByRole("separator", { name: "Resize Name column" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    const nameTh = document.querySelector('thead th[data-column="name"]') as HTMLElement;
    expect(nameTh.style.width).toMatch(/px$/);
    expect(Number.parseInt(nameTh.style.width, 10)).toBeGreaterThanOrEqual(56);
  });

  it("resizes a column by pointer drag, clamped to the allowed range", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 120,
      height: 20,
      top: 0,
      left: 0,
      right: 120,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    renderPane();
    const handle = screen.getByRole("separator", { name: "Resize Chg column" });
    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 160, pointerId: 1 });
    const chgTh = document.querySelector('thead th[data-column="chg"]') as HTMLElement;
    expect(chgTh.style.width).toBe("180px");
    fireEvent.pointerUp(handle, { pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 400, pointerId: 1 });
    expect(chgTh.style.width).toBe("180px");
  });

  it("saves the order and width after the quiet period and restores them on the next visit", async () => {
    const first = renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Last left" }));
    const handle = screen.getByRole("separator", { name: "Resize Name column" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    first.unmount();

    const stored = JSON.parse(localStorage.getItem(MKT_TABLE_SETTINGS_KEY) ?? "{}");
    expect(stored.order).toEqual(["symbol", "last", "name", "chg"]);
    expect(Object.keys(stored.widths)).toEqual(["name"]);

    renderPane();
    expect(headerOrder()).toEqual(["symbol", "last", "name", "chg"]);
    const nameTh = document.querySelector('thead th[data-column="name"]') as HTMLElement;
    expect(nameTh.style.width).toBe(`${stored.widths.name}px`);
  });

  it("reset columns restores the default order and removes the widths", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Chg left" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset columns" }));
    expect(headerOrder()).toEqual(["symbol", "name", "last", "chg"]);
    const nameTh = document.querySelector('thead th[data-column="name"]') as HTMLElement;
    expect(nameTh.style.width).toBe("");
  });
});
