import { beforeEach, describe, expect, it, vi } from "vitest";
import { Workbook } from "./index";
import {
  CSV_ROW_CAP,
  FileImportError,
  exportPayload,
  importCellToRaw,
  importCsvText,
  importFile,
  sheetCsv,
  sheetNameFromFile,
} from "./io";
import { draftOf, toEngineRows, uniqueSheetName } from "./rows";

const sidecarFetch = vi.fn();
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

beforeEach(() => {
  sidecarFetch.mockReset();
});

describe("CSV import", () => {
  it("parses comma, semicolon and tab files and keeps quoted commas", () => {
    expect(importCsvText("a", 'x,y\n1,"2,5"\n').rows).toEqual([
      ["x", "y"],
      ["1", "2,5"],
    ]);
    expect(importCsvText("b", "x;y\n1;2,5\n").rows).toEqual([
      ["x", "y"],
      ["1", "2,5"],
    ]);
    expect(importCsvText("c", "x\ty\n1\t2\n").rows[1]).toEqual(["1", "2"]);
  });

  it("drops a UTF-8 byte order mark", () => {
    expect(importCsvText("a", "﻿name,qty\nAAA,3\n").rows[0]).toEqual(["name", "qty"]);
  });

  it("refuses an empty file instead of creating an empty sheet silently", () => {
    expect(() => importCsvText("a", "   \n  ")).toThrow(FileImportError);
  });

  it("cuts at the row cap and says so", () => {
    const lines = Array.from({ length: CSV_ROW_CAP + 5 }, (_, i) => `${i}`).join("\n");
    const sheet = importCsvText("big", lines);
    expect(sheet.rows.length).toBe(CSV_ROW_CAP);
    expect(sheet.truncated).toBe(true);
    expect(sheet.notices[0]).toMatch(/Only the first 10,000 rows/);
  });

  it("reports no notice for a file within the cap", () => {
    const sheet = importCsvText("small", "a,b\n1,2");
    expect(sheet.truncated).toBe(false);
    expect(sheet.notices).toEqual([]);
  });

  it("derives a sheet name from the file name", () => {
    expect(sheetNameFromFile("prices.2024.csv")).toBe("prices.2024");
    expect(sheetNameFromFile("a/b:c*.csv")).toBe("a b c");
    expect(sheetNameFromFile(".csv")).toBe("Import");
  });
});

describe("importFile", () => {
  it("parses a CSV file in the browser and marks its cells untyped", async () => {
    const file = new File(["name,qty\nAAA,3\n"], "holdings.csv", { type: "text/csv" });
    const result = await importFile(file);
    expect(result.typed).toBe(false);
    expect(result.sheets[0].name).toBe("holdings");
    expect(result.sheets[0].rows[1]).toEqual(["AAA", "3"]);
    expect(sidecarFetch).not.toHaveBeenCalled();
  });

  it("sends XLSX to the backend and marks its cells typed", async () => {
    sidecarFetch.mockResolvedValueOnce({
      sheets: [
        {
          name: "Q1",
          rows: [["a", 1]],
          truncated: true,
          notices: ["Only the first 10,000 rows were imported."],
        },
      ],
      notices: ["Formulas are imported as their last calculated values."],
    });
    const file = new File([new Uint8Array([0x50, 0x4b, 3, 4])], "book.xlsx");
    const result = await importFile(file);
    expect(result.typed).toBe(true);
    expect(result.sheets[0].truncated).toBe(true);
    expect(result.notices).toEqual([
      "Formulas are imported as their last calculated values.",
    ]);
    expect(sidecarFetch).toHaveBeenCalledWith(
      "/api/sheet/xlsx/import",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("rejects legacy .xls and unknown extensions with a clear message", async () => {
    await expect(importFile(new File(["x"], "old.xls"))).rejects.toThrow(
      /\.xls files are not supported/,
    );
    await expect(importFile(new File(["x"], "notes.pdf"))).rejects.toThrow(
      /Choose a \.xlsx or \.csv file/,
    );
  });
});

describe("cell mapping", () => {
  it("keeps XLSX text as text, numbers exact, booleans as TRUE/FALSE", () => {
    expect(toEngineRows([["007", 1.5, true, null, ""]], true)).toEqual([
      ["'007", "1.5", "TRUE", "", ""],
    ]);
    expect(toEngineRows([["=A1", "12"]], false)).toEqual([["=A1", "12"]]);
  });

  it("escapes XLSX text so an equals sign is not read as a formula", () => {
    expect(importCellToRaw("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(importCellToRaw("")).toBeNull();
    expect(importCellToRaw(4)).toBe(4);
  });

  it("makes sheet names unique case-insensitively", () => {
    expect(uniqueSheetName("Sheet1", ["Sheet1"])).toBe("Sheet1 2");
    expect(uniqueSheetName("sheet1", ["Sheet1", "Sheet1 2"])).toBe("sheet1 3");
    expect(uniqueSheetName("a/b", [])).toBe("a b");
    expect(uniqueSheetName("", [])).toBe("Sheet");
  });

  it("shows the stored input in the formula bar", () => {
    expect(draftOf(undefined)).toBe("");
    expect(draftOf(null)).toBe("");
    expect(draftOf(true)).toBe("TRUE");
    expect(draftOf(0)).toBe("0");
    expect(draftOf("=A1+1")).toBe("=A1+1");
  });
});

describe("export", () => {
  function sample(): Workbook {
    const wb = new Workbook();
    wb.setCell("Sheet1", 0, 0, 1);
    wb.setCell("Sheet1", 1, 0, "=A1*2");
    wb.setCell("Sheet1", 0, 1, "text");
    return wb;
  }

  it("exports formulas as live formulas and values as values", () => {
    const payload = exportPayload(sample());
    expect(payload).toEqual([
      {
        name: "Sheet1",
        rows: [
          [1, "text"],
          [{ formula: "=A1*2" }, null],
        ],
      },
    ]);
  });

  it("exports a sheet with no data as an empty row list", () => {
    const wb = new Workbook();
    wb.addSheet("Empty");
    expect(exportPayload(wb, ["Empty"])).toEqual([{ name: "Empty", rows: [] }]);
  });

  it("renders the used range of one sheet as CSV display text", () => {
    expect(sheetCsv(sample(), "Sheet1")).toBe("1,text\r\n2,");
    expect(sheetCsv(new Workbook(), "Sheet1")).toBe("");
  });
});
