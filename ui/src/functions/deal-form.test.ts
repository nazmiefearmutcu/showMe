import { describe, expect, it } from "vitest";
import {
  blankRow,
  buildPayload,
  fieldValue,
  formKey,
  initialValues,
  payloadKey,
  splitList,
  toNumber,
  tableRows,
  withField,
  withRows,
  type FormSpec,
} from "./deal-form";

const spec: FormSpec = {
  fields: [
    { id: "a", path: "a", label: "A", kind: "number", value: "10" },
    { id: "rate", path: "deep.rate", label: "Rate", kind: "pct", value: "25" },
    { id: "blank", path: "blank", label: "Blank", kind: "number", value: "" },
    { id: "bad", path: "bad", label: "Bad", kind: "number", value: "abc" },
    { id: "name", path: "name", label: "Name", kind: "text", value: "  x  " },
    { id: "ramp", path: "ramp", label: "Ramp", kind: "pctlist", value: "50, 100" },
    { id: "list", path: "list", label: "List", kind: "list", value: "1 2;3" },
    { id: "mode", path: "mode", label: "Mode", kind: "select", value: "fixed" },
  ],
  tables: [
    {
      id: "rows",
      path: "rows",
      label: "Rows",
      columns: [
        { key: "name", label: "Name", kind: "text" },
        { key: "amount", label: "Amount", kind: "number" },
        { key: "rate", label: "Rate", kind: "pct" },
        { key: "on", label: "On", kind: "flag" },
      ],
      rows: [
        { name: "T1", amount: "5", rate: "8", on: "yes" },
        { name: "", amount: "", rate: "", on: "" },
      ],
    },
  ],
};

const SCOPE = "s";

describe("buildPayload", () => {
  it("converts percentages, lists and text and writes nested paths", () => {
    const { payload, errors } = buildPayload(SCOPE, spec, initialValues(SCOPE, spec));
    expect(payload.a).toBe(10);
    expect(payload.deep).toEqual({ rate: 0.25 });
    expect(payload.name).toBe("x");
    expect(payload.ramp).toEqual([0.5, 1]);
    expect(payload.list).toEqual([1, 2, 3]);
    expect(payload.mode).toBe("fixed");
    expect(errors).toEqual(["Bad: must be a number"]);
  });

  it("leaves blank inputs out instead of sending zero", () => {
    const { payload } = buildPayload(SCOPE, spec, initialValues(SCOPE, spec));
    expect("blank" in payload).toBe(false);
    expect("bad" in payload).toBe(false);
  });

  it("drops empty table rows and converts flags and percentages", () => {
    const { payload, errors } = buildPayload(SCOPE, spec, initialValues(SCOPE, spec));
    expect(payload.rows).toEqual([{ name: "T1", amount: 5, rate: 0.08, on: true }]);
    expect(errors.some((e) => e.startsWith("Rows row"))).toBe(false);
  });

  it("omits a table with no rows so the backend names it as missing", () => {
    const values = withRows(initialValues(SCOPE, spec), SCOPE, "rows", []);
    const { payload } = buildPayload(SCOPE, spec, values);
    expect("rows" in payload).toBe(false);
  });

  it("names the row and column of a bad table cell", () => {
    const values = withRows(initialValues(SCOPE, spec), SCOPE, "rows", [
      { name: "T", amount: "x", rate: "", on: "" },
    ]);
    const { errors } = buildPayload(SCOPE, spec, values);
    expect(errors).toContain("Rows row 1: Amount: must be a number");
  });

  it("reads the scoped value of an edited field", () => {
    const values = withField(initialValues(SCOPE, spec), SCOPE, "a", "42");
    expect(fieldValue(SCOPE, values, "a")).toBe("42");
    expect(buildPayload(SCOPE, spec, values).payload.a).toBe(42);
  });

  it("keeps scopes apart in form state", () => {
    const values = initialValues(SCOPE, spec);
    expect(formKey(SCOPE, "a")).toBe("s.a");
    expect(fieldValue("other", values, "a")).toBe("");
  });
});

describe("helpers", () => {
  it("splits lists on commas, spaces and semicolons", () => {
    expect(splitList("1, 2 ; 3")).toEqual(["1", "2", "3"]);
    expect(splitList("   ")).toEqual([]);
  });

  it("builds blank rows from the column list", () => {
    expect(blankRow(spec.tables[0].columns)).toEqual({
      name: "",
      amount: "",
      rate: "",
      on: "",
    });
  });

  it("returns table rows and an empty list for unknown tables", () => {
    const values = initialValues(SCOPE, spec);
    expect(tableRows(SCOPE, values, "rows")).toHaveLength(2);
    expect(tableRows(SCOPE, values, "missing")).toEqual([]);
  });

  it("produces a stable key for identical requests", () => {
    expect(payloadKey({ analysis: "lbo", payload: "{}" })).toBe(
      payloadKey({ analysis: "lbo", payload: "{}" }),
    );
  });
});

describe("decimal and grouped numbers (review fix)", () => {
  const commaSpec: FormSpec = {
    fields: [
      { id: "x", path: "x", label: "X", kind: "number", value: "" },
      { id: "p", path: "p", label: "P", kind: "pct", value: "" },
    ],
    tables: [],
  };

  it("reads a decimal comma as a decimal, never as a thousands separator", () => {
    const { payload, errors } = buildPayload(SCOPE, commaSpec, {
      [formKey(SCOPE, "x")]: "2,5",
      [formKey(SCOPE, "p")]: "2,5",
    });
    expect(errors).toEqual([]);
    expect(payload.x).toBe(2.5);
    expect(payload.p).toBe(0.025);
  });

  it("reads grouped thousands and dotted decimals", () => {
    expect(toNumber("1,000")).toBe(1000);
    expect(toNumber("1,000.5")).toBe(1000.5);
    expect(toNumber("2.5")).toBe(2.5);
  });

  it("names text that mixes separators instead of guessing", () => {
    const { payload, errors } = buildPayload(SCOPE, commaSpec, {
      [formKey(SCOPE, "x")]: "2,5,6",
      [formKey(SCOPE, "p")]: "",
    });
    expect(errors).toEqual(["X: must be a number"]);
    expect(payload.x).toBeUndefined();
  });

  it("keeps decimal commas inside a percentage list", () => {
    expect(splitList("2,5 10,25")).toEqual(["2,5", "10,25"]);
    expect(splitList("1, 2")).toEqual(["1", "2"]);
    const listSpec: FormSpec = {
      fields: [{ id: "r", path: "r", label: "Ramp", kind: "pctlist", value: "" }],
      tables: [],
    };
    const { payload, errors } = buildPayload(SCOPE, listSpec, {
      [formKey(SCOPE, "r")]: "2,5 10",
    });
    expect(errors).toEqual([]);
    expect(payload.r).toEqual([0.025, 0.1]);
  });
});
