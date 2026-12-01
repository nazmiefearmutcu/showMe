/**
 * RFC 4180 CSV reading and writing. Delimiters: comma, semicolon (common in Turkish and
 * European locales) and tab. Quoted fields may hold delimiters, quotes and line breaks.
 */

export type Delimiter = "," | ";" | "\t";

/** Picks the delimiter that appears most often in the first line outside quotes. Defaults to comma. */
export function detectDelimiter(text: string): Delimiter {
  const first = firstLine(text);
  let inQuotes = false;
  const counts: Record<Delimiter, number> = { ",": 0, ";": 0, "\t": 0 };
  for (const ch of first) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === "," || ch === ";" || ch === "\t")) counts[ch]++;
  }
  if (counts[";"] > counts[","] && counts[";"] >= counts["\t"]) return ";";
  if (counts["\t"] > counts[","] && counts["\t"] > counts[";"]) return "\t";
  return ",";
}

function firstLine(text: string): string {
  const body = text.startsWith("﻿") ? text.slice(1) : text;
  let inQuotes = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === "\n" || ch === "\r")) return body.slice(0, i);
  }
  return body;
}

/** Parses CSV text into rows of strings. A trailing newline does not add an empty row. */
export function parseCsv(text: string, delimiter?: Delimiter): string[][] {
  const delim = delimiter ?? detectDelimiter(text);
  const src = text.startsWith("﻿") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  let fieldQuoted = false;
  while (i < src.length) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === "" && !fieldQuoted) {
      inQuotes = true;
      fieldQuoted = true;
      i++;
      continue;
    }
    if (ch === delim) {
      row.push(field);
      field = "";
      fieldQuoted = false;
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldQuoted = false;
      i += ch === "\r" && src[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += ch;
    i++;
  }
  if (field !== "" || row.length > 0 || fieldQuoted) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function quoteField(value: string, delim: Delimiter): string {
  if (
    value.includes(delim) ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r")
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** Serialises rows to CSV text with CRLF line endings. */
export function toCsv(
  rows: readonly (readonly string[])[],
  delimiter: Delimiter = ",",
): string {
  return rows
    .map((r) => r.map((v) => quoteField(v, delimiter)).join(delimiter))
    .join("\r\n");
}
