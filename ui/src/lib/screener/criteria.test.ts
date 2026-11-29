import { describe, expect, it } from "vitest";
import {
  CRITERION_FIELDS,
  SECTORS,
  applyUniversePick,
  compileCriteria,
  compileCriterion,
  opsFor,
  parseCriterionNumber,
  fieldByKey,
  readFacets,
  universePickValue,
  type Criterion,
} from "./criteria";

function crit(partial: Partial<Criterion>): Criterion {
  return { id: "t", field: "marketCap", op: ">", value: "", value2: "", ...partial };
}

describe("parseCriterionNumber", () => {
  it("expands K/M/B/T suffixes when allowed", () => {
    expect(parseCriterionNumber("50B", true)).toBe(50e9);
    expect(parseCriterionNumber("2.5t", true)).toBe(2.5e12);
    expect(parseCriterionNumber("250k", true)).toBe(250e3);
    expect(parseCriterionNumber("1,000", true)).toBe(1000);
  });

  it("rejects suffixes on fields that do not allow them", () => {
    expect(parseCriterionNumber("35B", false)).toBeNull();
  });

  it("returns null for anything that is not a plain number", () => {
    expect(parseCriterionNumber("", true)).toBeNull();
    expect(parseCriterionNumber("abc", true)).toBeNull();
    expect(parseCriterionNumber("12x", true)).toBeNull();
    expect(parseCriterionNumber("1e9", true)).toBeNull();
  });

  it("accepts negatives and leading-dot decimals", () => {
    expect(parseCriterionNumber("-3", false)).toBe(-3);
    expect(parseCriterionNumber(".5", false)).toBe(0.5);
  });
});

describe("compileCriterion", () => {
  it("compiles a numeric row with a suffix to a DSL clause", () => {
    expect(compileCriterion(crit({ value: "50B" }))).toEqual({
      clause: "marketCap > 50000000000",
    });
  });

  it("converts percent fields from percent points to a fraction", () => {
    const out = compileCriterion(crit({ field: "dividendYield", op: ">", value: "4" }));
    expect(out.clause).toBe("dividendYield > 0.04");
  });

  it("offers only fields the live screener rows carry (no silent zero-match rows)", () => {
    const keys = CRITERION_FIELDS.map((f) => f.key);
    expect(keys).not.toContain("changePct");
    expect(keys).not.toContain("volume");
  });

  it("uses the sector names the live rows emit, not GICS labels", () => {
    expect(SECTORS).toContain("Technology");
    expect(SECTORS).toContain("Healthcare");
    expect(SECTORS).not.toContain("Information Technology");
    expect(SECTORS).not.toContain("Health Care");
  });

  it("compiles a between row to two bounded clauses", () => {
    expect(
      compileCriterion(crit({ field: "pe", op: "between", value: "10", value2: "20" }))
        .clause,
    ).toBe("pe >= 10 AND pe <= 20");
  });

  it("rejects a between row whose bounds are reversed", () => {
    expect(
      compileCriterion(crit({ field: "pe", op: "between", value: "20", value2: "10" }))
        .error,
    ).toMatch(/lower bound is above/);
  });

  it("names the criterion when a value is not a number", () => {
    const out = compileCriterion(crit({ field: "pe", op: "<", value: "fast" }));
    expect(out.error).toBe('P/E < fast: "fast" is not a number (x).');
  });

  it("requires a sector value and forbids quotes in text values", () => {
    expect(compileCriterion(crit({ field: "sector", op: "=", value: "" })).error).toMatch(
      /enter a value/,
    );
    expect(
      compileCriterion(crit({ field: "sector", op: "=", value: 'Ener"gy' })).error,
    ).toMatch(/remove the double quotes/);
  });

  it("compiles a sector equality with quoted text", () => {
    expect(
      compileCriterion(crit({ field: "sector", op: "=", value: "Energy" })).clause,
    ).toBe('sector = "Energy"');
  });

  it("rejects an operator that does not apply to the field", () => {
    expect(compileCriterion(crit({ field: "sector", op: ">", value: "x" })).error).toMatch(
      /operator > is not valid/,
    );
  });

  it("rejects an unknown field", () => {
    expect(compileCriterion(crit({ field: "nope", value: "1" })).error).toMatch(
      /Choose a field/,
    );
  });
});

describe("compileCriteria", () => {
  it("joins valid rows with AND", () => {
    const out = compileCriteria([
      crit({ id: "a", field: "marketCap", op: ">", value: "50B" }),
      crit({ id: "b", field: "pe", op: "<", value: "35" }),
    ]);
    expect(out.dsl).toBe("marketCap > 50000000000 AND pe < 35");
    expect(out.issues).toEqual([]);
  });

  it("produces no DSL while any row is invalid, and reports the bad row by id", () => {
    const out = compileCriteria([
      crit({ id: "ok", field: "pe", op: "<", value: "35" }),
      crit({ id: "bad", field: "pe", op: "<", value: "" }),
    ]);
    expect(out.dsl).toBeNull();
    expect(out.issues.map((i) => i.id)).toEqual(["bad"]);
  });

  it("returns an empty DSL when there are no rows", () => {
    expect(compileCriteria([])).toEqual({ dsl: "", clauses: [], issues: [] });
  });
});

describe("field metadata", () => {
  it("offers only equality operators for text fields", () => {
    expect(opsFor(fieldByKey("sector"))).toEqual(["=", "!="]);
  });

  it("offers between for numeric fields", () => {
    expect(opsFor(fieldByKey("pe"))).toContain("between");
  });
});

describe("screener criteria — region and exchange fields", () => {
  it("compiles a country row to a quoted DSL clause on the country column", () => {
    const out = compileCriterion(
      crit({ field: "country", op: "=", value: "United States" }),
    );
    expect(out.clause).toBe('country = "United States"');
  });

  it("compiles an exchange row and rejects a comparison operator for text fields", () => {
    expect(
      compileCriterion(crit({ field: "exchange", op: "=", value: "NYSE" })).clause,
    ).toBe('exchange = "NYSE"');
    expect(
      compileCriterion(crit({ field: "country", op: ">", value: "France" })).error,
    ).toMatch(/operator > is not valid/);
  });

  it("names the row when the region value is empty", () => {
    expect(compileCriterion(crit({ field: "country", op: "=", value: " " })).error).toMatch(
      /Region \(country\): enter a value/,
    );
  });

  it("exposes country and exchange as criterion fields", () => {
    expect(fieldByKey("country")?.dsl).toBe("country");
    expect(fieldByKey("exchange")?.dsl).toBe("exchange");
  });
});

describe("screener criteria — universe pickers", () => {
  it("adds an equality row for a picked region", () => {
    const next = applyUniversePick([], "country", "France");
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ field: "country", op: "=", value: "France" });
    expect(compileCriteria(next).dsl).toBe('country = "France"');
  });

  it("updates the existing picker row instead of adding a second one", () => {
    const start = [crit({ id: "a", field: "country", op: "=", value: "France" })];
    const next = applyUniversePick(start, "country", "Germany");
    expect(next).toHaveLength(1);
    expect(next[0].value).toBe("Germany");
    expect(next[0].id).toBe("a");
  });

  it("clears the picker's equality rows when the choice is Any", () => {
    const start = [
      crit({ id: "a", field: "country", op: "=", value: "France" }),
      crit({ id: "b", field: "pe", op: "<", value: "20" }),
    ];
    const next = applyUniversePick(start, "country", "");
    expect(next.map((c) => c.id)).toEqual(["b"]);
  });

  it("never touches a country row that uses the != operator", () => {
    const start = [crit({ id: "n", field: "country", op: "!=", value: "France" })];
    expect(applyUniversePick(start, "country", "")).toEqual(start);
    const next = applyUniversePick(start, "country", "Japan");
    expect(next).toHaveLength(2);
  });

  it("reads the current picker value from the first equality row", () => {
    const rows = [crit({ field: "sector", op: "=", value: "Energy" })];
    expect(universePickValue(rows, "sector")).toBe("Energy");
    expect(universePickValue(rows, "exchange")).toBe("");
  });

  it("uses the sector list for the sector picker through the same rows", () => {
    expect(SECTORS).toContain("Energy");
    const next = applyUniversePick([], "sector", "Energy");
    expect(compileCriteria(next).dsl).toBe('sector = "Energy"');
  });
});

describe("screener criteria — facets from response metadata", () => {
  it("keeps only non-empty strings for each facet list", () => {
    expect(
      readFacets({
        country: ["France", "", 3, "United States"],
        exchange: ["NYSE"],
        sector: null,
      }),
    ).toEqual({ country: ["France", "United States"], exchange: ["NYSE"], sector: [] });
  });

  it("reads empty facets when metadata is absent", () => {
    expect(readFacets(undefined)).toEqual({ country: [], exchange: [], sector: [] });
    expect(readFacets("not-an-object")).toEqual({ country: [], exchange: [], sector: [] });
  });
});

