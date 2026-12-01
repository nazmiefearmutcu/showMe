import { describe, expect, it } from "vitest";
import { gridCellValue, gridSheetTable } from "./grid-sheet";
import type { DataGridColumn } from "./DataGrid";

interface Row {
  name: string;
  value: number | null;
  nested?: unknown;
}

const columns: DataGridColumn<Row>[] = [
  { key: "name", header: "Name" },
  { key: "value", header: "Value" },
  { key: "nested", header: <b>Rich</b> },
  { key: "missing", header: "" },
];

describe("gridCellValue", () => {
  it("keeps scalars and turns a gap into null, never zero", () => {
    expect(gridCellValue(null)).toBeNull();
    expect(gridCellValue(undefined)).toBeNull();
    expect(gridCellValue(Number.NaN)).toBeNull();
    expect(gridCellValue(Number.POSITIVE_INFINITY)).toBeNull();
    expect(gridCellValue(0)).toBe(0);
    expect(gridCellValue("x")).toBe("x");
    expect(gridCellValue(false)).toBe(false);
  });

  it("stores an object cell as JSON text rather than [object Object]", () => {
    expect(gridCellValue({ a: 1 })).toBe('{"a":1}');
  });
});

describe("gridSheetTable", () => {
  const source = { sourceCode: "EE", title: "Earnings", asOf: "2026-11-29T00:00:00Z" };

  it("uses the visible headers and the raw values of the given rows", () => {
    const table = gridSheetTable(
      source,
      columns.slice(0, 2),
      [
        { name: "A", value: 1.5 },
        { name: "B", value: null },
      ],
      2,
    );
    expect(table).toEqual({
      sourceCode: "EE",
      title: "Earnings",
      asOf: "2026-11-29T00:00:00Z",
      headers: ["Name", "Value"],
      rows: [
        ["A", 1.5],
        ["B", null],
      ],
    });
  });

  it("names the filtered count in the title when rows were narrowed", () => {
    const table = gridSheetTable(source, columns.slice(0, 1), [{ name: "A", value: 1 }], 5);
    expect(table.title).toBe("Earnings (1 of 5 rows)");
  });

  it("falls back to the column key when the header is not text", () => {
    const table = gridSheetTable(source, columns, [], 0);
    expect(table.headers).toEqual(["Name", "Value", "nested", "missing"]);
  });

  it("reads a derived column through its sortValue, not a row key it does not have", () => {
    const derived: DataGridColumn<Row>[] = [
      { key: "label", header: "Label", sortValue: (r) => r.name.toUpperCase() },
    ];
    const table = gridSheetTable(source, derived, [{ name: "a", value: 1 }], 1);
    expect(table.rows).toEqual([["A"]]);
  });

  it("passes a missing as-of through as an empty string so the send is refused", () => {
    const table = gridSheetTable({ ...source, asOf: null }, columns.slice(0, 1), [], 0);
    expect(table.asOf).toBe("");
  });
});
