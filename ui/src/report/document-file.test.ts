import { describe, expect, it } from "vitest";
import {
  isReportFileName,
  readReportFileText,
  REPORT_FILE_MAX_BYTES,
  reportFileText,
} from "./document-file";
import { createDocument, makeBlock, sequentialIds, insertBlock } from "./model";

function sampleDocument() {
  const ids = sequentialIds("t");
  return insertBlock(createDocument("Desk note", "slate"), makeBlock("text", ids), 0);
}

describe("report files", () => {
  it("writes an envelope with the format tag, title and timestamp", () => {
    const doc = sampleDocument();
    const text = reportFileText(doc, new Date("2026-11-29T10:00:00Z"));
    const parsed = JSON.parse(text);
    expect(parsed.format).toBe("showme-report");
    expect(parsed.title).toBe("Desk note");
    expect(parsed.saved_at).toBe("2026-11-29T10:00:00.000Z");
    expect(parsed.document.title).toBe("Desk note");
  });

  it("reads back a .fincept file to the same document", () => {
    const doc = sampleDocument();
    const result = readReportFileText("desk.fincept", reportFileText(doc), 100);
    expect(result.ok).toBe(true);
    expect(result.doc?.title).toBe("Desk note");
    expect(result.doc?.blocks.length).toBe(doc.blocks.length);
    expect(result.dropped).toBe(0);
  });

  it("accepts a plain JSON report document as well", () => {
    const plain = JSON.stringify(sampleDocument());
    const result = readReportFileText("export.json", plain, plain.length);
    expect(result.ok).toBe(true);
    expect(result.doc?.title).toBe("Desk note");
  });

  it("refuses other extensions, oversize files, bad JSON and foreign formats", () => {
    expect(readReportFileText("notes.txt", "{}", 2).ok).toBe(false);
    expect(
      readReportFileText("big.fincept", "{}", REPORT_FILE_MAX_BYTES + 1).reason,
    ).toMatch(/larger than/);
    expect(readReportFileText("broken.fincept", "{not json", 9).reason).toMatch(
      /not valid JSON/,
    );
    const foreign = JSON.stringify({ format: "other-app", version: 1, document: {} });
    expect(readReportFileText("x.fincept", foreign, foreign.length).reason).toMatch(
      /not a showMe report file/,
    );
    const future = JSON.stringify({ format: "showme-report", version: 99, document: {} });
    expect(readReportFileText("y.fincept", future, future.length).reason).toMatch(
      /newer version/,
    );
  });

  it("recognises report file names case-insensitively", () => {
    expect(isReportFileName("Quarterly.FINCEPT")).toBe(true);
    expect(isReportFileName("data.json")).toBe(true);
    expect(isReportFileName("data.csv")).toBe(false);
  });
});
