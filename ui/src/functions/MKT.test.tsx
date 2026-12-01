/**
 * MKT board: default panels, honest gaps, persisted layout, reset and blocked storage.
 * The catalogue and the live quotes are mocked; nothing touches the sidecar or the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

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
import { MARKET_BOARD_STORAGE_KEY } from "@/lib/market-panels";

const PANELS = [
  {
    id: "index-americas",
    title: "World indices · Americas",
    kind: "index",
    column: 0,
    symbols: ["^GSPC", "^DJI"],
    names: { "^GSPC": "S&P 500", "^DJI": "Dow Jones" },
    source: "WEI",
  },
  {
    id: "basket-india",
    title: "India NSE large caps",
    kind: "basket",
    column: 1,
    symbols: ["RELIANCE.NS", "TCS.NS"],
    names: { "RELIANCE.NS": "Reliance Industries", "TCS.NS": "TCS" },
    source: "ASIA",
  },
  {
    id: "basket-japan",
    title: "Japan TSE large caps",
    kind: "basket",
    column: 2,
    symbols: ["7203.T"],
    names: { "7203.T": "Toyota" },
    source: "ASIA",
  },
];

function renderPane() {
  return render(<MKTPane code="MKT" />);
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
    "^GSPC": {
      symbol: "^GSPC",
      price: 5123.45,
      changePct: 0.42,
      source: "yahoo_chart",
      fetchedAt: Date.now() - 4000,
      transportState: "live",
    },
    "^DJI": {
      symbol: "^DJI",
      price: null,
      changePct: null,
      source: null,
      fetchedAt: null,
      transportState: "offline",
    },
    "RELIANCE.NS": {
      symbol: "RELIANCE.NS",
      price: 2900.5,
      changePct: -1.1,
      source: "yahoo_chart",
      fetchedAt: Date.now() - 90_000,
      transportState: "stale",
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MKT board", () => {
  it("lays the default panels out in three columns with a splitter between each pair", () => {
    renderPane();
    const board = screen.getByTestId("mkt-board");
    const columns = board.querySelectorAll("section.mkt-column");
    expect(columns).toHaveLength(3);
    expect(
      within(columns[0] as HTMLElement).getByText("World indices · Americas"),
    ).toBeTruthy();
    expect(
      within(columns[1] as HTMLElement).getByText("India NSE large caps"),
    ).toBeTruthy();
    expect(
      within(columns[2] as HTMLElement).getByText("Japan TSE large caps"),
    ).toBeTruthy();
    expect(
      screen.getAllByRole("separator", { name: /Resize Column|Resize .* and/ }).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("shows a missing price as a gap, never as zero", () => {
    renderPane();
    const dji = document.querySelector('tr[data-symbol="^DJI"]') as HTMLElement;
    expect(within(dji).getAllByText("—").length).toBeGreaterThanOrEqual(2);
    expect(dji.querySelector('td[data-gap="true"]')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/\b0\.00\b/);
  });

  it("states each panel's transport and the source and age of its last good quote", () => {
    renderPane();
    const world = document.querySelector(
      'article[data-panel="index-americas"]',
    ) as HTMLElement;
    expect(within(world).getByText("Partly live").getAttribute("data-transport")).toBe(
      "partial",
    );
    expect(within(world).getByText(/Source: yahoo_chart/)).toBeTruthy();
    expect(within(world).getByText("just now")).toBeTruthy();
    const india = document.querySelector(
      'article[data-panel="basket-india"]',
    ) as HTMLElement;
    expect(within(india).getByText(/Source: yahoo_chart/)).toBeTruthy();
    const japan = document.querySelector(
      'article[data-panel="basket-japan"]',
    ) as HTMLElement;
    expect(within(japan).getByText(/awaiting first quote/)).toBeTruthy();
  });

  it("adds a panel inline, saves it to storage and shows it", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "+ Panel" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "My basket" } });
    fireEvent.change(screen.getByLabelText("Symbols (comma separated)"), {
      target: { value: "nvda, aapl, bad!!" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add panel" }));
    expect(screen.getByText("My basket")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toMatch(/Skipped invalid: bad!!/);
    const stored = JSON.parse(localStorage.getItem(MARKET_BOARD_STORAGE_KEY) ?? "{}");
    expect(
      stored.panels.find((p: { title: string }) => p.title === "My basket").symbols,
    ).toEqual(["NVDA", "AAPL"]);
  });

  it("refuses an invalid ticker typed into a panel and says why", () => {
    renderPane();
    const input = document.querySelector(
      'form[class="mkt-add-symbol"] input#basket-japan-add',
    ) as HTMLInputElement;
    expect(input).toBeTruthy();
    fireEvent.change(input, { target: { value: "not valid!!" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(screen.getByRole("status").textContent).toMatch(/not a valid ticker/);
    expect(document.querySelector('tr[data-symbol="not valid!!"]')).toBeNull();
  });

  it("restores a saved layout on the next visit", () => {
    localStorage.setItem(
      MARKET_BOARD_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        columnSizes: [0.2, 0.5, 0.3],
        panels: [
          { id: "mine", title: "Saved panel", symbols: ["MSFT"], column: 2, weight: 1 },
        ],
      }),
    );
    renderPane();
    expect(screen.getByText("Saved panel")).toBeTruthy();
    expect(screen.queryByText("India NSE large caps")).toBeNull();
    const columns = document.querySelectorAll("section.mkt-column");
    expect((columns[2] as HTMLElement).textContent).toContain("Saved panel");
  });

  it("resets to the defaults only after a second click, and writes the defaults back", () => {
    localStorage.setItem(
      MARKET_BOARD_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        columnSizes: [1, 1, 1],
        panels: [{ id: "mine", title: "Scratch", symbols: [], column: 0, weight: 1 }],
      }),
    );
    renderPane();
    const reset = screen.getByRole("button", { name: "Reset layout" });
    fireEvent.click(reset);
    expect(screen.getByRole("button", { name: "Confirm reset" })).toBeTruthy();
    expect(screen.getByText("Scratch")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(screen.queryByText("Scratch")).toBeNull();
    expect(screen.getByText("India NSE large caps")).toBeTruthy();
    const stored = JSON.parse(localStorage.getItem(MARKET_BOARD_STORAGE_KEY) ?? "{}");
    expect(stored.panels.map((p: { id: string }) => p.id)).toEqual(PANELS.map((p) => p.id));
  });

  it("moves a column splitter with the arrow keys and saves the new sizes", () => {
    renderPane();
    const splitter = screen.getByRole("separator", {
      name: "Resize Column 1 and Column 2",
    });
    const before = Number(splitter.getAttribute("aria-valuenow"));
    fireEvent.keyDown(splitter, { key: "ArrowRight" });
    const after = Number(splitter.getAttribute("aria-valuenow"));
    expect(after).toBeGreaterThan(before);
    const stored = JSON.parse(localStorage.getItem(MARKET_BOARD_STORAGE_KEY) ?? "{}");
    expect(stored.columnSizes[0]).toBeGreaterThan(1 / 3);
  });

  it("keeps working when storage is blocked: edits show in memory and the pane does not crash", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "+ Panel" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Unsaved" } });
    fireEvent.click(screen.getByRole("button", { name: "Add panel" }));
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });

  it("names the missing catalogue instead of showing an empty board when the defaults fail", () => {
    fnState.current = {
      state: "error",
      data: undefined,
      error: new Error("catalogue offline"),
      refetch: () => undefined,
    };
    renderPane();
    expect(screen.getByText("Default panels unavailable")).toBeTruthy();
  });
});


describe("MKT change formatting", () => {
  it("shows a change that rounds to zero as flat, without a sign", async () => {
    const { formatChange, changeTone } = await import("./MKT");
    expect(formatChange(-0.001)).toBe("0.00%");
    expect(formatChange(0.004)).toBe("0.00%");
    expect(changeTone(-0.001)).toBe("mkt-flat");
    expect(formatChange(-0.006)).toBe("−0.01%");
    expect(changeTone(-0.006)).toBe("mkt-down");
    expect(formatChange(1.234)).toBe("+1.23%");
    expect(formatChange(null)).toBe("—");
  });
});
