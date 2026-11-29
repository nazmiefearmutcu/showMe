import { describe, expect, it } from "vitest";
import {
  buildScreenerCsv,
  filterRows,
  numericKeys,
  paginate,
  sortRows,
  type Row,
} from "./results";

const rows: Row[] = [
  {
    symbol: "AAPL",
    name: "Apple Inc.",
    sector: "Information Technology",
    pe: 31.2,
    marketCap: 3e12,
  },
  { symbol: "XOM", name: "Exxon Mobil", sector: "Energy", pe: 12.5, marketCap: 4.5e11 },
  {
    symbol: "JNJ",
    name: "Johnson & Johnson",
    sector: "Health Care",
    pe: null,
    marketCap: 3.8e11,
  },
  {
    symbol: "KO",
    name: "Coca-Cola",
    sector: "Consumer Staples",
    pe: 24.1,
    marketCap: 2.6e11,
  },
];

describe("filterRows", () => {
  it("keeps every row for empty text", () => {
    expect(filterRows(rows, "   ")).toHaveLength(4);
  });

  it("matches symbol, name and sector case-insensitively", () => {
    expect(filterRows(rows, "aapl").map((r) => r.symbol)).toEqual(["AAPL"]);
    expect(filterRows(rows, "EXXON").map((r) => r.symbol)).toEqual(["XOM"]);
    expect(filterRows(rows, "health").map((r) => r.symbol)).toEqual(["JNJ"]);
  });

  it("does not match numeric fields", () => {
    expect(filterRows(rows, "31.2")).toEqual([]);
  });
});

describe("sortRows", () => {
  it("sorts numbers descending and keeps missing values last in both directions", () => {
    expect(sortRows(rows, "pe", "desc").map((r) => r.symbol)).toEqual([
      "AAPL",
      "KO",
      "XOM",
      "JNJ",
    ]);
    expect(sortRows(rows, "pe", "asc").map((r) => r.symbol)).toEqual([
      "XOM",
      "KO",
      "AAPL",
      "JNJ",
    ]);
  });

  it("returns the original order when no key is chosen", () => {
    expect(sortRows(rows, null, "asc").map((r) => r.symbol)).toEqual([
      "AAPL",
      "XOM",
      "JNJ",
      "KO",
    ]);
  });

  it("sorts text keys alphabetically", () => {
    expect(sortRows(rows, "symbol", "asc").map((r) => r.symbol)).toEqual([
      "AAPL",
      "JNJ",
      "KO",
      "XOM",
    ]);
  });

  it("does not mutate its input", () => {
    const copy = [...rows];
    sortRows(rows, "marketCap", "asc");
    expect(rows).toEqual(copy);
  });
});

describe("numericKeys", () => {
  it("lists keys that hold at least one number", () => {
    expect(numericKeys(rows)).toEqual(["pe", "marketCap"]);
  });
});

describe("paginate", () => {
  const items = Array.from({ length: 60 }, (_, i) => i);

  it("returns the first page with 1-based bounds and totals", () => {
    const p = paginate(items, 1, 25);
    expect(p.pageRows).toHaveLength(25);
    expect(p).toMatchObject({ page: 1, pageCount: 3, from: 1, to: 25, total: 60 });
  });

  it("returns a short last page", () => {
    const p = paginate(items, 3, 25);
    expect(p.pageRows).toHaveLength(10);
    expect(p).toMatchObject({ from: 51, to: 60 });
  });

  it("clamps an out-of-range page into the valid range", () => {
    expect(paginate(items, 99, 25).page).toBe(3);
    expect(paginate(items, -4, 25).page).toBe(1);
  });

  it("reports zero bounds for an empty set", () => {
    expect(paginate([], 1, 25)).toMatchObject({
      pageRows: [],
      from: 0,
      to: 0,
      total: 0,
      pageCount: 1,
    });
  });
});

describe("buildScreenerCsv", () => {
  const provenance = {
    dsl: "pe < 35 AND beta < 1.3",
    universe: "SP500",
    sources: ["yfinance"],
    dataMode: "delayed_reference",
    asOf: "2026-11-01T10:00:00.000Z",
    matched: 2,
    scanned: 500,
    runId: "eqs-abc",
  };

  it("starts with a provenance comment block followed by the header row", () => {
    const csv = buildScreenerCsv(rows.slice(0, 1), ["symbol", "pe"], provenance);
    const lines = csv.split("\n");
    expect(lines[0]).toBe("# showMe EQS export");
    expect(lines).toContain("# Screen: pe < 35 AND beta < 1.3");
    expect(lines).toContain("# Data source: yfinance");
    expect(lines).toContain("# Received (UTC): 2026-11-01T10:00:00.000Z");
    expect(lines).toContain("# Matched: 2  Scanned: 500  Exported rows: 1");
    expect(lines).toContain("# Client run id: eqs-abc");
    expect(lines[lines.length - 2]).toBe("symbol,pe");
    expect(lines[lines.length - 1]).toBe("AAPL,31.2");
  });

  it("writes raw numbers and leaves missing values empty", () => {
    const csv = buildScreenerCsv([rows[2]], ["symbol", "pe"], provenance);
    expect(csv.endsWith("JNJ,")).toBe(true);
  });

  it("escapes commas and quotes in cell values", () => {
    const csv = buildScreenerCsv(
      [{ symbol: "JNJ", name: 'Johnson & Johnson, "Inc"' }],
      ["symbol", "name"],
      provenance,
    );
    expect(csv.endsWith('JNJ,"Johnson & Johnson, ""Inc"""')).toBe(true);
  });

  it("flattens newlines in provenance so comment lines stay single-line", () => {
    const csv = buildScreenerCsv([], ["symbol"], { ...provenance, dsl: "pe < 1\nDROP" });
    expect(csv.split("\n")[1]).toBe("# Screen: pe < 1 DROP");
  });

  it("states unknown data mode and an empty source honestly", () => {
    const csv = buildScreenerCsv([], ["symbol"], {
      ...provenance,
      sources: [],
      dataMode: null,
      matched: null,
      scanned: null,
    });
    expect(csv).toContain("# Data source: none");
    expect(csv).toContain("# Data mode: unknown");
    expect(csv).toContain("# Matched: unknown  Scanned: unknown  Exported rows: 0");
  });
});
