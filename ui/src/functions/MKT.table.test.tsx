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
      expect(stored).toEqual({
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
