import { describe, expect, it } from "vitest";
import {
  addPanel,
  addSymbolToPanel,
  boardSymbols,
  defaultBoard,
  editPanel,
  MARKET_BOARD_STORAGE_KEY,
  MAX_BOARD_SYMBOLS,
  MAX_PANEL_SYMBOLS,
  fitSymbolBudget,
  normalizeBoardSymbol,
  panelsInColumn,
  parseBoard,
  readStoredBoard,
  removePanel,
  removeSymbolFromPanel,
  resetBoard,
  setColumnSizes,
  setColumnWeights,
  writeStoredBoard,
  type BoardStorage,
  type DefaultPanelSpec,
} from "./market-panels";

const DEFAULTS: DefaultPanelSpec[] = [
  {
    id: "index-americas",
    title: "World indices · Americas",
    symbols: ["^GSPC", "^DJI"],
    column: 0,
  },
  {
    id: "basket-india",
    title: "India NSE large caps",
    symbols: ["RELIANCE.NS", "TCS.NS", "RELIANCE.NS"],
    column: 1,
  },
  { id: "basket-japan", title: "Japan TSE large caps", symbols: ["7203.T"], column: 2 },
  { id: "basket-korea", title: "Korea KRX large caps", symbols: ["005930.KS"], column: 2 },
];

function memoryStorage(
  initial: Record<string, string> = {},
): BoardStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

const throwingStorage: BoardStorage = {
  getItem: () => {
    throw new Error("SecurityError: storage blocked");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
};

describe("market board model", () => {
  it("builds the default board from the catalogue with equal splits and deduplicated symbols", () => {
    const board = defaultBoard(DEFAULTS);
    expect(board.version).toBe(1);
    expect(board.panels.map((p) => p.id)).toEqual(DEFAULTS.map((d) => d.id));
    expect(board.panels[1].symbols).toEqual(["RELIANCE.NS", "TCS.NS"]);
    expect(board.columnSizes.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 9);
    const column2 = panelsInColumn(board, 2);
    expect(column2.reduce((s, p) => s + p.weight, 0)).toBeCloseTo(1, 9);
    expect(column2[0].weight).toBeCloseTo(0.5, 9);
  });

  it("keeps every default panel's symbols, so the board never invents a ticker", () => {
    const board = defaultBoard(DEFAULTS);
    expect(boardSymbols(board)).toEqual([
      "^GSPC",
      "^DJI",
      "RELIANCE.NS",
      "TCS.NS",
      "7203.T",
      "005930.KS",
    ]);
  });

  it("adds, edits and removes panels; an empty title is refused, not saved as blank", () => {
    let board = defaultBoard(DEFAULTS);
    const added = addPanel(
      board,
      { title: "  My watch  ", column: 1, symbols: ["aapl", "AAPL", "msft"] },
      () => "custom-1",
    );
    expect(added.error).toBeUndefined();
    board = added.board;
    const custom = board.panels.find((p) => p.id === "custom-1");
    expect(custom?.title).toBe("My watch");
    expect(custom?.symbols).toEqual(["AAPL", "MSFT"]);
    expect(custom?.column).toBe(1);

    expect(addPanel(board, { title: "   " }).error).toBe("empty_title");
    expect(editPanel(board, "custom-1", { title: "" }).error).toBe("empty_title");

    const edited = editPanel(board, "custom-1", { title: "Renamed", symbols: ["NVDA"] });
    expect(edited.board.panels.find((p) => p.id === "custom-1")).toMatchObject({
      title: "Renamed",
      symbols: ["NVDA"],
    });

    const removed = removePanel(edited.board, "custom-1");
    expect(removed.board.panels.some((p) => p.id === "custom-1")).toBe(false);
    expect(removePanel(removed.board, "custom-1").error).toBe("missing");
  });

  it("refuses to exceed the panel limit", () => {
    const many = Array.from({ length: 24 }, (_, i) => ({
      id: `p${i}`,
      title: `P${i}`,
      symbols: [],
      column: i % 3,
    }));
    const full = defaultBoard(many);
    expect(addPanel(full, { title: "one more" }).error).toBe("limit");
  });

  it("validates symbols: invalid tickers and duplicates are named errors, nothing is silently kept", () => {
    const board = defaultBoard(DEFAULTS);
    expect(normalizeBoardSymbol("  brk-b ")).toBe("BRK-B");
    expect(normalizeBoardSymbol("bad symbol!")).toBeNull();
    expect(normalizeBoardSymbol("")).toBeNull();
    expect(addSymbolToPanel(board, "basket-japan", "not valid!!").error).toBe("invalid");
    expect(addSymbolToPanel(board, "basket-japan", "7203.t").error).toBe("duplicate");
    const ok = addSymbolToPanel(board, "basket-japan", "6758.t");
    expect(ok.board.panels.find((p) => p.id === "basket-japan")?.symbols).toEqual([
      "7203.T",
      "6758.T",
    ]);
    expect(addSymbolToPanel(board, "missing", "AAPL").error).toBe("missing");
    expect(
      removeSymbolFromPanel(ok.board, "basket-japan", "6758.T").board.panels.find(
        (p) => p.id === "basket-japan",
      )?.symbols,
    ).toEqual(["7203.T"]);
  });

  it("caps a panel at the per-panel symbol limit", () => {
    const symbols = Array.from({ length: MAX_PANEL_SYMBOLS }, (_, i) => `S${i}`);
    const board = defaultBoard([{ id: "full", title: "Full", symbols, column: 0 }]);
    expect(addSymbolToPanel(board, "full", "EXTRA").error).toBe("limit");
  });

  it("reset returns exactly the default board, discarding edits", () => {
    const board = addPanel(
      defaultBoard(DEFAULTS),
      { title: "Scratch" },
      () => "scratch",
    ).board;
    expect(resetBoard(DEFAULTS)).toEqual(defaultBoard(DEFAULTS));
    expect(resetBoard(DEFAULTS).panels.some((p) => p.id === "scratch")).toBe(false);
    expect(board.panels.length).toBe(DEFAULTS.length + 1);
  });

  it("applies splitter sizes and weights and keeps them normalized", () => {
    const board = defaultBoard(DEFAULTS);
    const sized = setColumnSizes(board, [2, 1, 1]);
    expect(sized.columnSizes).toEqual([0.5, 0.25, 0.25]);
    const weighted = setColumnWeights(board, 2, [3, 1]);
    expect(panelsInColumn(weighted, 2).map((p) => p.weight)).toEqual([0.75, 0.25]);
    expect(setColumnSizes(board, [0, 1, 1]).columnSizes).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });
});

describe("market board total symbol budget", () => {
  /** A board that already polls exactly MAX_BOARD_SYMBOLS distinct symbols across several panels. */
  function fullBoard() {
    const symbols = Array.from({ length: MAX_BOARD_SYMBOLS }, (_, i) => `S${i}`);
    const panels = [];
    for (let i = 0; i < symbols.length; i += MAX_PANEL_SYMBOLS) {
      panels.push({
        id: `p${i}`,
        title: `Panel ${i}`,
        symbols: symbols.slice(i, i + MAX_PANEL_SYMBOLS),
        column: (i / MAX_PANEL_SYMBOLS) % 3,
      });
    }
    return defaultBoard(panels);
  }

  it("refuses a new symbol once the board already polls the budget, and names why", () => {
    const board = fullBoard();
    expect(boardSymbols(board)).toHaveLength(MAX_BOARD_SYMBOLS);
    // p120 holds 30 symbols, so only the board-wide budget can refuse this one.
    const edit = addSymbolToPanel(board, "p120", "NEWONE");
    expect(edit.error).toBe("board_limit");
    expect(edit.board).toBe(board);
  });

  it("still accepts a symbol that is already on the board, since it adds no new poll", () => {
    const board = fullBoard();
    const edit = addSymbolToPanel(board, "p120", "S0");
    expect(edit.error).toBeUndefined();
    expect(boardSymbols(edit.board)).toHaveLength(MAX_BOARD_SYMBOLS);
  });

  it("refuses a new panel or an edit that would push the board past the budget", () => {
    const board = fullBoard();
    const p120 = board.panels.find((p) => p.id === "p120")!.symbols;
    expect(addPanel(board, { title: "Extra", symbols: ["EXTRA1"] }).error).toBe("board_limit");
    expect(editPanel(board, "p120", { symbols: [...p120, "EXTRA1"] }).error).toBe("board_limit");
    expect(editPanel(board, "p120", { symbols: p120 }).error).toBeUndefined();
  });

  it("trims a stored board that exceeds the budget, keeping panel order", () => {
    const stored = fullBoard();
    const overfull = {
      ...stored,
      panels: [...stored.panels, { id: "x", title: "Extra", symbols: ["EXTRA1", "EXTRA2"], column: 0, weight: 1 }],
    };
    const trimmed = fitSymbolBudget(overfull.panels);
    expect(new Set(trimmed.flatMap((p) => p.symbols)).size).toBe(MAX_BOARD_SYMBOLS);
    expect(trimmed[trimmed.length - 1].symbols).toEqual([]);
  });
});

describe("market board persistence", () => {
  it("round-trips a board through storage", () => {
    const storage = memoryStorage();
    const board = setColumnSizes(defaultBoard(DEFAULTS), [0.4, 0.3, 0.3]);
    expect(writeStoredBoard(board, storage)).toBe(true);
    expect(storage.data[MARKET_BOARD_STORAGE_KEY]).toBeDefined();
    expect(readStoredBoard(storage)).toEqual(board);
  });

  it("returns null for missing, corrupt or foreign data, so the defaults take over", () => {
    expect(readStoredBoard(memoryStorage())).toBeNull();
    expect(
      readStoredBoard(memoryStorage({ [MARKET_BOARD_STORAGE_KEY]: "{not json" })),
    ).toBeNull();
    expect(
      readStoredBoard(
        memoryStorage({
          [MARKET_BOARD_STORAGE_KEY]: JSON.stringify({ version: 9, panels: [] }),
        }),
      ),
    ).toBeNull();
    expect(
      readStoredBoard(
        memoryStorage({
          [MARKET_BOARD_STORAGE_KEY]: JSON.stringify({
            version: 1,
            panels: [{ id: "a", title: 3 }],
          }),
        }),
      ),
    ).toBeNull();
  });

  it("survives blocked storage: reads yield null and writes report false, never throw", () => {
    expect(readStoredBoard(throwingStorage)).toBeNull();
    expect(writeStoredBoard(defaultBoard(DEFAULTS), throwingStorage)).toBe(false);
    expect(readStoredBoard(null)).toBeNull();
    expect(writeStoredBoard(defaultBoard(DEFAULTS), null)).toBe(false);
  });

  it("parses an empty or partial stored board into a valid one", () => {
    const parsed = parseBoard({
      version: 1,
      panels: [
        { id: "x", title: "X", symbols: ["aapl", "bad!", "AAPL"], column: 7, weight: -1 },
      ],
      columnSizes: [1],
    });
    expect(parsed?.panels[0]).toMatchObject({ symbols: ["AAPL"], column: 2 });
    expect(parsed?.columnSizes).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });
});
