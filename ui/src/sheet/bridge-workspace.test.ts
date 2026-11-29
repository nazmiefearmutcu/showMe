import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetSheetBridgeForTests,
  buildSheetRows,
  queueSheetImport,
  sheetNameForSend,
  SHEET_IMPORT_EVENT,
  SheetBridgeError,
  takeQueuedSheetImports,
  type SheetImportRequest,
} from "./bridge";
import { Workbook } from "./index";
import {
  docToWorkbook,
  loadWorkspaceRemote,
  parseWorkspaceDoc,
  saveWorkspaceRemote,
  widthsOf,
  workbookToDoc,
  WorkspaceFormatError,
} from "./workspace";

const sidecarFetch = vi.fn();
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

beforeEach(() => {
  sidecarFetch.mockReset();
  __resetSheetBridgeForTests();
});

describe("send to SHEET", () => {
  const table = {
    sourceCode: "HP",
    title: "Historical prices",
    asOf: "2026-11-29T14:05:00.000Z",
    headers: ["Date", "Close"],
    rows: [
      ["2026-11-28", 101.5],
      ["2026-11-27", null],
    ],
  };

  it("names the sheet after the source code and the as-of time", () => {
    expect(sheetNameForSend("HP", "2026-11-29T14:05:00Z")).toBe("HP 14h05");
    expect(sheetNameForSend("Bad/Name:[x]", "not a date")).toBe("BadNamex");
    expect(sheetNameForSend("", "")).toBe("Table");
  });

  it("writes a stamp block, a blank line and the header above the data", () => {
    const req = buildSheetRows(table);
    expect(req.rows.slice(0, 4)).toEqual([
      ["Source", "HP"],
      ["As of", "2026-11-29T14:05:00.000Z"],
      ["Title", "Historical prices"],
      [],
    ]);
    expect(req.rows[4]).toEqual(["Date", "Close"]);
    expect(req.rows[5]).toEqual(["2026-11-28", 101.5]);
    // A missing value stays a gap, never a zero.
    expect(req.rows[6]).toEqual(["2026-11-27", null]);
    expect(req.asOf).toBe("2026-11-29T14:05:00.000Z");
  });

  it("refuses a table without a valid as-of time", () => {
    expect(() => buildSheetRows({ ...table, asOf: "" })).toThrow(SheetBridgeError);
    expect(() => buildSheetRows({ ...table, asOf: "yesterday" })).toThrow(/no valid as-of/);
  });

  it("refuses a table without a source code", () => {
    expect(() => buildSheetRows({ ...table, sourceCode: "  " })).toThrow(/no source code/);
  });

  it("queues sends, announces them on the window, and hands them out once", () => {
    const seen: SheetImportRequest[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent<SheetImportRequest>).detail);
    window.addEventListener(SHEET_IMPORT_EVENT, listener);
    try {
      queueSheetImport(buildSheetRows(table));
      expect(seen).toHaveLength(1);
      expect(seen[0].sourceCode).toBe("HP");
      const taken = takeQueuedSheetImports();
      expect(taken).toHaveLength(1);
      expect(takeQueuedSheetImports()).toEqual([]);
    } finally {
      window.removeEventListener(SHEET_IMPORT_EVENT, listener);
    }
  });
});

describe("workspace codec", () => {
  function sampleWorkbook(): Workbook {
    const wb = new Workbook();
    wb.setCell("Sheet1", 0, 0, 2);
    wb.setCell("Sheet1", 0, 1, "=A1*10");
    wb.addSheet("Notes");
    wb.setCell("Notes", 2, 2, "hello");
    return wb;
  }

  it("round-trips cells, formulas, sheet names and the column widths", () => {
    const wb = sampleWorkbook();
    const doc = workbookToDoc(wb, {
      active: "Notes",
      frozenTopRow: true,
      widths: { Sheet1: { "0": 140 } },
    });
    expect(doc.version).toBe(1);
    expect(doc.active).toBe("Notes");
    expect(doc.frozen_top_row).toBe(true);

    const restored = docToWorkbook(parseWorkspaceDoc(JSON.parse(JSON.stringify(doc))));
    expect(restored.sheetNames).toEqual(["Sheet1", "Notes"]);
    expect(restored.getValue("Sheet1", 0, 1)).toBe(20);
    expect(restored.getCell("Sheet1", 0, 1)?.raw).toBe("=A1*10");
    expect(restored.getText("Notes", 2, 2)).toBe("hello");
    expect(widthsOf(parseWorkspaceDoc(doc))).toEqual({ Sheet1: { "0": 140 } });
  });

  it("stores values as nothing: only raw inputs are written", () => {
    const doc = workbookToDoc(sampleWorkbook());
    const sheet1 = doc.sheets[0];
    expect(sheet1.cells).toEqual([
      [0, 0, 2],
      [0, 1, "=A1*10"],
    ]);
  });

  it("drops unknown fields and non-numeric width keys rather than trusting them", () => {
    const doc = parseWorkspaceDoc({
      version: 1,
      extra: "ignored",
      sheets: [{ name: "S", cells: [[0, 0, 1]], widths: { "2": 90, bad: 5, "3": "wide" } }],
    });
    expect(doc.sheets[0].widths).toEqual({ "2": 90 });
    expect(Object.keys(doc)).not.toContain("extra");
  });

  it("rejects documents with the wrong shape, naming the problem", () => {
    expect(() => parseWorkspaceDoc(null)).toThrow(WorkspaceFormatError);
    expect(() => parseWorkspaceDoc({ version: 2, sheets: [] })).toThrow(/unknown version/);
    expect(() => parseWorkspaceDoc({ version: 1, sheets: [] })).toThrow(/no sheets/);
    expect(() => parseWorkspaceDoc({ version: 1, sheets: [{ cells: [] }] })).toThrow(
      /no name/,
    );
    expect(() =>
      parseWorkspaceDoc({ version: 1, sheets: [{ name: "S", cells: [[-1, 0, 1]] }] }),
    ).toThrow(/outside the grid/);
    expect(() =>
      parseWorkspaceDoc({ version: 1, sheets: [{ name: "S", cells: [[0, 0, { x: 1 }]] }] }),
    ).toThrow(/unsupported cell value/);
    expect(() =>
      parseWorkspaceDoc({ version: 1, sheets: [{ name: "S", cells: [[0, 0]] }] }),
    ).toThrow(/malformed cell/);
  });

  it("reports a saved formula that no longer parses instead of loading a broken sheet", () => {
    const doc = parseWorkspaceDoc({
      version: 1,
      sheets: [{ name: "S", cells: [[0, 0, "=1+"]] }],
    });
    expect(() => docToWorkbook(doc)).toThrow(WorkspaceFormatError);
  });

  it("loads nothing when the backend has no workspace yet", async () => {
    sidecarFetch.mockResolvedValueOnce({ workspace: null });
    await expect(loadWorkspaceRemote()).resolves.toEqual({ doc: null });
    expect(sidecarFetch).toHaveBeenCalledWith("/api/sheet/workspace");
  });

  it("parses the stored workspace on load and PUTs it on save", async () => {
    sidecarFetch.mockResolvedValueOnce({
      workspace: {
        version: 1,
        saved_at: "2026-11-29T10:00:00Z",
        sheets: [{ name: "S", cells: [[0, 0, 3]] }],
      },
    });
    const loaded = await loadWorkspaceRemote();
    expect(loaded.doc?.sheets[0].cells).toEqual([[0, 0, 3]]);

    sidecarFetch.mockResolvedValueOnce({ ok: true, saved_at: "2026-11-29T10:01:00Z" });
    const saved = await saveWorkspaceRemote(loaded.doc!);
    expect(saved.saved_at).toBe("2026-11-29T10:01:00Z");
    const [path, init] = sidecarFetch.mock.calls[1] as [string, RequestInit];
    expect(path).toBe("/api/sheet/workspace");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body)).workspace.version).toBe(1);
  });

  it("surfaces a backend refusal to load instead of returning an empty workspace", async () => {
    sidecarFetch.mockRejectedValueOnce(new Error("conflict"));
    await expect(loadWorkspaceRemote()).rejects.toThrow("conflict");
  });
});
