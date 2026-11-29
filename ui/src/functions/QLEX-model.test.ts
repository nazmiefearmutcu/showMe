import { describe, expect, it } from "vitest";
import {
  buildPayload,
  csvTable,
  filterEndpoints,
  fmtValue,
  groupByModule,
  hasContent,
  initialValues,
  lineData,
  outputRows,
  statusNotice,
  type CatalogueEndpoint,
  type RunResult,
} from "./QLEX-model";

const MODULES = [
  { id: "pricing", title: "Option pricing", count: 2 },
  { id: "rates", title: "Short-rate bonds", count: 1 },
];

const ENDPOINTS: CatalogueEndpoint[] = [
  {
    id: "bs_price",
    module: "pricing",
    title: "Black-Scholes price and Greeks",
    description: "European option value.",
    params: [
      {
        name: "spot",
        label: "Spot",
        kind: "number",
        default: null,
        required: true,
        unit: "price",
        description: "",
        min: 0.000001,
      },
      {
        name: "paths",
        label: "Paths",
        kind: "integer",
        default: 100,
        required: false,
        unit: "",
        description: "",
        min: 10,
        max: 1000,
      },
      {
        name: "option_type",
        label: "Option type",
        kind: "choice",
        default: "call",
        required: false,
        unit: "",
        description: "",
        choices: ["call", "put"],
      },
      {
        name: "returns",
        label: "Returns",
        kind: "list",
        default: null,
        required: true,
        unit: "",
        description: "",
      },
    ],
    assumptions: ["Lognormal spot."],
    source: "local",
  },
  {
    id: "vasicek_zero",
    module: "rates",
    title: "Vasicek zero-coupon bond",
    description: "Bond price.",
    params: [],
    assumptions: [],
    source: "local",
  },
];

describe("QLEX search and tree", () => {
  it("matches id, title, description and module title case-insensitively", () => {
    expect(filterEndpoints(ENDPOINTS, MODULES, "BS_PRICE").map((e) => e.id)).toEqual([
      "bs_price",
    ]);
    expect(filterEndpoints(ENDPOINTS, MODULES, "bond").map((e) => e.id)).toEqual([
      "vasicek_zero",
    ]);
    expect(filterEndpoints(ENDPOINTS, MODULES, "short-rate").map((e) => e.id)).toEqual([
      "vasicek_zero",
    ]);
    expect(filterEndpoints(ENDPOINTS, MODULES, "   ")).toHaveLength(2);
    expect(filterEndpoints(ENDPOINTS, MODULES, "nothing-like-this")).toEqual([]);
  });

  it("groups endpoints under their module and drops empty modules", () => {
    const groups = groupByModule(
      ENDPOINTS.filter((e) => e.module === "rates"),
      MODULES,
    );
    expect(groups.map((g) => g.id)).toEqual(["rates"]);
    expect(groups[0]?.endpoints.map((e) => e.id)).toEqual(["vasicek_zero"]);
  });
});

describe("QLEX generated form", () => {
  it("starts from schema defaults and leaves required fields blank", () => {
    const values = initialValues(ENDPOINTS[0]!);
    expect(values).toEqual({ spot: "", paths: "100", option_type: "call", returns: "" });
  });

  it("rejects a missing required number before any request is sent", () => {
    const built = buildPayload(ENDPOINTS[0]!, initialValues(ENDPOINTS[0]!));
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.errors.map((e) => e.param)).toEqual(["spot", "returns"]);
      expect(built.errors[0]?.message).toContain("required");
    }
  });

  it("parses numbers, checks bounds and whole numbers, and keeps list text", () => {
    const base = { spot: "100", paths: "50", option_type: "put", returns: "0.01, -0.02" };
    const ok = buildPayload(ENDPOINTS[0]!, base);
    expect(ok).toEqual({
      ok: true,
      params: { spot: 100, paths: 50, option_type: "put", returns: "0.01, -0.02" },
    });

    const low = buildPayload(ENDPOINTS[0]!, { ...base, paths: "5" });
    expect(low.ok).toBe(false);
    if (!low.ok)
      expect(low.errors[0]).toEqual({
        param: "paths",
        message: "Paths must be at least 10.",
      });

    const frac = buildPayload(ENDPOINTS[0]!, { ...base, paths: "10.5" });
    if (!frac.ok) expect(frac.errors[0]?.message).toContain("whole number");

    const text = buildPayload(ENDPOINTS[0]!, { ...base, spot: "abc" });
    if (!text.ok) expect(text.errors[0]?.message).toContain("must be a number");

    const choice = buildPayload(ENDPOINTS[0]!, { ...base, option_type: "straddle" });
    if (!choice.ok) expect(choice.errors[0]?.param).toBe("option_type");
  });

  it("omits a blank optional field so the server default applies", () => {
    const built = buildPayload(ENDPOINTS[0]!, {
      spot: "1",
      paths: "",
      option_type: "call",
      returns: "0.1, 0.2",
    });
    expect(built.ok).toBe(true);
    if (built.ok) expect(built.params).not.toHaveProperty("paths");
  });
});

describe("QLEX results", () => {
  const result: RunResult = {
    status: "ok",
    endpoint: "vasicek_yield_curve",
    outputs: { price: 1.5, missing: null },
    rows: [],
    series: [
      {
        name: "Vasicek",
        unit: "decimal",
        x_label: "maturity",
        points: [
          [1, 0.04],
          [2, null],
          [3, 0.05],
        ],
      },
      {
        name: "CIR",
        unit: "decimal",
        x_label: "maturity",
        points: [
          [2, 0.03],
          [3, 0.035],
        ],
      },
    ],
    warnings: [],
    errors: [],
    assumptions: ["Flat parameters."],
    source: "local",
    as_of: "2026-11-29T10:00:00+00:00",
  };

  it("formats scalars with gaps as dashes and never as zeros", () => {
    expect(fmtValue(null)).toBe("—");
    expect(fmtValue(undefined)).toBe("—");
    expect(fmtValue(Number.NaN)).toBe("—");
    expect(fmtValue(1.23456789)).toBe("1.234568");
    expect(fmtValue(0.00001234)).toBe("1.2340e-5");
    expect(outputRows(result.outputs)).toEqual([
      { metric: "missing", value: "—" },
      { metric: "price", value: "1.5" },
    ]);
  });

  it("aligns series on the union of x with null gaps and caps at 25 series", () => {
    const data = lineData(result.series);
    expect(data).not.toBeNull();
    expect(data?.x).toEqual([1, 2, 3]);
    expect(data?.yTickLabels).toEqual(["Vasicek", "CIR"]);
    expect(data?.z).toEqual([
      [0.04, null, 0.05],
      [null, 0.03, 0.035],
    ]);
    const many = Array.from({ length: 30 }, (_, i) => ({
      name: `s${i}`,
      unit: "",
      x_label: "x",
      points: [
        [1, 1],
        [2, 2],
      ] as Array<[number, number]>,
    }));
    expect(lineData(many)?.yTickLabels).toHaveLength(25);
  });

  it("returns no chart data for a single x or empty series", () => {
    expect(lineData([])).toBeNull();
    expect(lineData([{ name: "a", unit: "", x_label: "x", points: [[1, 2]] }])).toBeNull();
  });

  it("builds CSV from rows, then from the aligned series, then from the outputs", () => {
    const rowed = csvTable({
      ...result,
      rows: [
        { strike: 90, price: 12.5 },
        { strike: 100, price: null },
      ],
    });
    expect(rowed.header).toEqual(["strike", "price"]);
    expect(rowed.rows[1]).toEqual([100, null]);
    const curve = csvTable(result);
    expect(curve.header).toEqual(["maturity", "Vasicek", "CIR"]);
    expect(curve.rows[1]).toEqual([2, null, 0.03]);
    const scalar = csvTable({ ...result, series: [] });
    expect(scalar.header).toEqual(["metric", "value"]);
  });

  it("reports content and status notices", () => {
    expect(hasContent(result)).toBe(true);
    expect(hasContent({ ...result, outputs: {}, series: [], rows: [] })).toBe(false);
    expect(statusNotice("ok")).toBeNull();
    expect(statusNotice("input_error")).toContain("inputs");
    expect(statusNotice("fit_failed")).toContain("converge");
  });
});
