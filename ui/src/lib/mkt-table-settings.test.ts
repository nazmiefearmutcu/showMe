/**
 * MKT table settings: sorting with gaps last, header cycle, hidden columns, and
 * the debounced persistence (including blocked storage).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MKT_SORT,
  DEFAULT_MKT_TABLE_SETTINGS,
  MKT_TABLE_SETTINGS_KEY,
  describeMktSort,
  mktTableWriter,
  nextSortFor,
  queueMktTableSettings,
  readMktTableSettings,
  resetMktTableSettings,
  sanitizeMktTableSettings,
  sortMktRows,
  toggleMktHidden,
  visibleMktColumns,
  type MktSortableRow,
} from "./mkt-table-settings";

const ROWS: MktSortableRow[] = [
  { symbol: "B.X", name: "Beta", price: 10, changePct: -1.5 },
  { symbol: "A.X", name: "Alpha", price: null, changePct: null },
  { symbol: "C.X", name: "Gamma", price: 30, changePct: 2.25 },
  { symbol: "D.X", name: "Delta", price: 5, changePct: 0 },
];

const symbolsOf = (rows: readonly MktSortableRow[]) => rows.map((r) => r.symbol);

beforeEach(() => {
  localStorage.clear();
  mktTableWriter.cancel();
});

afterEach(() => {
  mktTableWriter.cancel();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("sortMktRows", () => {
  it("keeps board order when no sort is chosen", () => {
    expect(symbolsOf(sortMktRows(ROWS, null))).toEqual(["B.X", "A.X", "C.X", "D.X"]);
  });

  it("sorts change largest first and puts a gap last", () => {
    const sorted = sortMktRows(ROWS, { key: "chg", dir: "descending" });
    expect(symbolsOf(sorted)).toEqual(["C.X", "D.X", "B.X", "A.X"]);
  });

  it("sorts change lowest first and still puts the gap last", () => {
    const sorted = sortMktRows(ROWS, { key: "chg", dir: "ascending" });
    expect(symbolsOf(sorted)).toEqual(["B.X", "D.X", "C.X", "A.X"]);
  });

  it("sorts last price and keeps the gap last in both directions", () => {
    expect(symbolsOf(sortMktRows(ROWS, { key: "last", dir: "descending" }))).toEqual([
      "C.X",
      "B.X",
      "D.X",
      "A.X",
    ]);
    expect(symbolsOf(sortMktRows(ROWS, { key: "last", dir: "ascending" }))).toEqual([
      "D.X",
      "B.X",
      "C.X",
      "A.X",
    ]);
  });

  it("sorts names and symbols as text", () => {
    expect(symbolsOf(sortMktRows(ROWS, { key: "name", dir: "ascending" }))).toEqual([
      "A.X",
      "B.X",
      "D.X",
      "C.X",
    ]);
    expect(symbolsOf(sortMktRows(ROWS, { key: "symbol", dir: "descending" }))).toEqual([
      "D.X",
      "C.X",
      "B.X",
      "A.X",
    ]);
  });

  it("never treats a gap as zero: a zero move sorts above the gap, not among gaps", () => {
    const sorted = sortMktRows(ROWS, { key: "chg", dir: "ascending" });
    expect(sorted[sorted.length - 1].symbol).toBe("A.X");
    expect(sorted.findIndex((r) => r.symbol === "D.X")).toBeLessThan(
      sorted.findIndex((r) => r.symbol === "A.X"),
    );
  });

  it("does not mutate the input rows", () => {
    const copy = [...ROWS];
    sortMktRows(ROWS, { key: "chg", dir: "descending" });
    expect(ROWS).toEqual(copy);
  });
});

describe("nextSortFor (header click cycle)", () => {
  it("starts a new numeric column largest first, and text A to Z", () => {
    expect(nextSortFor(null, "chg")).toEqual({ key: "chg", dir: "descending" });
    expect(nextSortFor(null, "name")).toEqual({ key: "name", dir: "ascending" });
  });

  it("cycles the active column: default, opposite, board order, default", () => {
    let sort = nextSortFor(null, "last");
    expect(sort).toEqual({ key: "last", dir: "descending" });
    sort = nextSortFor(sort, "last");
    expect(sort).toEqual({ key: "last", dir: "ascending" });
    sort = nextSortFor(sort, "last");
    expect(sort).toBeNull();
    sort = nextSortFor(sort, "last");
    expect(sort).toEqual({ key: "last", dir: "descending" });
  });

  it("moves to another column with that column's default direction", () => {
    expect(nextSortFor({ key: "chg", dir: "ascending" }, "name")).toEqual({
      key: "name",
      dir: "ascending",
    });
  });
});

describe("toggleMktHidden and visibleMktColumns", () => {
  it("only name and change can be hidden; symbol, last and remove always show", () => {
    const hiddenAll = toggleMktHidden(
      toggleMktHidden(DEFAULT_MKT_TABLE_SETTINGS, "name"),
      "chg",
    );
    expect(hiddenAll.hidden).toEqual(["name", "chg"]);
    expect(visibleMktColumns(hiddenAll)).toEqual(["symbol", "last"]);
    expect(visibleMktColumns(DEFAULT_MKT_TABLE_SETTINGS)).toEqual([
      "symbol",
      "name",
      "last",
      "chg",
    ]);
  });

  it("showing a hidden column again restores it", () => {
    const hidden = toggleMktHidden(DEFAULT_MKT_TABLE_SETTINGS, "name");
    expect(toggleMktHidden(hidden, "name").hidden).toEqual([]);
  });

  it("hiding the sorted column drops the sort to board order", () => {
    const settings = toggleMktHidden(DEFAULT_MKT_TABLE_SETTINGS, "chg");
    expect(settings.sort).toBeNull();
    expect(settings.hidden).toEqual(["chg"]);
  });
});

describe("sanitizeMktTableSettings", () => {
  it("falls back to the defaults for malformed input", () => {
    expect(sanitizeMktTableSettings(null)).toEqual(DEFAULT_MKT_TABLE_SETTINGS);
    expect(sanitizeMktTableSettings("oops")).toEqual(DEFAULT_MKT_TABLE_SETTINGS);
    expect(sanitizeMktTableSettings([1, 2])).toEqual(DEFAULT_MKT_TABLE_SETTINGS);
  });

  it("keeps an explicit board order and drops unknown keys and duplicates", () => {
    const clean = sanitizeMktTableSettings({
      sort: null,
      hidden: ["name", "name", "symbol", "bogus", 7],
    });
    expect(clean).toMatchObject({ sort: null, hidden: ["name"] });
  });

  it("replaces an invalid sort with the default sort", () => {
    expect(sanitizeMktTableSettings({ sort: { key: "nope", dir: "up" } }).sort).toEqual(
      DEFAULT_MKT_SORT,
    );
  });

  it("drops a stored sort on a hidden column, since that sort could not be seen", () => {
    const clean = sanitizeMktTableSettings({
      sort: { key: "chg", dir: "descending" },
      hidden: ["chg"],
    });
    expect(clean.sort).toBeNull();
    expect(clean.hidden).toEqual(["chg"]);
  });
});

describe("describeMktSort", () => {
  it("names the column and the direction in plain words", () => {
    expect(describeMktSort(DEFAULT_MKT_SORT)).toBe("Chg, largest first");
    expect(describeMktSort({ key: "name", dir: "ascending" })).toBe("Name, A to Z");
    expect(describeMktSort(null)).toBe("board order");
  });
});

describe("persistence", () => {
  it("reads the defaults when nothing is stored", () => {
    expect(readMktTableSettings()).toEqual(DEFAULT_MKT_TABLE_SETTINGS);
  });

  it("writes through the debounced writer and reads the stored value back", () => {
    vi.useFakeTimers();
    try {
      queueMktTableSettings({ sort: { key: "last", dir: "ascending" }, hidden: ["name"] });
      expect(localStorage.getItem(MKT_TABLE_SETTINGS_KEY)).toBeNull();
      expect(readMktTableSettings()).toMatchObject({
        sort: { key: "last", dir: "ascending" },
        hidden: ["name"],
      });
      vi.advanceTimersByTime(300);
      const stored = JSON.parse(localStorage.getItem(MKT_TABLE_SETTINGS_KEY) ?? "{}");
      expect(stored).toMatchObject({ sort: { key: "last", dir: "ascending" }, hidden: ["name"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapses a burst of queued writes into the newest one", () => {
    vi.useFakeTimers();
    try {
      queueMktTableSettings({ sort: { key: "last", dir: "ascending" }, hidden: [] });
      vi.advanceTimersByTime(100);
      // A sort on a hidden column cannot be shown, so the newest choice sorts a visible column.
      queueMktTableSettings({ sort: { key: "last", dir: "descending" }, hidden: ["chg"] });
      vi.advanceTimersByTime(100);
      // The first choice is still inside the quiet window, so nothing is stored yet.
      expect(localStorage.getItem(MKT_TABLE_SETTINGS_KEY)).toBeNull();
      vi.advanceTimersByTime(300);
      expect(JSON.parse(localStorage.getItem(MKT_TABLE_SETTINGS_KEY) ?? "{}")).toMatchObject({
        sort: { key: "last", dir: "descending" },
        hidden: ["chg"],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reset restores the defaults now and drops any pending write", () => {
    vi.useFakeTimers();
    try {
      queueMktTableSettings({ sort: null, hidden: ["name"] });
      vi.advanceTimersByTime(300);
      queueMktTableSettings({ sort: null, hidden: ["chg"] });
      const reset = resetMktTableSettings();
      expect(reset).toEqual(DEFAULT_MKT_TABLE_SETTINGS);
      vi.advanceTimersByTime(300);
      expect(localStorage.getItem(MKT_TABLE_SETTINGS_KEY)).toBeNull();
      expect(readMktTableSettings()).toEqual(DEFAULT_MKT_TABLE_SETTINGS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not crash when storage is blocked; the in-memory settings still apply", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readMktTableSettings()).toEqual(DEFAULT_MKT_TABLE_SETTINGS);
    expect(() => {
      queueMktTableSettings({ sort: null, hidden: [] });
      mktTableWriter.flush();
    }).not.toThrow();
  });

  it("ignores stored garbage and falls back to the defaults", () => {
    localStorage.setItem(MKT_TABLE_SETTINGS_KEY, "{not json");
    expect(readMktTableSettings()).toEqual(DEFAULT_MKT_TABLE_SETTINGS);
  });
});
