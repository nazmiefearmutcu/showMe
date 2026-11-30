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
  it("RSI scanner compares the rsi field that TECH returns per bar and in its summary", () => {
    expect(paramsOf("research-multi-indicator-scanner", "logic.condition").field).toBe("rsi");
  });

  it("ML signal template compares the signal label the classifier returns", () => {
    expect(paramsOf("trading-signal-automation", "logic.condition").field).toBe("signal");
    expect(paramsOf("trading-signal-automation", "logic.condition").threshold).toBe(
      "long_bias",
    );
  });

  it("daily risk monitor measures headroom against the fractional VaR, not the dollar VaR", () => {
    expect(paramsOf("risk-daily-monitor", "transform.compute").leftField).toBe("var_pct");
    expect(paramsOf("risk-daily-monitor", "transform.compute").rightValue).toBe(0.05);
  });

  it("sector correlation filters the same average-correlation field CORR returns", () => {
    expect(paramsOf("research-sector-correlation", "transform.filter").field).toBe(
      "avg_pearson_correlation",
    );
  });
});
