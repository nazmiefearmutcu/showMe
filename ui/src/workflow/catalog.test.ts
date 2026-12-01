import { describe, expect, it } from "vitest";
import type { FunctionManifest, InputSpec } from "@/manifest/types";
import { WORKFLOW_TEMPLATES } from "./templates";
import { validateGraph } from "./validate";
import {
  buildNodeCatalog,
  defaultParams,
  paramSpecFromInput,
  resultPortType,
} from "./catalog";
import type { NodeDef } from "./types";

function input(
  partial: Partial<InputSpec> & Pick<InputSpec, "name" | "control">,
): InputSpec {
  return {
    label: partial.name,
    required: false,
    description: "",
    depends_on: [],
    ...partial,
  };
}

function manifest(
  code: string,
  inputs: InputSpec[],
  contract: { rows: boolean } | null = { rows: false },
  defaults: Record<string, unknown> = {},
): FunctionManifest {
  return {
    code,
    name: code,
    category: "equities",
    intent: "",
    asset_classes: [],
    inputs,
    defaults,
    provider_chain: { primary: "x", fallbacks: [], acceptable_modes: [] },
    caching: { ttl_seconds: 0, scope: "global", persist: false },
    output_contract: contract
      ? {
          must_have: [],
          rows: contract.rows,
          series: false,
          cards: false,
          warnings: true,
          next_actions: false,
        }
      : (null as unknown as FunctionManifest["output_contract"]),
    chart_grammar: null,
    table_schema: null,
    card_schema: null,
    methodology: "",
    formula_dict: {},
    field_dict: {},
    provenance: {
      require_source_list: true,
      require_as_of: true,
      require_latency_ms: true,
    },
    alerting: null,
    semantic_tests: [],
  } as unknown as FunctionManifest;
}

const ENTRY = (code: string) => ({ code, name: `${code} name`, category: "equities" });

function def(catalog: ReturnType<typeof buildNodeCatalog>, kind: string): NodeDef {
  const found = catalog.get(kind);
  if (!found) throw new Error(`missing ${kind}`);
  return found;
}

describe("buildNodeCatalog without a manifest", () => {
  it("keeps the free-form JSON params fallback and an any result port", () => {
    const catalog = buildNodeCatalog([ENTRY("ZZ")]);
    const node = def(catalog, "fn:ZZ");
    expect(node.freeParams).toBe(true);
    expect(node.params).toEqual([]);
    expect(node.outputs[0]?.type).toBe("any");
    expect(node.functionCode).toBe("ZZ");
  });
});

describe("buildNodeCatalog with a manifest", () => {
  const beta = manifest(
    "BETA",
    [
      input({
        name: "symbol",
        label: "Symbol",
        control: "symbol_picker",
        required: true,
        description: "Ticker",
      }),
      input({
        name: "window",
        label: "Window",
        control: "select",
        options: ["1M", "3M", "1Y"],
      }),
      input({
        name: "bars",
        label: "Bars",
        control: "number",
        min: 10,
        max: 500,
        step: 5,
        unit: "bars",
      }),
      input({ name: "adjusted", label: "Adjusted", control: "boolean" }),
      input({ name: "sectors", label: "Sectors", control: "multiselect" }),
    ],
    { rows: true },
    { window: "1Y", bars: 120, adjusted: true, sectors: ["tech"], nested: { a: 1 } },
  );

  it("turns every declared input into a typed param and clears freeParams", () => {
    const catalog = buildNodeCatalog([ENTRY("BETA")], [beta]);
    const node = def(catalog, "fn:BETA");
    expect(node.freeParams).toBe(false);
    expect(node.params.map((p) => [p.key, p.type])).toEqual([
      ["symbol", "text"],
      ["window", "select"],
      ["bars", "number"],
      ["adjusted", "boolean"],
      ["sectors", "text"],
    ]);
    const symbol = node.params[0];
    expect(symbol?.required).toBe(true);
    expect(symbol?.description).toBe("Ticker");
  });

  it("carries select options, number bounds and units into the param spec", () => {
    const catalog = buildNodeCatalog([ENTRY("BETA")], [beta]);
    const [, window, bars] = def(catalog, "fn:BETA").params;
    expect(window?.options).toEqual(["1M", "3M", "1Y"]);
    expect(bars).toMatchObject({ min: 10, max: 500, step: 5, unit: "bars" });
  });

  it("seeds defaults from the manifest so a fresh node is usable", () => {
    const catalog = buildNodeCatalog([ENTRY("BETA")], [beta]);
    expect(defaultParams(def(catalog, "fn:BETA"))).toEqual({
      window: "1Y",
      bars: 120,
      adjusted: true,
      sectors: ["tech"],
    });
  });

  it("types the result port from the output contract", () => {
    expect(resultPortType(beta)).toBe("table");
    expect(
      resultPortType(
        manifest("NOROWS", [input({ name: "x", control: "text" })], { rows: false }),
      ),
    ).toBe("record");
    expect(resultPortType(manifest("NOCONTRACT", [], null))).toBe("any");
    const catalog = buildNodeCatalog([ENTRY("BETA")], [beta]);
    expect(def(catalog, "fn:BETA").outputs[0]?.type).toBe("table");
  });

  it("keeps the JSON fallback for a manifest that declares no inputs", () => {
    const catalog = buildNodeCatalog([ENTRY("NOIN")], [manifest("NOIN", [])]);
    const node = def(catalog, "fn:NOIN");
    expect(node.freeParams).toBe(true);
    expect(node.params).toEqual([]);
  });

  it("matches manifest codes case-insensitively and ignores unrelated manifests", () => {
    const catalog = buildNodeCatalog(
      [ENTRY("beta")],
      [beta, manifest("OTHER", [input({ name: "q", control: "text" })])],
    );
    expect(def(catalog, "fn:BETA").freeParams).toBe(false);
    expect(catalog.has("fn:OTHER")).toBe(false);
  });
});

describe("paramSpecFromInput", () => {
  it("maps an unknown control to a text param and drops non-finite bounds", () => {
    const spec = paramSpecFromInput(
      input({ name: "when", label: "When", control: "date_range", min: Number.NaN }),
    );
    expect(spec).toMatchObject({ key: "when", type: "text", label: "When" });
    expect(spec).not.toHaveProperty("min");
  });

  it("keeps numeric select options as typed values so the function gets a number", () => {
    const spec = paramSpecFromInput(
      input({ name: "n", label: "N", control: "select", options: [25, 50, 100] }),
      { n: 50 },
    );
    expect(spec.type).toBe("select");
    expect(spec.options).toEqual(["25", "50", "100"]);
    expect(spec.optionValues).toEqual([25, 50, 100]);
    expect(spec.defaultValue).toBe(50);
  });

  it("falls back to a text param when a select declares no options", () => {
    const spec = paramSpecFromInput(
      input({ name: "mode", control: "select", options: [] }),
    );
    expect(spec.type).toBe("text");
    expect(spec.options).toBeUndefined();
  });
});

describe("built-in templates with manifest-backed function nodes", () => {
  it("still validate when the function nodes are typed from manifests", () => {
    const manifests = [
      manifest(
        "ANR",
        [input({ name: "symbol", control: "symbol_picker", required: true })],
        { rows: true },
      ),
      manifest(
        "BETA",
        [input({ name: "symbol", control: "symbol_picker", required: true })],
        { rows: true },
      ),
      manifest(
        "PVAR",
        [input({ name: "symbol", control: "symbol_picker", required: true })],
        { rows: true },
      ),
      manifest("CORR", [input({ name: "symbol", control: "symbol_picker" })], {
        rows: true,
      }),
    ];
    // Every function a built-in template uses gets a manifest (templates are added over time).
    const typed = new Set(manifests.map((m) => m.code));
    const templateCodes = [
      ...new Set(
        WORKFLOW_TEMPLATES.flatMap((t) =>
          t.graph.nodes
            .map((n) => n.kind)
            .filter((k) => k.startsWith("fn:"))
            .map((k) => k.slice(3)),
        ),
      ),
    ];
    for (const code of templateCodes) {
      if (!typed.has(code)) {
        manifests.push(manifest(code, [input({ name: "symbol", control: "symbol_picker" })], { rows: true }));
      }
    }
    const codes = [...new Set(["ANR", "BETA", "PVAR", "CORR", ...templateCodes])];
    const catalog = buildNodeCatalog(codes.map(ENTRY), manifests);
    for (const template of WORKFLOW_TEMPLATES) {
      const result = validateGraph(template.graph, catalog);
      expect(result.issues, template.id).toEqual([]);
    }
  });
});
