/**
 * Report documents as files on disk: `.fincept` (the showMe report format, JSON) and plain JSON.
 *
 * A saved file is an envelope { format, version, saved_at, title, document }. Opening one checks
 * the same rules as the report store (parseDocument), so a hand-edited file cannot put an
 * unrecognised block or an oversize field into the canvas. Plain JSON holding a bare report
 * document is accepted too, since that is what older exports look like.
 */
import {
  type ParseResult,
  parseDocument,
  type ReportDocument,
  SCHEMA_VERSION,
} from "./model";

export const REPORT_FILE_EXTENSION = "fincept";
export const REPORT_FILE_FORMAT = "showme-report";
/** Largest report file the pane will read. A report is at most 500 blocks of bounded text. */
export const REPORT_FILE_MAX_BYTES = 5 * 1024 * 1024;

export interface ReportFileEnvelope {
  readonly format: typeof REPORT_FILE_FORMAT;
  readonly version: number;
  readonly saved_at: string;
  readonly title: string;
  readonly document: ReportDocument;
}

/** The text of a `.fincept` file for a document. */
export function reportFileText(doc: ReportDocument, now: Date = new Date()): string {
  const envelope: ReportFileEnvelope = {
    format: REPORT_FILE_FORMAT,
    version: SCHEMA_VERSION,
    saved_at: now.toISOString(),
    title: doc.title,
    document: doc,
  };
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

/** True for file names the report picker accepts. */
export function isReportFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(`.${REPORT_FILE_EXTENSION}`) || lower.endsWith(".json");
}

/**
 * Reads the text of a report file. Refuses a wrong extension, an oversize file and text that is
 * not a report; the reason is shown to the author as it is.
 */
export function readReportFileText(name: string, text: string, size: number): ParseResult {
  if (!isReportFileName(name)) {
    return {
      ok: false,
      dropped: 0,
      reason: `${name} is not a .fincept or .json report file.`,
    };
  }
  if (size > REPORT_FILE_MAX_BYTES) {
    return {
      ok: false,
      dropped: 0,
      reason: `${name} is larger than the ${REPORT_FILE_MAX_BYTES / (1024 * 1024)} MB limit.`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      ok: false,
      dropped: 0,
      reason: `${name} is not valid JSON, so it was not opened.`,
    };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw) && "format" in raw) {
    const envelope = raw as Partial<ReportFileEnvelope>;
    if (envelope.format !== REPORT_FILE_FORMAT) {
      return { ok: false, dropped: 0, reason: `${name} is not a showMe report file.` };
    }
    if (typeof envelope.version === "number" && envelope.version > SCHEMA_VERSION) {
      return {
        ok: false,
        dropped: 0,
        reason: `${name} was written by a newer version of showMe (format ${envelope.version}).`,
      };
    }
    return parseDocument(envelope.document);
  }
  return parseDocument(raw);
}
