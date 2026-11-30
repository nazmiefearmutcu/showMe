import { describe, expect, it } from "vitest";
import { isNumericColumn, recordCountLabel } from "./asia-model";

describe("isNumericColumn", () => {
  it("is true when every present value is a number and gaps are ignored", () => {
    expect(isNumericColumn([{ v: 1 }, { v: null }, { v: 2.5 }], "v")).toBe(true);
  });

  it("is false when a text value sits in the column", () => {
    expect(isNumericColumn([{ v: 1 }, { v: "n/a" }], "v")).toBe(false);
  });

  it("is false for a column with no numbers at all", () => {
    expect(isNumericColumn([{ v: null }, { v: undefined }], "v")).toBe(false);
    expect(isNumericColumn([], "v")).toBe(false);
  });

  it("treats a non-finite number as not numeric", () => {
    expect(isNumericColumn([{ v: Number.NaN }, { v: 3 }], "v")).toBe(true);
    expect(isNumericColumn([{ v: Number.POSITIVE_INFINITY }], "v")).toBe(false);
  });
});

describe("recordCountLabel", () => {
  it("uses the singular for one and the plural otherwise, with thousands separators", () => {
    expect(recordCountLabel(1)).toBe("1 record");
    expect(recordCountLabel(0)).toBe("0 records");
    expect(recordCountLabel(1234)).toBe("1,234 records");
  });
});

import { nextAsiaSort, sortAsiaRows } from "./asia-model";

describe("nextAsiaSort", () => {
  it("cycles a column ascending, descending, then off", () => {
    let state = nextAsiaSort({ key: null, dir: "none" }, "turnover");
    expect(state).toEqual({ key: "turnover", dir: "ascending" });
    state = nextAsiaSort(state, "turnover");
    expect(state).toEqual({ key: "turnover", dir: "descending" });
    state = nextAsiaSort(state, "turnover");
    expect(state).toEqual({ key: null, dir: "none" });
  });

  it("starts a different column ascending", () => {
    expect(nextAsiaSort({ key: "turnover", dir: "descending" }, "name")).toEqual({
      key: "name",
      dir: "ascending",
    });
  });
});

describe("sortAsiaRows", () => {
  const rows = [
    { name: "B", turnover: 2 },
    { name: "A", turnover: null },
    { name: "C", turnover: 1 },
  ];

  it("orders numbers ascending and descending without moving the input", () => {
    expect(sortAsiaRows(rows, "turnover", "ascending").map((r) => r.name)).toEqual([
      "C",
      "B",
      "A",
    ]);
    expect(sortAsiaRows(rows, "turnover", "descending").map((r) => r.name)).toEqual([
      "B",
      "C",
      "A",
    ]);
    expect(rows.map((r) => r.name)).toEqual(["B", "A", "C"]);
  });

  it("keeps gaps last in either direction", () => {
    const last = (dir: "ascending" | "descending") =>
      sortAsiaRows(rows, "turnover", dir).at(-1)?.name;
    expect(last("ascending")).toBe("A");
    expect(last("descending")).toBe("A");
  });

  it("orders text columns alphabetically and keeps the backend order when unsorted", () => {
    expect(sortAsiaRows(rows, "name", "ascending").map((r) => r.name)).toEqual([
      "A",
      "B",
      "C",
    ]);
    expect(sortAsiaRows(rows, null, "none").map((r) => r.name)).toEqual(["B", "A", "C"]);
  });
});
