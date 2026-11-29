import { describe, expect, it } from "vitest";
import { FormulaParseError, type Node } from "./ast";
import { formatFormula } from "./format";
import { parseFormula } from "./parse";
import { tokenize } from "./tokenize";
import { collectRefs, shiftForPaste } from "./rewrite";

function roundTrip(text: string): string {
  return formatFormula(parseFormula(text));
}

describe("tokenizer", () => {
  it("folds ranges and sheet prefixes into one reference token", () => {
    const [t] = tokenize("'My data'!$A$1:B2");
    expect(t).toMatchObject({
      k: "ref",
      sheet: "My data",
      a: { row: 0, col: 0, absRow: true, absCol: true },
    });
  });

  it("keeps function names with digits and dots intact", () => {
    const tokens = tokenize("LOG10(100)+STDEV.S(A1:A3)");
    expect(tokens[0]).toMatchObject({ k: "func", v: "LOG10" });
    expect(tokens.find((t) => t.k === "func" && t.v === "STDEV.S")).toBeDefined();
  });

  it("reports unterminated text and unknown error literals", () => {
    expect(() => tokenize('"abc')).toThrow(FormulaParseError);
    expect(() => tokenize("#FOO!")).toThrow(FormulaParseError);
  });
});

describe("parser precedence", () => {
  it("binds exponent tighter than multiplication and unary minus tighter than exponent Excel-style", () => {
    expect(roundTrip("=2+3*4^2")).toBe("=2+3*4^2");
    // -2^2 is (-2)^2 in Excel, so the power node sits at the top with the negation inside it.
    expect(parseFormula("=-2^2")).toMatchObject({
      t: "bin",
      op: "^",
      a: { t: "un", op: "-" },
    });
  });

  it("treats exponent as left associative", () => {
    expect(parseFormula("=2^3^2")).toMatchObject({
      t: "bin",
      op: "^",
      a: { t: "bin", op: "^" },
    });
  });

  it("gives comparison the lowest precedence and & sits between comparison and +", () => {
    const node = parseFormula('="a"&1+2=3') as Node;
    expect(node).toMatchObject({ t: "bin", op: "=" });
    expect((node as { a: Node }).a).toMatchObject({ t: "bin", op: "&" });
  });

  it("applies percent before unary minus", () => {
    expect(parseFormula("=-50%")).toMatchObject({ t: "un", x: { t: "pct" } });
  });

  it("keeps explicit parentheses in the tree so the text round-trips", () => {
    expect(roundTrip("=(1+2)*3")).toBe("=(1+2)*3");
  });

  it("parses empty function arguments as empty nodes", () => {
    expect(parseFormula("=IF(A1,,3)")).toMatchObject({
      t: "call",
      name: "IF",
      args: [{ t: "ref" }, { t: "empty" }, { t: "num" }],
    });
  });

  it("accepts a formula with or without its leading equals sign", () => {
    expect(formatFormula(parseFormula("SUM(1,2)"))).toBe("=SUM(1,2)");
  });
});

describe("references", () => {
  it("normalises range corners to top-left then bottom-right", () => {
    expect(roundTrip("=B3:A1")).toBe("=A1:B3");
  });

  it("quotes sheet names that need it and keeps simple ones bare", () => {
    expect(roundTrip("='My data'!A1:B2")).toBe("='My data'!A1:B2");
    expect(roundTrip("=Sheet2!A1")).toBe("=Sheet2!A1");
    expect(roundTrip("='It''s'!A1")).toBe("='It''s'!A1");
  });

  it("round trips absolute references", () => {
    expect(roundTrip("=$A$1+B$2")).toBe("=$A$1+B$2");
  });

  it("collects references with their owning sheet", () => {
    const refs = collectRefs(parseFormula("=A1+Other!B2:C3+D4"), "Main");
    expect(refs).toEqual([
      { sheet: "Main", r1: 0, c1: 0, r2: 0, c2: 0 },
      { sheet: "Other", r1: 1, c1: 1, r2: 2, c2: 2 },
      { sheet: "Main", r1: 3, c1: 3, r2: 3, c2: 3 },
    ]);
  });

  it("shifts relative references on paste and leaves absolute ones alone", () => {
    expect(formatFormula(shiftForPaste(parseFormula("=A1+$A$1+B$2"), 1, 2))).toBe(
      "=C2+$A$1+D$2",
    );
  });

  it("turns references pushed off the grid into #REF!", () => {
    expect(formatFormula(shiftForPaste(parseFormula("=A1"), -1, 0))).toBe("=#REF!");
  });
});

describe("syntax errors", () => {
  it.each(["=1+", "=SUM(1,2", "=(1", "=1 2", "=)", "=A1:", "=*2", "=1,2"])(
    "rejects %s",
    (text) => {
      expect(() => parseFormula(text)).toThrow(FormulaParseError);
    },
  );

  it("rejects an empty formula", () => {
    expect(() => parseFormula("=")).toThrow(FormulaParseError);
  });
});
