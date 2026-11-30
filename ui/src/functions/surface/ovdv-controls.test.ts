import { describe, expect, it } from "vitest";
import type { FunctionManifest, InputSpec } from "@/manifest/types";
import {
  dteCaption,
  ivCaption,
  ovdvOptionLabel,
  ovdvStripFromManifest,
  parseDteField,
  parseOptionalNumber,
  quoteCaption,
  strikeCaption,
} from "./ovdv-controls";

function spec(name: string, patch: Partial<InputSpec>): InputSpec {
  return {
    name,
    label: name,
    control: "number",
    required: false,
    description: `${name} help`,
    depends_on: [],
    ...patch,
  } as InputSpec;
}

/** The four OVDV strip inputs as the seed declares them (ovdv_seed.py). */
const seedManifest = {
  code: "OVDV",
  inputs: [
    spec("pair", { label: "Pair", control: "symbol_picker" }),
    spec("dte_min", { label: "DTE min", min: 0, max: 3650, step: 1, unit: "days" }),
    spec("dte_max", { label: "DTE max", min: 0, max: 3650, step: 1, unit: "days" }),
    spec("strike_window_pct", {
      label: "Strike window",
      min: 0,
      max: 100,
      step: 5,
      unit: "%",
    }),
    spec("iv_method", {
      label: "IV method",
      control: "select",
      options: ["realized_stdev", "realized_ewma"],
    }),
  ],
  defaults: { strike_window_pct: 0, iv_method: "realized_stdev" },
} as unknown as Pick<FunctionManifest, "inputs" | "defaults">;

describe("ovdvStripFromManifest", () => {
  it("returns nothing until the manifest is loaded", () => {
    expect(ovdvStripFromManifest(null)).toEqual([]);
    expect(ovdvStripFromManifest(undefined)).toEqual([]);
  });

  it("takes label, help, options, bounds and seed default from the seed, in strip order", () => {
    const strip = ovdvStripFromManifest(seedManifest);
    expect(strip.map((c) => c.name)).toEqual([
      "dte_min",
      "dte_max",
      "strike_window_pct",
      "iv_method",
    ]);
    const iv = strip.find((c) => c.name === "iv_method");
    expect(iv).toMatchObject({
      label: "IV method",
      kind: "select",
      options: ["realized_stdev", "realized_ewma"],
      seedDefault: "realized_stdev",
    });
    const strike = strip.find((c) => c.name === "strike_window_pct");
    expect(strike).toMatchObject({
      kind: "number",
      min: 0,
      max: 100,
      step: 5,
      unit: "%",
      seedDefault: 0,
    });
    expect(strip.find((c) => c.name === "dte_min")?.seedDefault).toBeNull();
  });

  it("leaves out a strip control the seed does not declare", () => {
    const partial = {
      inputs: [spec("iv_method", { control: "select", options: ["realized_stdev"] })],
      defaults: {},
    } as unknown as Pick<FunctionManifest, "inputs" | "defaults">;
    expect(ovdvStripFromManifest(partial).map((c) => c.name)).toEqual(["iv_method"]);
  });
});

describe("parseDteField", () => {
  it("treats blank as no bound and parses numbers", () => {
    expect(parseDteField("")).toBeNull();
    expect(parseDteField("   ")).toBeNull();
    expect(parseDteField("30")).toBe(30);
    expect(parseDteField(" 7 ")).toBe(7);
  });

  it("does not turn a non-number into a bound", () => {
    expect(parseDteField("soon")).toBeNull();
  });
});

describe("captions state the seed default or the user's choice", () => {
  it("names the DTE bound as the seed's open bound until the user sets one", () => {
    expect(dteCaption("", "min")).toBe("no lower bound (seed)");
    expect(dteCaption("", "max")).toBe("no upper bound (seed)");
    expect(dteCaption("45", "max")).toBe("45 days (you)");
  });

  it("marks the strike window as seed default, or the user's value beside the default", () => {
    expect(strikeCaption(0, 0)).toBe("default All delta buckets (seed)");
    expect(strikeCaption(10, 0)).toBe(
      "± 10% of forward (you); seed default All delta buckets",
    );
  });

  it("marks the IV method as seed default, or the user's choice beside the default", () => {
    expect(ivCaption("realized_stdev", "realized_stdev")).toBe(
      "default Realized stdev (seed)",
    );
    expect(ivCaption("realized_ewma", "realized_stdev")).toBe(
      "Realized EWMA (λ 0.94) (you); seed default Realized stdev",
    );
  });

  it("shows an unknown seed option as its raw value rather than hiding it", () => {
    expect(ovdvOptionLabel("iv_method", "realized_future")).toBe("realized_future");
  });
});

describe("25Δ quotes in the strip", () => {
  const withQuotes = {
    ...seedManifest,
    inputs: [
      ...seedManifest.inputs,
      spec("risk_reversal_25d", { label: "25Δ RR", min: -0.1, max: 0.1, step: 0.0001, unit: "vol" }),
      spec("butterfly_25d", { label: "25Δ BF", min: 0, max: 0.1, step: 0.0001, unit: "vol" }),
    ],
    defaults: { ...seedManifest.defaults, risk_reversal_25d: 0.002, butterfly_25d: 0.0015 },
  } as unknown as Pick<FunctionManifest, "inputs" | "defaults">;

  it("takes the quote bounds from the seed but never a seed placeholder as the value", () => {
    const rr = ovdvStripFromManifest(withQuotes).find((c) => c.name === "risk_reversal_25d");
    expect(rr?.min).toBe(-0.1);
    expect(rr?.max).toBe(0.1);
    expect(rr?.seedDefault).toBe(0.002);
    // The pane reads the text field, and blank is never sent as the seed value.
    expect(parseOptionalNumber("")).toBeNull();
  });

  it("captures blank as not quoted and a typed decimal in vol points", () => {
    expect(quoteCaption("")).toBe("not quoted (blank)");
    expect(quoteCaption("   ")).toBe("not quoted (blank)");
    expect(quoteCaption("0.002")).toBe("0.2 vol pts (you)");
    expect(quoteCaption("-0.0015")).toBe("-0.15 vol pts (you)");
  });

  it("parses optional numbers and treats text that is not a number as not set", () => {
    expect(parseOptionalNumber(" 0.0015 ")).toBe(0.0015);
    expect(parseOptionalNumber("abc")).toBeNull();
    expect(parseOptionalNumber("Infinity")).toBeNull();
  });
});
