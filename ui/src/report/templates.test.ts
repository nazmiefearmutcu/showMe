import { describe, expect, it } from "vitest";
import { STATIC_FUNCTION_INDEX } from "@/functions/static-index";
import { BLOCK_TYPES, boundCodes, parseDocument } from "./model";
import { TEMPLATES, buildFromTemplate, findTemplate, templateCodes } from "./templates";

const KNOWN_CODES = new Set(
  STATIC_FUNCTION_INDEX.map((e) => String((e as { code: string }).code)),
);

describe("report templates", () => {
  it("ships the six templates the report library promises", () => {
    expect(TEMPLATES.map((t) => t.id)).toEqual([
      "corporate",
      "crypto",
      "fixed-income",
      "quant-risk",
      "macro",
      "general",
    ]);
    expect(findTemplate("macro")?.name).toBe("Macro");
    expect(findTemplate("nope")).toBeUndefined();
  });

  it("builds a valid document from every template", () => {
    for (const t of TEMPLATES) {
      const doc = buildFromTemplate(t);
      expect(doc.title).toBe(`${t.name} report`);
      expect(doc.blocks.length).toBeGreaterThan(0);
      const parsed = parseDocument(JSON.parse(JSON.stringify(doc)));
      expect(parsed.ok).toBe(true);
      expect(parsed.dropped, `${t.id} dropped blocks on round trip`).toBe(0);
    }
  });

  it("gives every block a unique id within a template", () => {
    for (const t of TEMPLATES) {
      const doc = buildFromTemplate(t);
      const ids = doc.blocks.map((b) => b.id);
      expect(new Set(ids).size, t.id).toBe(ids.length);
    }
  });

  it("leaves every symbol empty so no template shows a made-up figure", () => {
    for (const t of TEMPLATES) {
      const doc = buildFromTemplate(t);
      for (const b of doc.blocks) {
        if ("symbol" in b) expect(b.symbol, `${t.id} ${b.type}`).toBe("");
      }
    }
  });

  it("binds only real function codes, with QUOTE as the one quote endpoint", () => {
    for (const t of TEMPLATES) {
      for (const code of templateCodes(t)) {
        if (code === "QUOTE" || code === "FA") continue;
        expect(KNOWN_CODES.has(code), `${t.id} binds unknown code ${code}`).toBe(true);
      }
    }
  });

  it("lists the bound codes the gallery shows before a template is applied", () => {
    expect(templateCodes(findTemplate("crypto")!)).toEqual([
      "QUOTE",
      "ONCH",
      "WHAL",
      "MSENT",
    ]);
    expect(templateCodes(findTemplate("corporate")!)).toEqual([
      "QUOTE",
      "DES",
      "FA",
      "DCF",
      "RV",
    ]);
    expect(templateCodes(findTemplate("general")!)).toEqual([]);
  });

  it("applies the requested theme and returns a separate document each time", () => {
    const t = findTemplate("general")!;
    const a = buildFromTemplate(t, "slate");
    const b = buildFromTemplate(t, "paper");
    expect(a.theme).toBe("slate");
    expect(a).not.toBe(b);
    expect(a.blocks).not.toBe(b.blocks);
    expect(boundCodes(a)).toEqual([]);
  });

  it("uses only known block types", () => {
    for (const t of TEMPLATES) {
      for (const b of buildFromTemplate(t).blocks) {
        expect(BLOCK_TYPES as readonly string[]).toContain(b.type);
      }
    }
  });
});
