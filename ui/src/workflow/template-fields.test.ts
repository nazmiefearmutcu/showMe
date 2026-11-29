import { describe, expect, it } from "vitest";
import { WORKFLOW_TEMPLATES } from "./templates";
import type { NodeInstance } from "./types";

function paramsOf(id: string, kind: string): Record<string, unknown> {
  const template = WORKFLOW_TEMPLATES.find((t) => t.id === id);
  const node = template?.graph.nodes.find((n: NodeInstance) => n.kind === kind);
  return (node?.params ?? {}) as Record<string, unknown>;
}

/**
 * Field names must match what the backend functions actually return, or the
 * template silently produces gaps. These are the names in the function payloads.
 */
describe("template field names match the function payloads", () => {
  it("VaR limit compares the fraction var_pct, not the dollar var", () => {
    expect(paramsOf("risk-var-limit", "logic.condition").field).toBe("var_pct");
    expect(paramsOf("risk-var-limit", "alert.notify").field).toBe("var_pct");
  });

  it("correlation template filters the per-symbol average correlation that CORR returns", () => {
    expect(paramsOf("reporting-correlation-pairs", "transform.filter").field).toBe(
      "avg_pearson_correlation",
    );
  });

  it("analyst template maps the target-mean field the ANR function uses", () => {
    expect(paramsOf("research-analyst-targets", "transform.map").field).toBe("targetMean");
  });

  it("the VaR template states that a modeled PVAR run is not market data", () => {
    const template = WORKFLOW_TEMPLATES.find((t) => t.id === "risk-var-limit");
    expect(template?.math).toMatch(/modeled/);
  });
});
