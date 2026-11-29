/**
 * FILES pane model — pure helpers for sizes, budget, names, CSV preview and uploads.
 *
 * The backend (`backend/showme/engine/functions/misc/files.py`) enforces the
 * real rules. These helpers exist so the pane can explain a rejection before a
 * round trip, and so display text stays consistent.
 */
import { formatMissing } from "@/lib/format";

/** Mirrors files.py MAX_WRITE_BYTES. Uploads above this are refused before reading. */
export const FILES_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** Mirrors files.py MAX_NAME_CHARS. */
export const FILES_MAX_NAME_CHARS = 160;
/** Bytes of a preview the backend returns at most, in characters. Shown to the user in the notice. */
export const FILES_PREVIEW_CAP_CHARS = 65_536;

const MB = 1024 * 1024;
// Control characters are rejected on purpose, so the regex is allowed to contain them.
// eslint-disable-next-line no-control-regex
const BAD_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;

export function formatBytes(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return formatMissing;
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 10 ? 0 : 1)} ${units[unit]}`;
}

/**
 * Parse the budget setting (MB, as typed). Empty or invalid means no budget,
 * which is reported as "not set" rather than as zero.
 */
export function budgetBytesFromSetting(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const mb = Number(trimmed);
  if (!Number.isFinite(mb) || mb <= 0 || mb > 1_000_000) return null;
  return Math.round(mb * MB);
}

export function usagePercent(
  usedBytes: number | null | undefined,
  budgetBytes: number | null | undefined,
): number | null {
  if (usedBytes == null || budgetBytes == null || budgetBytes <= 0) return null;
  return Math.round((usedBytes / budgetBytes) * 10_000) / 100;
}

/** Tone for the storage meter. Over budget is a warning, not an error: the budget is a guideline. */
export function budgetTone(pct: number | null): "muted" | "positive" | "warn" {
  if (pct == null) return "muted";
  return pct >= 80 ? "warn" : "positive";
}

/** Returns the reason a name cannot be used, or null when it is acceptable. */
export function fileNameProblem(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "File name is empty.";
  if (name.length > FILES_MAX_NAME_CHARS)
    return `File name is longer than ${FILES_MAX_NAME_CHARS} characters.`;
  if (BAD_NAME_CHARS.test(name))
    return 'File name contains a character that is not allowed: \\ / : * ? " < > |';
  if (name.startsWith(".")) return "File name cannot start with a dot.";
  return null;
}

export function fileTypeLabel(type: string): string {
  const known: Record<string, string> = {
    md: "Markdown",
    txt: "Text",
    csv: "CSV",
    json: "JSON",
    log: "Log",
  };
  return known[type] ?? (type === "file" ? "File" : type.toUpperCase());
}

/**
 * Parse CSV text for the preview grid. Handles quoted fields, doubled quotes and
 * CRLF. Returns at most `maxRows` data rows and says when more existed.
 */
export function parseCsvPreview(
  text: string,
  maxRows = 200,
): { header: string[]; rows: string[][]; truncated: boolean } {
  const records: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  const nonEmpty = records.filter((r) => !(r.length === 1 && r[0] === ""));
  const header = nonEmpty[0] ?? [];
  const body = nonEmpty.slice(1);
  return { header, rows: body.slice(0, maxRows), truncated: body.length > maxRows };
}

/** Read a browser File as base64 (no data-URL prefix). Rejects files above the upload limit. */
export function readFileAsBase64(file: Blob): Promise<string> {
  if (file.size > FILES_MAX_UPLOAD_BYTES) {
    return Promise.reject(
      new Error(`File is larger than the ${FILES_MAX_UPLOAD_BYTES / MB} MB upload limit.`),
    );
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("The file could not be read."));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : "");
    };
    reader.readAsDataURL(file);
  });
}
