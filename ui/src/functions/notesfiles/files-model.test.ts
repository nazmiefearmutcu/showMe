import { describe, expect, it } from "vitest";
import {
  budgetBytesFromSetting,
  budgetTone,
  fileNameProblem,
  fileTypeLabel,
  formatBytes,
  parseCsvPreview,
  readFileAsBase64,
  usagePercent,
  FILES_MAX_UPLOAD_BYTES,
} from "./files-model";

describe("formatBytes", () => {
  it("scales units and shows a dash for missing values", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024 * 1024)).toBe("10 MB");
    expect(formatBytes(null)).toBe("—");
    expect(formatBytes(-1)).toBe("—");
  });
});

describe("budget", () => {
  it("treats an empty or invalid setting as no budget, never as zero", () => {
    expect(budgetBytesFromSetting("")).toBeNull();
    expect(budgetBytesFromSetting("abc")).toBeNull();
    expect(budgetBytesFromSetting("0")).toBeNull();
    expect(budgetBytesFromSetting("-5")).toBeNull();
  });

  it("converts megabytes to bytes", () => {
    expect(budgetBytesFromSetting("2")).toBe(2 * 1024 * 1024);
    expect(budgetBytesFromSetting(" 0.5 ")).toBe(512 * 1024);
  });

  it("reports a percentage only when a budget exists", () => {
    expect(usagePercent(50, null)).toBeNull();
    expect(usagePercent(null, 100)).toBeNull();
    expect(usagePercent(50, 200)).toBe(25);
    expect(usagePercent(300, 200)).toBe(150);
  });

  it("warns from 80 percent, and never blocks", () => {
    expect(budgetTone(null)).toBe("muted");
    expect(budgetTone(40)).toBe("positive");
    expect(budgetTone(85)).toBe("warn");
    expect(budgetTone(130)).toBe("warn");
  });
});

describe("fileNameProblem", () => {
  it("accepts ordinary names and trims them", () => {
    expect(fileNameProblem("  report.md ")).toBeNull();
  });

  it("explains each refusal", () => {
    expect(fileNameProblem("   ")).toMatch(/empty/);
    expect(fileNameProblem(".env")).toMatch(/dot/);
    expect(fileNameProblem("a/b.txt")).toMatch(/not allowed/);
    expect(fileNameProblem("a:b")).toMatch(/not allowed/);
    expect(fileNameProblem("x".repeat(161))).toMatch(/longer/);
  });
});

describe("fileTypeLabel", () => {
  it("names known types and falls back to the extension", () => {
    expect(fileTypeLabel("md")).toBe("Markdown");
    expect(fileTypeLabel("file")).toBe("File");
    expect(fileTypeLabel("parquet")).toBe("PARQUET");
  });
});

describe("parseCsvPreview", () => {
  it("handles quoted commas, doubled quotes and CRLF", () => {
    const parsed = parseCsvPreview('name,note\r\n"Acme, Inc","say ""hi"""\r\nB,plain\r\n');
    expect(parsed.header).toEqual(["name", "note"]);
    expect(parsed.rows).toEqual([
      ["Acme, Inc", 'say "hi"'],
      ["B", "plain"],
    ]);
    expect(parsed.truncated).toBe(false);
  });

  it("caps the rows and reports the truncation", () => {
    const lines = ["a", "1", "2", "3"];
    const parsed = parseCsvPreview(lines.join("\n"), 2);
    expect(parsed.rows).toEqual([["1"], ["2"]]);
    expect(parsed.truncated).toBe(true);
  });

  it("returns an empty header for empty text", () => {
    expect(parseCsvPreview("")).toEqual({ header: [], rows: [], truncated: false });
  });
});

describe("readFileAsBase64", () => {
  it("refuses a file above the upload limit before reading it", async () => {
    const big = { size: FILES_MAX_UPLOAD_BYTES + 1 } as Blob;
    await expect(readFileAsBase64(big)).rejects.toThrow(/upload limit/);
  });

  it("returns the payload without the data-URL prefix", async () => {
    const file = new Blob(["hi"], { type: "text/plain" });
    await expect(readFileAsBase64(file)).resolves.toBe(btoa("hi"));
  });
});
