import { describe, expect, it } from "vitest";
import { parseCellPart } from "../address";
import { Workbook } from "../workbook";
import { lookupFunction, supportedFunctionNames } from "./index";

type Input = string | number | boolean | null;

/** 2024-01-15 12:00 UTC, so TODAY and NOW are deterministic. */
const FIXED_NOW = new Date(2024, 0, 15, 12, 0, 0);

/**
 * Evaluates `formula` in Z100 of a fresh workbook after writing `setup` (A1-style keys).
 * Error values come back as their code text, e.g. "#DIV/0!".
 */
function calc(formula: string, setup: Record<string, Input> = {}): unknown {
  const wb = new Workbook({ clock: () => FIXED_NOW });
  for (const [addr, input] of Object.entries(setup)) {
    const p = parseCellPart(addr);
    if (!p) throw new Error(`bad address ${addr}`);
    wb.setCell("Sheet1", p.row, p.col, input);
  }
  wb.setCell("Sheet1", 99, 25, formula);
  const v = wb.getValue("Sheet1", 99, 25);
  if (typeof v === "object" && v !== null) return v.code;
  return v;
}

describe("registry", () => {
  it("looks functions up case-insensitively and reports unknown names", () => {
    expect(lookupFunction("sum")?.name).toBe("SUM");
    expect(lookupFunction("NOPE")).toBeUndefined();
  });

  it("covers the Excel function families the spec asks for", () => {
    const names = supportedFunctionNames();
    expect(names.length).toBeGreaterThanOrEqual(70);
    for (const n of [
      "VLOOKUP",
      "HLOOKUP",
      "INDEX",
      "MATCH",
      "XLOOKUP",
      "NPV",
      "IRR",
      "XIRR",
      "PMT",
      "RATE",
      "NPER",
      "FV",
      "PV",
      "CORREL",
      "STDEV",
      "AVERAGEIF",
      "SUMIF",
      "COUNTIF",
      "IFERROR",
      "IFNA",
      "CONCAT",
      "TRIM",
      "ROUND",
      "LOG",
      "EDATE",
    ]) {
      expect(names).toContain(n);
    }
  });

  it("has no duplicate names", () => {
    const names = supportedFunctionNames();
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("math", () => {
  it("sums, multiplies and averages literal arguments", () => {
    expect(calc("=SUM(1,2,3)")).toBe(6);
    expect(calc('=SUM("2",3)')).toBe(5);
    expect(calc("=SUM(TRUE,1)")).toBe(2);
    expect(calc("=PRODUCT(2,3,4)")).toBe(24);
    expect(calc("=ABS(-5)")).toBe(5);
  });

  it("ignores text and blanks in ranges but not in direct arguments", () => {
    expect(calc("=SUM(A1:A3)", { A1: 1, A2: "x", A3: 3 })).toBe(4);
    expect(calc('=SUM(A1,"x")', { A1: 1 })).toBe("#VALUE!");
  });

  it("propagates an error found inside a range", () => {
    expect(calc("=SUM(A1:A2)", { A1: 1, A2: "=1/0" })).toBe("#DIV/0!");
  });

  it("rounds half away from zero", () => {
    expect(calc("=ROUND(2.5,0)")).toBe(3);
    expect(calc("=ROUND(-2.5,0)")).toBe(-3);
    expect(calc("=ROUND(1.005,2)")).toBe(1.01);
    expect(calc("=ROUND(1234.567,-2)")).toBe(1200);
  });

  it("rounds up and down toward and away from zero", () => {
    expect(calc("=ROUNDUP(3.201,2)")).toBe(3.21);
    expect(calc("=ROUNDUP(-3.201,2)")).toBe(-3.21);
    expect(calc("=ROUNDDOWN(3.299,1)")).toBe(3.2);
    expect(calc("=ROUNDDOWN(-3.299,1)")).toBe(-3.2);
    expect(calc("=TRUNC(-3.7)")).toBe(-3);
    expect(calc("=TRUNC(8.9999,2)")).toBe(8.99);
    expect(calc("=INT(-3.5)")).toBe(-4);
  });

  it("computes MOD with the sign of the divisor and reports zero division", () => {
    expect(calc("=MOD(-3,2)")).toBe(1);
    expect(calc("=MOD(5,0)")).toBe("#DIV/0!");
    expect(calc("=MOD(5.5,2)")).toBe(1.5);
  });

  it("handles powers, logs and roots", () => {
    expect(calc("=POWER(2,10)")).toBe(1024);
    expect(calc("=SQRT(16)")).toBe(4);
    expect(calc("=SQRT(-1)")).toBe("#NUM!");
    expect(calc("=LN(1)")).toBe(0);
    expect(calc("=LOG(8,2)")).toBeCloseTo(3, 10);
    expect(calc("=LOG10(1000)")).toBeCloseTo(3, 10);
    expect(calc("=LOG(0)")).toBe("#NUM!");
    expect(calc("=EXP(0)")).toBe(1);
  });

  it("rounds to multiples with CEILING and FLOOR", () => {
    expect(calc("=CEILING(2.1,0.5)")).toBe(2.5);
    expect(calc("=FLOOR(2.9,1)")).toBe(2);
    expect(calc("=FLOOR(2.9,0)")).toBe("#DIV/0!");
  });

  it("computes factorials, sign, parity and extremes", () => {
    expect(calc("=FACT(5)")).toBe(120);
    expect(calc("=SIGN(-4)")).toBe(-1);
    expect(calc("=EVEN(3)")).toBe(4);
    expect(calc("=ODD(2)")).toBe(3);
    expect(calc("=MIN(3,1,2)")).toBe(1);
    expect(calc("=MAX(A1:A3)", { A1: 4, A3: 9 })).toBe(9);
    expect(calc("=MIN(A1:A2)", {})).toBe(0);
  });

  it("evaluates SUMPRODUCT over ranges and element-wise products", () => {
    const setup = { A1: 1, A2: 2, A3: 3, B1: 4, B2: 5, B3: 6 };
    expect(calc("=SUMPRODUCT(A1:A3,B1:B3)", setup)).toBe(32);
    expect(calc("=SUMPRODUCT(A1:A3*B1:B3)", setup)).toBe(32);
    expect(calc("=SUMPRODUCT(A1:A3,B1:B2)", setup)).toBe("#VALUE!");
  });

  it("exposes pi and quotient", () => {
    expect(calc("=PI()")).toBeCloseTo(Math.PI, 12);
    expect(calc("=QUOTIENT(7,2)")).toBe(3);
  });
});

describe("operators", () => {
  it("follows Excel precedence", () => {
    expect(calc("=2+3*4")).toBe(14);
    expect(calc("=(2+3)*4")).toBe(20);
    expect(calc("=2^3^2")).toBe(64);
    expect(calc("=-2^2")).toBe(4);
    expect(calc("=10/4")).toBe(2.5);
    expect(calc("=50%")).toBe(0.5);
    expect(calc("=-50%")).toBe(-0.5);
  });

  it("concatenates with & and compares case-insensitively", () => {
    expect(calc('="a"&1&TRUE')).toBe("a1TRUE");
    expect(calc('="A"="a"')).toBe(true);
    expect(calc('="a"<>"b"')).toBe(true);
    expect(calc("=2>=2")).toBe(true);
  });

  it("reports division by zero and text in arithmetic", () => {
    expect(calc("=1/0")).toBe("#DIV/0!");
    expect(calc('=1+"a"')).toBe("#VALUE!");
    expect(calc("=0^-1")).toBe("#DIV/0!");
    expect(calc("=(-8)^0.5")).toBe("#NUM!");
  });

  it("treats a blank cell as zero in arithmetic and as empty text in concatenation", () => {
    expect(calc("=A1+5", {})).toBe(5);
    expect(calc('=A1&"x"', {})).toBe("x");
  });
});

describe("statistics", () => {
  it("computes averages, counts and medians", () => {
    expect(calc("=AVERAGE(2,4,6)")).toBe(4);
    expect(calc("=AVERAGE(A1:A2)", {})).toBe("#DIV/0!");
    expect(calc('=COUNT(1,"a",TRUE,A1:A3)', { A1: 5, A2: "x", A3: 7 })).toBe(4);
    expect(calc("=COUNTA(A1:A3)", { A1: 1, A3: "x" })).toBe(2);
    expect(calc("=COUNTBLANK(A1:A3)", { A1: 1, A3: 3 })).toBe(1);
    expect(calc("=MEDIAN(1,3,2,4)")).toBe(2.5);
  });

  it("computes sample and population deviations and variances", () => {
    const data = { A1: 2, A2: 4, A3: 4, A4: 4, A5: 5, A6: 5, A7: 7, A8: 9 };
    expect(calc("=STDEV.P(A1:A8)", data)).toBe(2);
    expect(calc("=STDEV.S(A1:A8)", data)).toBeCloseTo(Math.sqrt(32 / 7), 12);
    expect(calc("=VAR.P(1,2,3,4)")).toBe(1.25);
    expect(calc("=VAR.S(1,2,3,4)")).toBeCloseTo(5 / 3, 12);
    expect(calc("=STDEV(5)")).toBe("#DIV/0!");
  });

  it("computes correlation", () => {
    expect(
      calc("=CORREL(A1:A3,B1:B3)", { A1: 1, A2: 2, A3: 3, B1: 2, B2: 4, B3: 6 }),
    ).toBeCloseTo(1, 12);
    expect(calc("=CORREL(A1:A2,B1:B2)", { A1: 1, A2: 1, B1: 2, B2: 3 })).toBe("#DIV/0!");
  });

  it("picks the k-th largest and smallest values", () => {
    const data = { A1: 5, A2: 1, A3: 9 };
    expect(calc("=LARGE(A1:A3,2)", data)).toBe(5);
    expect(calc("=SMALL(A1:A3,1)", data)).toBe(1);
    expect(calc("=LARGE(A1:A3,4)", data)).toBe("#NUM!");
  });

  it("ranks values in descending order by default", () => {
    const data = { A1: 5, A2: 1, A3: 9 };
    expect(calc("=RANK(5,A1:A3)", data)).toBe(2);
    expect(calc("=RANK(9,A1:A3)", data)).toBe(1);
    expect(calc("=RANK(5,A1:A3,1)", data)).toBe(2);
    expect(calc("=RANK(7,A1:A3)", data)).toBe("#N/A");
  });

  it("interpolates percentiles inclusively", () => {
    expect(calc("=PERCENTILE.INC(A1:A4,0.5)", { A1: 1, A2: 2, A3: 3, A4: 4 })).toBe(2.5);
    expect(calc("=PERCENTILE.INC(A1:A4,1.5)", { A1: 1 })).toBe("#NUM!");
  });
});

describe("conditional statistics", () => {
  const setup = { A1: 1, A2: 2, A3: 3, A4: 4, B1: 10, B2: 20, B3: 30, B4: 40 };

  it("sums and counts with comparison criteria", () => {
    expect(calc('=SUMIF(A1:A4,">2")', setup)).toBe(7);
    expect(calc('=SUMIF(A1:A4,">=2",B1:B4)', setup)).toBe(90);
    expect(calc('=COUNTIF(A1:A4,"<3")', setup)).toBe(2);
    expect(calc("=COUNTIF(A1:A4,3)", setup)).toBe(1);
  });

  it("matches text with wildcards and not-equal criteria", () => {
    const words = { A1: "xa", A2: "xb", A3: "y" };
    expect(calc('=COUNTIF(A1:A3,"x*")', words)).toBe(2);
    expect(calc('=COUNTIF(A1:A3,"<>y")', words)).toBe(2);
    expect(calc('=COUNTIF(A1:A3,"x?")', words)).toBe(2);
  });

  it("averages matching cells and reports no matches", () => {
    expect(calc('=AVERAGEIF(A1:A4,">1")', setup)).toBe(3);
    expect(calc('=AVERAGEIF(A1:A4,">9")', setup)).toBe("#DIV/0!");
  });

  it("applies several criteria together", () => {
    const grid = { ...setup, C1: "a", C2: "b", C3: "a", C4: "b" };
    expect(calc('=SUMIFS(B1:B4,A1:A4,">1",C1:C4,"a")', grid)).toBe(30);
    expect(calc('=COUNTIFS(A1:A4,">1",C1:C4,"b")', grid)).toBe(2);
    expect(calc('=AVERAGEIFS(B1:B4,A1:A4,">=2",C1:C4,"b")', grid)).toBe(30);
  });
});

describe("logic", () => {
  it("chooses between values lazily", () => {
    expect(calc('=IF(TRUE,"y","n")')).toBe("y");
    expect(calc('=IF(0,"y","n")')).toBe("n");
    expect(calc("=IF(FALSE,1)")).toBe(false);
    expect(calc("=IF(TRUE,1,1/0)")).toBe(1);
    expect(calc("=IF(A1,,3)", { A1: 0 })).toBe(3);
  });

  it("catches errors with IFERROR and IFNA", () => {
    expect(calc('=IFERROR(1/0,"fallback")')).toBe("fallback");
    expect(calc("=IFERROR(5,0)")).toBe(5);
    expect(calc('=IFNA(1/0,"na")')).toBe("#DIV/0!");
    expect(calc('=IFNA(NA(),"na")')).toBe("na");
    expect(calc("=IFERROR(NA(),NA())")).toBe("#N/A");
  });

  it("combines logical values", () => {
    expect(calc("=AND(TRUE,1)")).toBe(true);
    expect(calc("=AND(TRUE,FALSE)")).toBe(false);
    expect(calc("=OR(FALSE,0)")).toBe(false);
    expect(calc("=NOT(TRUE)")).toBe(false);
    expect(calc("=XOR(TRUE,TRUE,TRUE)")).toBe(true);
    expect(calc('=AND("x")')).toBe("#VALUE!");
    expect(calc("=AND(A1:A2)", {})).toBe("#VALUE!");
  });

  it("supports IFS and SWITCH with defaults and misses", () => {
    expect(calc("=IFS(FALSE,1,TRUE,2)")).toBe(2);
    expect(calc("=IFS(FALSE,1)")).toBe("#N/A");
    expect(calc('=SWITCH(2,1,"a",2,"b")')).toBe("b");
    expect(calc('=SWITCH(9,1,"a","def")')).toBe("def");
    expect(calc('=SWITCH(9,1,"a")')).toBe("#N/A");
  });

  it("tests value types", () => {
    expect(calc("=ISNUMBER(1)")).toBe(true);
    expect(calc('=ISTEXT("a")')).toBe(true);
    expect(calc("=ISBLANK(A1)", {})).toBe(true);
    expect(calc("=ISERROR(1/0)")).toBe(true);
    expect(calc("=ISNA(#N/A)")).toBe(true);
    expect(calc("=ISERR(#N/A)")).toBe(false);
    expect(calc("=ISERR(1/0)")).toBe(true);
    expect(calc("=ISLOGICAL(TRUE)")).toBe(true);
    expect(calc("=ISEVEN(4)")).toBe(true);
    expect(calc("=ISODD(4)")).toBe(false);
  });
});

describe("text", () => {
  it("joins text", () => {
    expect(calc('=CONCAT("a","b",1)')).toBe("ab1");
    expect(calc('=CONCATENATE("x",A1:A2)', { A1: "y", A2: 2 })).toBe("xy2");
  });

  it("slices text", () => {
    expect(calc('=LEFT("hello",2)')).toBe("he");
    expect(calc('=RIGHT("hello",3)')).toBe("llo");
    expect(calc('=MID("hello",2,3)')).toBe("ell");
    expect(calc('=LEN("héllo")')).toBe(5);
    expect(calc('=LEFT("x",-1)')).toBe("#VALUE!");
  });

  it("changes case and trims spaces", () => {
    expect(calc('=UPPER("abc")')).toBe("ABC");
    expect(calc('=LOWER("ABC")')).toBe("abc");
    expect(calc('=PROPER("hello world-foo")')).toBe("Hello World-Foo");
    expect(calc('=TRIM("  a   b  ")')).toBe("a b");
  });

  it("formats numbers with TEXT patterns", () => {
    expect(calc('=TEXT(1234.5,"#,##0.00")')).toBe("1,234.50");
    expect(calc('=TEXT(0.256,"0.0%")')).toBe("25.6%");
    expect(calc('=TEXT(5,"0000")')).toBe("0005");
    expect(calc('=TEXT(-1.5,"0.0")')).toBe("-1.5");
    expect(calc('=TEXT(45292,"yyyy")')).toBe("2024");
  });

  it("formats dates and times with TEXT codes", () => {
    // 45292 is 2024-01-01; 45292.5 adds noon.
    expect(calc('=TEXT(45292,"yyyy-mm-dd")')).toBe("2024-01-01");
    expect(calc('=TEXT(45306,"dd mmm yyyy")')).toBe("15 Jan 2024");
    expect(calc('=TEXT(45306,"dddd, mmmm d")')).toBe("Monday, January 15");
    expect(calc('=TEXT(45306,"ddd")')).toBe("Mon");
    expect(calc('=TEXT(45292.5,"hh:mm:ss")')).toBe("12:00:00");
    expect(calc('=TEXT(45292.75,"h:mm AM/PM")')).toBe("6:00 PM");
    expect(calc('=TEXT(45292.25,"hh:mm AM/PM")')).toBe("06:00 AM");
    expect(calc('=TEXT(45292.5,"yy/m/d ""at"" h:mm")')).toBe("24/1/1 at 12:00");
    expect(calc('=TEXT(-1,"yyyy")')).toBe("#VALUE!");
    expect(calc('=TEXT(60,"yyyy-mm-dd")')).toBe("1900-02-29");
  });

  it("finds text with FIND (case-sensitive) and SEARCH (case-insensitive)", () => {
    expect(calc('=FIND("l","hello")')).toBe(3);
    expect(calc('=FIND("z","hello")')).toBe("#VALUE!");
    expect(calc('=SEARCH("L","hello")')).toBe(3);
    expect(calc('=FIND("l","hello",4)')).toBe(4);
    expect(calc('=FIND("L","hello")')).toBe("#VALUE!");
  });

  it("substitutes all or one occurrence", () => {
    expect(calc('=SUBSTITUTE("a-b-c","-","+")')).toBe("a+b+c");
    expect(calc('=SUBSTITUTE("a-b-c","-","+",2)')).toBe("a-b+c");
    expect(calc('=SUBSTITUTE("a-b-c","-","+",5)')).toBe("a-b-c");
  });

  it("repeats, compares exactly, converts values and characters", () => {
    expect(calc('=REPT("ab",3)')).toBe("ababab");
    expect(calc('=EXACT("a","A")')).toBe(false);
    expect(calc('=VALUE("3.5")')).toBe(3.5);
    expect(calc('=VALUE("x")')).toBe("#VALUE!");
    expect(calc("=CHAR(65)")).toBe("A");
    expect(calc('=CODE("A")')).toBe(65);
    expect(calc('=CODE("")')).toBe("#VALUE!");
  });
});

describe("lookup and reference", () => {
  const table = { A1: 1, B1: "one", A2: 2, B2: "two", A3: 3, B3: "three" };

  it("looks up vertically with exact and approximate matching", () => {
    expect(calc("=VLOOKUP(2,A1:B3,2,FALSE)", table)).toBe("two");
    expect(calc("=VLOOKUP(2.5,A1:B3,2,TRUE)", table)).toBe("two");
    expect(calc("=VLOOKUP(2.5,A1:B3,2)", table)).toBe("two");
    expect(calc("=VLOOKUP(9,A1:B3,2,FALSE)", table)).toBe("#N/A");
    expect(calc("=VLOOKUP(1,A1:B3,3,FALSE)", table)).toBe("#REF!");
  });

  it("looks up horizontally", () => {
    expect(calc('=HLOOKUP("y",D1:E2,2,FALSE)', { D1: "x", E1: "y", D2: 10, E2: 20 })).toBe(
      20,
    );
  });

  it("indexes rows, columns and single lines", () => {
    expect(calc("=INDEX(A1:B3,2,2)", table)).toBe("two");
    expect(calc("=INDEX(A1:A3,3)", table)).toBe(3);
    expect(calc("=INDEX(A1:B3,5,1)", table)).toBe("#REF!");
    expect(calc("=INDEX(A1:B3,0,1)", table)).toBe("#VALUE!");
  });

  it("matches positions with exact, ascending and descending types", () => {
    expect(calc("=MATCH(2,A1:A3,0)", table)).toBe(2);
    expect(calc("=MATCH(2.5,A1:A3,1)", table)).toBe(2);
    expect(calc("=MATCH(7,A1:A3,0)", table)).toBe("#N/A");
    // Descending list: the smallest value that is still >= 2.5 is 3, at position 1.
    expect(calc("=MATCH(2.5,A1:A3,-1)", { A1: 3, A2: 2, A3: 1 })).toBe(1);
  });

  it("looks up with XLOOKUP including fallback and match modes", () => {
    expect(calc("=XLOOKUP(2,A1:A3,B1:B3)", table)).toBe("two");
    expect(calc('=XLOOKUP(9,A1:A3,B1:B3,"none")', table)).toBe("none");
    expect(calc("=XLOOKUP(9,A1:A3,B1:B3)", table)).toBe("#N/A");
    expect(calc('=XLOOKUP(2.5,A1:A3,B1:B3,"x",-1)', table)).toBe("two");
    expect(calc('=XLOOKUP(2.5,A1:A3,B1:B3,"x",1)', table)).toBe("three");
    expect(calc("=XLOOKUP(2,A1:A3,B1:B2)", table)).toBe("#VALUE!");
  });

  it("chooses an argument by index", () => {
    expect(calc('=CHOOSE(2,"a","b","c")')).toBe("b");
    expect(calc('=CHOOSE(5,"a")')).toBe("#VALUE!");
  });

  it("counts rows and columns and reads positions", () => {
    expect(calc("=ROWS(A1:B3)")).toBe(3);
    expect(calc("=COLUMNS(A1:B3)")).toBe(2);
    expect(calc("=ROW(C5)")).toBe(5);
    expect(calc("=COLUMN(C5)")).toBe(3);
    expect(calc("=ROW()")).toBe(100);
    expect(calc("=COLUMN()")).toBe(26);
  });
});

describe("date", () => {
  it("converts between dates and Excel serial numbers", () => {
    expect(calc("=DATE(2024,1,1)")).toBe(45292);
    expect(calc("=DATE(2024,1,15)")).toBe(45306);
    expect(calc("=DATE(1900,2,28)")).toBe(59);
    expect(calc("=DATE(1900,3,1)")).toBe(61);
    expect(calc("=DATE(2024,13,1)")).toBe(45658);
  });

  it("reads year, month and day from a serial", () => {
    expect(calc("=YEAR(45306)")).toBe(2024);
    expect(calc("=MONTH(45306)")).toBe(1);
    expect(calc("=DAY(45306)")).toBe(15);
    expect(calc("=YEAR(-5)")).toBe("#NUM!");
  });

  it("returns weekday numbers for each return type", () => {
    expect(calc("=WEEKDAY(45292)")).toBe(2);
    expect(calc("=WEEKDAY(45292,2)")).toBe(1);
    expect(calc("=WEEKDAY(45292,3)")).toBe(0);
    expect(calc("=WEEKDAY(45292,9)")).toBe("#NUM!");
  });

  it("moves by months with day clamping and returns month ends", () => {
    expect(calc("=EDATE(DATE(2024,1,31),1)")).toBe(45351);
    expect(calc("=EOMONTH(45292,1)")).toBe(45351);
    expect(calc("=EOMONTH(45292,0)")).toBe(45322);
  });

  it("computes DATEDIF units", () => {
    const start = "DATE(2020,1,15)";
    const end = "DATE(2024,3,10)";
    expect(calc(`=DATEDIF(${start},${end},"Y")`)).toBe(4);
    expect(calc(`=DATEDIF(${start},${end},"M")`)).toBe(49);
    expect(calc(`=DATEDIF(${end},${start},"Y")`)).toBe("#NUM!");
    expect(calc(`=DATEDIF(${start},${end},"X")`)).toBe("#NUM!");
  });

  it("computes day differences and working days", () => {
    expect(calc("=DAYS(DATE(2024,1,1),DATE(2023,1,1))")).toBe(365);
    expect(calc("=NETWORKDAYS(45292,45298)")).toBe(5);
  });

  it("returns today and now from the injected clock", () => {
    expect(calc("=TODAY()")).toBe(45306);
    expect(calc("=NOW()")).toBeCloseTo(45306.5, 10);
  });
});

describe("finance", () => {
  it("discounts cash flows with NPV", () => {
    expect(calc("=NPV(0.1,110)")).toBeCloseTo(100, 10);
    expect(calc("=NPV(0.1,110,121)")).toBeCloseTo(200, 10);
    expect(calc("=NPV(-1,10)")).toBe("#DIV/0!");
  });

  it("finds the internal rate of return", () => {
    expect(calc("=IRR(A1:A2)", { A1: -100, A2: 110 })).toBeCloseTo(0.1, 6);
    expect(calc("=IRR(A1:A2)", { A1: 100, A2: 110 })).toBe("#NUM!");
  });

  it("finds the XIRR and XNPV of dated flows", () => {
    const flows = { A1: -100, A2: 110, B1: 45292, B2: 45657 };
    expect(calc("=XNPV(0.1,A1:A2,B1:B2)", flows)).toBeCloseTo(0, 6);
    expect(calc("=XIRR(A1:A2,B1:B2)", flows)).toBeCloseTo(0.1, 6);
    expect(calc("=XIRR(A1:A2,B1:B2)", { A1: 1, A2: 2, B1: 1, B2: 2 })).toBe("#NUM!");
  });

  it("computes payments, present and future values, periods and rates", () => {
    expect(calc("=PMT(0,10,1000)")).toBe(-100);
    expect(calc("=PMT(0.1,2,1000)")).toBeCloseTo(-576.19, 2);
    expect(calc("=PV(0.1,2,-576.19)")).toBeCloseTo(1000, 1);
    expect(calc("=FV(0.1,2,-100)")).toBeCloseTo(210, 9);
    expect(calc("=NPER(0.1,-576.19,1000)")).toBeCloseTo(2, 2);
    expect(calc("=RATE(2,-576.19,1000)")).toBeCloseTo(0.1, 4);
    expect(calc("=NPER(0,0,0)")).toBe("#NUM!");
  });
});

describe("errors and names", () => {
  it("returns error literals and reports unknown functions", () => {
    expect(calc("=#DIV/0!")).toBe("#DIV/0!");
    expect(calc("=#N/A")).toBe("#N/A");
    expect(calc("=NOPE(1)")).toBe("#NAME?");
    expect(calc("=SOMENAME")).toBe("#NAME?");
  });

  it("checks argument counts", () => {
    expect(calc("=ABS()")).toBe("#VALUE!");
    expect(calc("=ABS(1,2)")).toBe("#VALUE!");
  });

  it("propagates errors through references and operators", () => {
    expect(calc("=A1+1", { A1: "=1/0" })).toBe("#DIV/0!");
    expect(calc("=SUM(1,#REF!)")).toBe("#REF!");
  });

  it("returns #VALUE! for a multi-cell range used as a single value", () => {
    expect(calc("=A1:A3", { A1: 1 })).toBe("#VALUE!");
    expect(calc("=A1:A1", { A1: 7 })).toBe(7);
  });
});
