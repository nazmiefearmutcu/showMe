/**
 * MOST hidden-column storage: only the hideable keys persist, malformed or
 * unreadable storage falls back to showing every column, and toggling a
 * required column is a no-op.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MOST_HIDDEN_COLUMNS_KEY,
  MOST_HIDEABLE_COLUMNS,
  readMostHiddenColumns,
  sanitizeHiddenColumns,
  toggleHiddenColumn,
  writeMostHiddenColumns,
} from "./most-hidden-columns";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("sanitizeHiddenColumns", () => {
  it("keeps only hideable keys, without duplicates, in first-seen order", () => {
    expect(
      sanitizeHiddenColumns(["exchange", "last", "exchange", "name", 42, null]),
    ).toEqual(["exchange", "name"]);
  });

  it("returns nothing for a non-array value", () => {
    expect(sanitizeHiddenColumns({ exchange: true })).toEqual([]);
    expect(sanitizeHiddenColumns(undefined)).toEqual([]);
  });
});

describe("read and write", () => {
  it("round-trips the hidden set through localStorage", () => {
    writeMostHiddenColumns(["asset_class", "exchange"]);
    expect(JSON.parse(localStorage.getItem(MOST_HIDDEN_COLUMNS_KEY) ?? "null")).toEqual([
      "asset_class",
      "exchange",
    ]);
    expect(readMostHiddenColumns()).toEqual(["asset_class", "exchange"]);
  });

  it("shows every column when nothing is stored", () => {
    expect(readMostHiddenColumns()).toEqual([]);
  });

  it("shows every column when the stored value is not valid JSON", () => {
    localStorage.setItem(MOST_HIDDEN_COLUMNS_KEY, "{not json");
    expect(readMostHiddenColumns()).toEqual([]);
  });

  it("never writes a required column", () => {
    writeMostHiddenColumns(["last", "exchange"]);
    expect(readMostHiddenColumns()).toEqual(["exchange"]);
  });

  it("survives a storage that throws on read and write", () => {
    const throwing = () => {
      throw new Error("blocked");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(throwing);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(throwing);
    expect(readMostHiddenColumns()).toEqual([]);
    expect(() => writeMostHiddenColumns(["exchange"])).not.toThrow();
  });
});

describe("toggleHiddenColumn", () => {
  it("adds and removes a hideable key", () => {
    expect(toggleHiddenColumn([], "exchange")).toEqual(["exchange"]);
    expect(toggleHiddenColumn(["exchange"], "exchange")).toEqual([]);
  });

  it("ignores a required column", () => {
    expect(toggleHiddenColumn([], "last")).toEqual([]);
  });

  it("names only the optional MOST columns as hideable", () => {
    expect([...MOST_HIDEABLE_COLUMNS].sort()).toEqual(
      ["asset_class", "dollar_volume", "exchange", "name", "quote_state"].sort(),
    );
  });
});

describe("debounced MOST hidden writes", () => {
  it("writes the newest hidden set once, after the quiet period", async () => {
    vi.useFakeTimers();
    try {
      const { queueMostHiddenColumns, currentMostHiddenColumns, mostHiddenWriter } =
        await import("./most-hidden-columns");
      queueMostHiddenColumns(["exchange"]);
      queueMostHiddenColumns(["exchange", "name"]);
      expect(localStorage.getItem(MOST_HIDDEN_COLUMNS_KEY)).toBeNull();
      expect(currentMostHiddenColumns()).toEqual(["exchange", "name"]);
      vi.advanceTimersByTime(250);
      expect(JSON.parse(localStorage.getItem(MOST_HIDDEN_COLUMNS_KEY) ?? "[]")).toEqual([
        "exchange",
        "name",
      ]);
      expect(mostHiddenWriter.has(MOST_HIDDEN_COLUMNS_KEY)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flush writes a pending set immediately", async () => {
    const { queueMostHiddenColumns, mostHiddenWriter } = await import("./most-hidden-columns");
    queueMostHiddenColumns(["asset_class"]);
    mostHiddenWriter.flush();
    expect(JSON.parse(localStorage.getItem(MOST_HIDDEN_COLUMNS_KEY) ?? "[]")).toEqual([
      "asset_class",
    ]);
  });
});
