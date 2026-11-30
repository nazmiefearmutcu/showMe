/**
 * MKT column order and width: moving a column, resizing it, the visible order it
 * produces, and how stored order and widths are sanitised on the way back in.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MKT_TABLE_SETTINGS,
  MKT_COLUMN_WIDTH_STEP,
  MKT_MAX_COLUMN_WIDTH,
  MKT_MIN_COLUMN_WIDTH,
  MKT_TABLE_SETTINGS_KEY,
  clampMktColumnWidth,
  mktTableWriter,
  moveMktColumn,
  queueMktTableSettings,
  readMktTableSettings,
  resetMktTableSettings,
  resizeMktColumn,
  sanitizeMktTableSettings,
  visibleMktColumns,
  type MktTableSettings,
} from "@/lib/mkt-table-settings";

afterEach(() => {
  mktTableWriter.cancel(MKT_TABLE_SETTINGS_KEY);
  localStorage.clear();
  vi.useRealTimers();
});

describe("moveMktColumn", () => {
  it("moves a column one place left or right and keeps the others in order", () => {
    const moved = moveMktColumn(DEFAULT_MKT_TABLE_SETTINGS, "last", -1);
    expect(moved.order).toEqual(["symbol", "last", "name", "chg"]);
    const back = moveMktColumn(moved, "last", 1);
    expect(back.order).toEqual(["symbol", "name", "last", "chg"]);
  });

  it("does nothing when a column is already at the edge", () => {
    expect(moveMktColumn(DEFAULT_MKT_TABLE_SETTINGS, "symbol", -1)).toBe(
      DEFAULT_MKT_TABLE_SETTINGS,
    );
    expect(moveMktColumn(DEFAULT_MKT_TABLE_SETTINGS, "chg", 1)).toBe(
      DEFAULT_MKT_TABLE_SETTINGS,
    );
  });

  it("keeps the sort, hidden set and widths when a column moves", () => {
    const base: MktTableSettings = {
      sort: { key: "chg", dir: "ascending" },
      hidden: ["name"],
      order: [...DEFAULT_MKT_TABLE_SETTINGS.order],
      widths: { last: 120 },
    };
    const moved = moveMktColumn(base, "chg", -1);
    expect(moved.sort).toEqual({ key: "chg", dir: "ascending" });
    expect(moved.hidden).toEqual(["name"]);
    expect(moved.widths).toEqual({ last: 120 });
  });

  it("changes the visible column order, skipping hidden columns", () => {
    const moved = moveMktColumn(
      moveMktColumn(DEFAULT_MKT_TABLE_SETTINGS, "chg", -1),
      "chg",
      -1,
    );
    expect(visibleMktColumns(moved)).toEqual(["symbol", "chg", "name", "last"]);
    const hidden = { ...moved, hidden: ["name" as const] };
    expect(visibleMktColumns(hidden)).toEqual(["symbol", "chg", "last"]);
  });

  it("moves past a hidden neighbour so the visible order really changes", () => {
    // Name is hidden and sits between Symbol and Last: Last moves left past it to Symbol.
    const settings = { ...DEFAULT_MKT_TABLE_SETTINGS, hidden: ["name" as const] };
    const moved = moveMktColumn(settings, "last", -1);
    expect(moved.order).toEqual(["last", "symbol", "name", "chg"]);
    expect(visibleMktColumns(moved)).toEqual(["last", "symbol", "chg"]);
  });

  it("moves a column right past a hidden neighbour to the next visible one", () => {
    const settings = { ...DEFAULT_MKT_TABLE_SETTINGS, hidden: ["name" as const] };
    const moved = moveMktColumn(settings, "symbol", 1);
    expect(moved.order).toEqual(["name", "last", "symbol", "chg"]);
    expect(visibleMktColumns(moved)).toEqual(["last", "symbol", "chg"]);
  });

  it("returns the same settings object when no visible neighbour exists in that direction", () => {
    const settings = { ...DEFAULT_MKT_TABLE_SETTINGS, hidden: ["name" as const, "chg" as const] };
    // Chg is hidden and last, so right from Last has no visible neighbour; Symbol is first.
    expect(moveMktColumn(settings, "last", 1)).toBe(settings);
    expect(moveMktColumn(settings, "symbol", -1)).toBe(settings);
  });
});

describe("resizeMktColumn and clampMktColumnWidth", () => {
  it("sets a width in whole pixels", () => {
    const sized = resizeMktColumn(DEFAULT_MKT_TABLE_SETTINGS, "name", 143.6);
    expect(sized.widths).toEqual({ name: 144 });
  });

  it("clamps widths to the allowed range", () => {
    expect(clampMktColumnWidth(1)).toBe(MKT_MIN_COLUMN_WIDTH);
    expect(clampMktColumnWidth(10_000)).toBe(MKT_MAX_COLUMN_WIDTH);
  });

  it("ignores a non-finite width", () => {
    expect(resizeMktColumn(DEFAULT_MKT_TABLE_SETTINGS, "name", Number.NaN)).toBe(
      DEFAULT_MKT_TABLE_SETTINGS,
    );
  });

  it("a keyboard step is a fixed number of pixels", () => {
    expect(MKT_COLUMN_WIDTH_STEP).toBeGreaterThan(0);
  });
});

describe("sanitizeMktTableSettings for order and widths", () => {
  it("defaults the order to the built-in column order when missing", () => {
    expect(sanitizeMktTableSettings({ sort: null, hidden: [] }).order).toEqual([
      "symbol",
      "name",
      "last",
      "chg",
    ]);
  });

  it("keeps a valid saved order and appends any column it leaves out", () => {
    const clean = sanitizeMktTableSettings({ order: ["chg", "symbol"] });
    expect(clean.order).toEqual(["chg", "symbol", "name", "last"]);
  });

  it("drops unknown and duplicate column keys from a saved order", () => {
    const clean = sanitizeMktTableSettings({
      order: ["last", "last", "bogus", "name", 5],
    });
    expect(clean.order).toEqual(["last", "name", "symbol", "chg"]);
  });

  it("keeps finite widths for known columns, clamped, and drops the rest", () => {
    const clean = sanitizeMktTableSettings({
      widths: { name: 9999, last: 90.4, chg: "wide", bogus: 100, symbol: Number.NaN },
    });
    expect(clean.widths).toEqual({ name: MKT_MAX_COLUMN_WIDTH, last: 90 });
  });

  it("ignores widths that are not an object", () => {
    expect(sanitizeMktTableSettings({ widths: [100] }).widths).toEqual({});
  });
});

describe("persistence of order and widths", () => {
  it("round-trips a saved order and width through the debounced writer", () => {
    vi.useFakeTimers();
    try {
      queueMktTableSettings({
        sort: { key: "chg", dir: "descending" },
        hidden: [],
        order: ["chg", "last", "name", "symbol"],
        widths: { chg: 110 },
      });
      vi.advanceTimersByTime(300);
      const stored = JSON.parse(localStorage.getItem(MKT_TABLE_SETTINGS_KEY) ?? "{}");
      expect(stored.order).toEqual(["chg", "last", "name", "symbol"]);
      expect(stored.widths).toEqual({ chg: 110 });
      expect(readMktTableSettings().order).toEqual(["chg", "last", "name", "symbol"]);
      expect(readMktTableSettings().widths).toEqual({ chg: 110 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reset puts the order and widths back to the defaults", () => {
    const reset = resetMktTableSettings();
    expect(reset.order).toEqual(["symbol", "name", "last", "chg"]);
    expect(reset.widths).toEqual({});
  });
});
