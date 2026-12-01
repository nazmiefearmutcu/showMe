import { describe, expect, it } from "vitest";
import { STATIC_FUNCTION_INDEX } from "@/functions/static-index";
import { buildNodeCatalog } from "./catalog";
import { WORKFLOW_TEMPLATES, templatesFor } from "./templates";
import type { TemplateCategory } from "./templates";
import { validateGraph } from "./validate";
import { runGraph } from "./execute";

// The real function index, so every fn: node is checked against the codes the app ships.
const catalog = buildNodeCatalog(STATIC_FUNCTION_INDEX);
const CATEGORIES: TemplateCategory[] = ["research", "trading", "risk", "reporting"];

describe("workflow templates", () => {
  it("ships fifteen templates", () => {
    expect(WORKFLOW_TEMPLATES).toHaveLength(15);
    expect(new Set(WORKFLOW_TEMPLATES.map((t) => t.id)).size).toBe(
      WORKFLOW_TEMPLATES.length,
    );
  });

  it("covers research, trading, risk and reporting, each with at least two templates", () => {
    for (const category of CATEGORIES) {
      expect(templatesFor(category).length, category).toBeGreaterThanOrEqual(2);
    }
    expect(new Set(WORKFLOW_TEMPLATES.map((t) => t.category))).toEqual(
      new Set(CATEGORIES),
    );
  });

  it("every template validates against the catalog", () => {
    for (const template of WORKFLOW_TEMPLATES) {
      const result = validateGraph(template.graph, catalog);
      expect(result.issues, template.id).toEqual([]);
      expect(result.ok, template.id).toBe(true);
    }
  });

  it("every node kind used by a template exists in the catalog", () => {
    for (const template of WORKFLOW_TEMPLATES) {
      for (const node of template.graph.nodes) {
        expect(catalog.has(node.kind), `${template.id}: ${node.kind}`).toBe(true);
      }
    }
  });

  it("every function node names a code in the real function index", () => {
    const codes = new Set(STATIC_FUNCTION_INDEX.map((f) => f.code));
    for (const template of WORKFLOW_TEMPLATES) {
      for (const node of template.graph.nodes) {
        if (!node.kind.startsWith("fn:")) continue;
        expect(codes.has(node.kind.slice(3)), `${template.id}: ${node.kind}`).toBe(true);
      }
    }
  });

  it("every template has a title, a summary and explains its math and applicability", () => {
    for (const template of WORKFLOW_TEMPLATES) {
      expect(template.title.length, template.id).toBeGreaterThan(0);
      expect(template.summary.length, template.id).toBeGreaterThan(20);
      expect(template.math.length, template.id).toBeGreaterThan(20);
      expect(template.applicability.length, template.id).toBeGreaterThan(10);
    }
  });

  it("only trading templates contain an order node, and each order is simulated on a PAPER run", async () => {
    const orderTemplates = WORKFLOW_TEMPLATES.filter((t) =>
      t.graph.nodes.some((n) => n.kind === "trade.order"),
    );
    expect(orderTemplates.length).toBeGreaterThan(0);
    for (const template of orderTemplates) {
      expect(template.category, template.id).toBe("trading");
    }
    for (const template of orderTemplates) {
      const run = await runGraph(template.graph, catalog, {
        runFunction: async () => ({ data: { beta: 2, close: 500, signal: "long_bias" } }),
        placeOrder: async () => ({ status: "submitted" }),
      });
      expect(run.status, template.id).toBe("ok");
      for (const order of run.orders) {
        expect(order.mode, template.id).toBe("paper");
      }
    }
  });

  it("no table step is fed directly by a function whose payload is one object", () => {
    // A table node reads a list of rows (asTable). PVAR, TLDR and MSENT return a single object
    // with no rows list, so wiring them into a table node throws at run time. Checked against the
    // handlers' data dicts: pvar.py, tldr.py, msent.py.
    const SINGLE_OBJECT_CODES = new Set(["PVAR", "TLDR", "MSENT"]);
    for (const template of WORKFLOW_TEMPLATES) {
      const kindById = new Map(template.graph.nodes.map((n) => [n.id, n.kind]));
      for (const edge of template.graph.edges) {
        if (edge.toPort !== "table") continue;
        const from = kindById.get(edge.from) ?? "";
        if (!from.startsWith("fn:")) continue;
        expect(SINGLE_OBJECT_CODES.has(from.slice(3)), `${template.id}: ${from} -> table`).toBe(false);
      }
    }
  });

  it("filters by category", () => {
    expect(templatesFor("risk").map((t) => t.id)).toEqual([
      "risk-var-limit",
      "risk-daily-monitor",
      "risk-pre-trade-compliance",
    ]);
  });
});

describe("buildNodeCatalog", () => {
  it("creates a function node per code, deduplicated and uppercased", () => {
    const cat = buildNodeCatalog([
      { code: "anr", name: "Analyst", category: "equity" },
      { code: "ANR", name: "Again", category: "equity" },
      { code: "  ", name: "blank", category: "equity" },
    ]);
    const fn = cat.get("fn:ANR");
    expect(fn?.functionCode).toBe("ANR");
    expect(fn?.freeParams).toBe(true);
    expect(fn?.moneyMoving).toBe(false);
    expect(fn?.label).toBe("Analyst");
    expect(cat.has("fn:")).toBe(false);
  });

  it("keeps the built-in node set and flags only the order node as money-moving", () => {
    const cat = buildNodeCatalog([]);
    expect(cat.has("transform.filter")).toBe(true);
    expect([...cat.values()].filter((d) => d.moneyMoving).map((d) => d.kind)).toEqual([
      "trade.order",
    ]);
  });

  it("puts usage input hints into the function description", () => {
    const cat = buildNodeCatalog([
      {
        code: "BETA",
        name: "Beta",
        category: "equity",
        usage: { inputs: ["symbol", "benchmark"] },
      },
    ]);
    expect(cat.get("fn:BETA")?.description).toContain("symbol, benchmark");
  });
});
