import { describe, expect, it } from "vitest";
import { detectDelimiter, parseCsv, toCsv } from "./csv";

describe("CSV parsing", () => {
  it("parses simple rows with CRLF and LF endings and no trailing empty row", () => {
    expect(parseCsv("a,b\r\n1,2\n3,4\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  it("handles quoted fields with delimiters, quotes and line breaks", () => {
    expect(parseCsv('"a,b","say ""hi""","line\nbreak"\n')).toEqual([
      ["a,b", 'say "hi"', "line\nbreak"],
    ]);
  });

  it("keeps empty fields and a final row without a newline", () => {
    expect(parseCsv("a,,c\n,\nx")).toEqual([["a", "", "c"], ["", ""], ["x"]]);
  });

  it("strips a byte order mark", () => {
    expect(parseCsv("﻿name,qty\nx,1")).toEqual([
      ["name", "qty"],
      ["x", "1"],
    ]);
  });

  it("detects semicolon files, as used by Turkish and European spreadsheets, even with decimal commas", () => {
    const text = "ad;fiyat;miktar\nelma;1,5;3\n";
    expect(detectDelimiter(text)).toBe(";");
    expect(parseCsv(text)).toEqual([
      ["ad", "fiyat", "miktar"],
      ["elma", "1,5", "3"],
    ]);
  });

  it("detects tab-separated files and falls back to comma", () => {
    expect(detectDelimiter("a\tb\tc\n1\t2\t3")).toBe("\t");
    expect(detectDelimiter("a,b\n1,2")).toBe(",");
    expect(detectDelimiter("")).toBe(",");
  });

  it("does not count delimiters inside quotes when detecting", () => {
    expect(detectDelimiter('"a;b;c",d\n1;2')).toBe(",");
  });

  it("accepts an explicit delimiter", () => {
    expect(parseCsv("a;b", ";")).toEqual([["a", "b"]]);
  });
});

describe("CSV writing", () => {
  it("quotes only fields that need it", () => {
    expect(toCsv([["plain", "with,comma", 'quote"d', "multi\nline"]])).toBe(
      'plain,"with,comma","quote""d","multi\nline"',
    );
  });

  it("joins rows with CRLF and uses the chosen delimiter", () => {
    expect(
      toCsv(
        [
          ["a", "b"],
          ["c", "d"],
        ],
        ";",
      ),
    ).toBe("a;b\r\nc;d");
  });

  it("round trips through the parser", () => {
    const rows = [
      ["name", "note"],
      ["x", 'a "quoted", tricky\nvalue'],
      ["", "z"],
    ];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
});
