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

describe("field names of the added templates", () => {
  it("RSI scanner filters the per-bar rsi field that TECH returns in its rows", () => {
    expect(paramsOf("research-multi-indicator-scanner", "transform.filter").field).toBe("rsi");
    expect(paramsOf("research-multi-indicator-scanner", "transform.filter").value).toBe(30);
  });

  it("ML signal template compares the signal label the classifier returns", () => {
    expect(paramsOf("trading-signal-automation", "logic.condition").field).toBe("signal");
    expect(paramsOf("trading-signal-automation", "logic.condition").threshold).toBe(
      "long_bias",
    );
  });

  it("daily risk monitor tests the fractional expected shortfall PVAR returns at top level", () => {
    expect(paramsOf("risk-daily-monitor", "logic.condition").field).toBe("expected_shortfall_pct");
    expect(paramsOf("risk-daily-monitor", "logic.condition").threshold).toBe(0.075);
  });

  it("sector correlation filters the same average-correlation field CORR returns", () => {
    expect(paramsOf("research-sector-correlation", "transform.filter").field).toBe(
      "avg_pearson_correlation",
    );
  });
});
