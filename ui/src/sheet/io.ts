/**
 * File import and export for the SHEET pane.
 *
 * CSV (and TSV/semicolon files) are parsed in the browser with the engine's RFC 4180
 * reader. XLSX goes through /api/sheet/xlsx/* because it needs openpyxl. Every import
 * reports what was cut (row and column caps) instead of loading a silent subset.
 */
import { sidecarFetch } from "@/lib/sidecar";
import { downloadGridCsv, gridCsvFilename } from "@/design-system/grid-csv";
import { parseCsv, toCsv, detectDelimiter } from "./csv";
import type { RawInput, Workbook } from "./index";

/** Rows loaded from a CSV file before the import is cut and says so. */
export const CSV_ROW_CAP = 10_000;

export type ImportCell = string | number | boolean | null;

export interface ImportedSheet {
  readonly name: string;
  readonly rows: ReadonlyArray<ReadonlyArray<ImportCell>>;
  readonly truncated: boolean;
  readonly notices: readonly string[];
}

export interface ImportedFile {
  readonly sheets: readonly ImportedSheet[];
  readonly notices: readonly string[];
  /** True for XLSX cells (already typed: text stays text); false for CSV (cells are parsed like typed input). */
  readonly typed: boolean;
}

export class FileImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileImportError";
  }
}

/** Sheet-name stem from a file name: "prices.2024.csv" becomes "prices.2024". */
export function sheetNameFromFile(fileName: string): string {
  const stem = fileName.replace(/\.[^.]+$/, "");
  const cleaned = stem
    .replace(/[[\]:*?/\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || "Import").slice(0, 31);
}

/** Parses CSV, TSV or semicolon text into one sheet, capped at CSV_ROW_CAP rows. */
export function importCsvText(name: string, text: string): ImportedSheet {
  const normalised = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (normalised.trim() === "") throw new FileImportError("The file is empty.");
  const delimiter = detectDelimiter(normalised);
  const parsed = parseCsv(normalised, delimiter);
  const truncated = parsed.length > CSV_ROW_CAP;
  const kept = truncated ? parsed.slice(0, CSV_ROW_CAP) : parsed;
  const rows = kept;
  return {
    name,
    rows,
    truncated,
    notices: truncated
      ? [
          `Only the first ${CSV_ROW_CAP.toLocaleString("en-US")} rows were imported; the rest of the file was not loaded.`,
        ]
      : [],
  };
}

interface XlsxResponse {
  sheets: Array<{
    name: string;
    rows: ImportCell[][];
    truncated?: boolean;
    notices?: string[];
  }>;
  notices?: string[];
}

/** Sends the file bytes (base64) to the backend and maps the XLSX sheets. */
export async function importXlsxBase64(base64: string): Promise<ImportedFile> {
  let res: XlsxResponse;
  try {
    res = await sidecarFetch<XlsxResponse>("/api/sheet/xlsx/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data_base64: base64 }),
    });
  } catch (err) {
    throw new FileImportError(
      err instanceof Error ? err.message : "The XLSX import failed.",
    );
  }
  return {
    typed: true,
    notices: res.notices ?? [],
    sheets: res.sheets.map((s) => ({
      name: s.name,
      rows: s.rows,
      truncated: s.truncated === true,
      notices: s.notices ?? [],
    })),
  };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function readBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") {
    return new Uint8Array(await file.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(new FileImportError("The file could not be read."));
    reader.readAsArrayBuffer(file);
  });
}

/** Reads a user-chosen file. XLSX goes to the backend; CSV/TSV/TXT are parsed here. */
export async function importFile(file: File): Promise<ImportedFile> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".xlsx")) {
    return importXlsxBase64(bytesToBase64(await readBytes(file)));
  }
  if (lower.endsWith(".xls")) {
    throw new FileImportError(
      "Old .xls files are not supported. Save the file as .xlsx or .csv and import again.",
    );
  }
  if (lower.endsWith(".csv") || lower.endsWith(".tsv") || lower.endsWith(".txt")) {
    const text = new TextDecoder("utf-8").decode(await readBytes(file));
    const sheet = importCsvText(sheetNameFromFile(file.name), text);
    return { sheets: [sheet], notices: sheet.notices, typed: false };
  }
  throw new FileImportError("Choose a .xlsx or .csv file.");
}

/**
 * Maps one XLSX cell to an input for the engine. Numbers and booleans are kept as
 * they are. Text is already typed text in the workbook, so it is escaped with a
 * leading apostrophe: "007" stays "007" and "=x" is not read as a formula.
 * (CSV cells are parsed like typed input instead, so they use the raw string.)
 */
export function importCellToRaw(v: ImportCell): RawInput {
  if (typeof v === "string") return v === "" ? null : `'${v}`;
  return v;
}

export type ExportCell = number | string | boolean | null | { formula: string };

/** Export payload for the backend: one entry per sheet, formulas kept as live formulas. */
export function exportPayload(
  wb: Workbook,
  sheetNames: readonly string[] = wb.sheetNames,
): Array<{
  name: string;
  rows: ExportCell[][];
}> {
  return sheetNames.map((name) => {
    const used = wb.usedBox(name);
    if (!used) return { name, rows: [] };
    const rows: ExportCell[][] = [];
    for (let r = used.r1; r <= used.r2; r++) {
      const line: ExportCell[] = [];
      for (let c = used.c1; c <= used.c2; c++) {
        const cell = wb.getCell(name, r, c);
        const raw = cell?.raw ?? null;
        if (typeof raw === "string" && raw.startsWith("=")) line.push({ formula: raw });
        else line.push(raw);
      }
      rows.push(line);
    }
    return { name, rows };
  });
}

/** CSV text of the used range of one sheet, as the user sees it (display values). */
export function sheetCsv(wb: Workbook, sheet: string): string {
  const used = wb.usedBox(sheet);
  if (!used) return "";
  return toCsv(wb.rowsOf(sheet, used));
}

export function exportSheetCsv(
  wb: Workbook,
  sheet: string,
  now: Date = new Date(),
): boolean {
  const csv = sheetCsv(wb, sheet);
  return downloadGridCsv(
    gridCsvFilename(sheet.replace(/[^\w.-]+/g, "_") || "sheet", now),
    csv,
  );
}

/** Exports every sheet as one XLSX file via the backend. Resolves to the file bytes. */
export async function exportXlsx(wb: Workbook): Promise<Uint8Array> {
  const res = await sidecarFetch<{ data_base64: string }>("/api/sheet/xlsx/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sheets: exportPayload(wb) }),
  });
  return base64ToBytes(res.data_base64);
}

/** Starts a browser download of XLSX bytes. Returns false where Blob/URL are unavailable. */
export function downloadXlsx(bytes: Uint8Array, filename: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  if (typeof URL.createObjectURL !== "function") return false;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 0);
    return true;
  } catch {
    return false;
  }
}
