import { describe, expect, it } from "vitest";
import { buildNodeCatalog } from "./catalog";
import { WORKFLOW_TEMPLATES, templatesFor } from "./templates";
import { validateGraph } from "./validate";
import { runGraph } from "./execute";

const FUNCTION_CODES = ["ANR", "BETA", "PVAR", "CORR"];
const catalog = buildNodeCatalog(
  FUNCTION_CODES.map((code) => ({ code, name: code, category: "risk" })),
);

describe("workflow templates", () => {
  it("ships four templates across research, trading, risk and reporting", () => {
    expect(WORKFLOW_TEMPLATES.map((t) => t.category).sort()).toEqual([
      "reporting",
      "research",
      "risk",
      "trading",
    ]);
    expect(new Set(WORKFLOW_TEMPLATES.map((t) => t.id)).size).toBe(
      WORKFLOW_TEMPLATES.length,
    );
  });

  it("every template validates against the catalog", () => {
    for (const template of WORKFLOW_TEMPLATES) {
      const result = validateGraph(template.graph, catalog);
      expect(result.issues, template.id).toEqual([]);
      expect(result.ok, template.id).toBe(true);
    }
  });

  it("every template explains its math and applicability", () => {
    for (const template of WORKFLOW_TEMPLATES) {
      expect(template.math.length, template.id).toBeGreaterThan(20);
      expect(template.applicability.length, template.id).toBeGreaterThan(10);
    }
  });

  it("only the trading template contains an order node, and it is simulated on a PAPER run", async () => {
    const trading = templatesFor("trading");
    expect(trading).toHaveLength(1);
    const orderTemplates = WORKFLOW_TEMPLATES.filter((t) =>
      t.graph.nodes.some((n) => n.kind === "trade.order"),
    );
    expect(orderTemplates.map((t) => t.id)).toEqual([trading[0]?.id]);
    const run = await runGraph(trading[0]!.graph, catalog, {
      runFunction: async () => ({ data: { beta: 2 } }),
      placeOrder: async () => ({ status: "submitted" }),
    });
    expect(run.status).toBe("ok");
    expect(run.orders[0]?.mode).toBe("paper");
  });

  it("filters by category", () => {
    expect(templatesFor("risk").map((t) => t.id)).toEqual(["risk-var-limit"]);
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
