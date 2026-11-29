/**
 * Starter workflows. Each one is a PAPER graph: order nodes simulate, and a
 * LIVE run needs the typed confirmation. Field names are the columns a
 * function returns, so check them against the function's output before a run.
 * A field that is missing in the data produces gaps (null), not zeros.
 */
import type { EdgeInstance, JsonValue, NodeInstance, WorkflowGraph } from "./types";

export type TemplateCategory = "research" | "trading" | "risk" | "reporting";

export interface WorkflowTemplate {
  id: string;
  category: TemplateCategory;
  title: string;
  summary: string;
  math: string;
  applicability: string;
  graph: WorkflowGraph;
}

type NodeSpec = {
  id: string;
  kind: string;
  x: number;
  y: number;
  params?: Record<string, JsonValue>;
};
type EdgeSpec = [from: string, fromPort: string, to: string, toPort: string];

function build(
  id: string,
  name: string,
  description: string,
  nodes: NodeSpec[],
  edges: EdgeSpec[],
): WorkflowGraph {
  const nodeInstances: NodeInstance[] = nodes.map((node) => ({
    id: node.id,
    kind: node.kind,
    x: node.x,
    y: node.y,
    params: node.params ?? {},
    continueOnFail: false,
    disabled: false,
  }));
  const edgeInstances: EdgeInstance[] = edges.map(
    ([from, fromPort, to, toPort], index) => ({
      id: `e${index + 1}`,
      from,
      fromPort,
      to,
      toPort,
    }),
  );
  return {
    schemaVersion: 1,
    id,
    name,
    description,
    nodes: nodeInstances,
    edges: edgeInstances,
  };
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: "research-analyst-targets",
    category: "research",
    title: "Analyst target table",
    summary:
      "Pull the analyst recommendation summary and keep the mean price target as a single column.",
    math: "Projection only: each row keeps one field. The mean target is taken as reported by the source; nothing is estimated.",
    applicability:
      "Equity research on a single name. Adjust the field to the column the recommendations function returns.",
    graph: build(
      "tpl-research-analyst-targets",
      "Analyst target table",
      "Function ANR projected to its mean price target.",
      [
        { id: "n1", kind: "fn:ANR", x: 40, y: 80, params: { symbol: "AAPL" } },
        {
          id: "n2",
          kind: "transform.map",
          x: 320,
          y: 80,
          params: { field: "mean_target", as: "target" },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
  {
    id: "trading-beta-screen",
    category: "trading",
    title: "High-beta paper order",
    summary:
      "When beta is above the threshold, place a paper buy. The order is simulated and nothing is sent.",
    math: "Beta = cov(r_i, r_m) / var(r_m), from the BETA function. The condition tests beta > threshold; the order fires only on the true branch.",
    applicability:
      "Screening for a beta filter. Paper only: a LIVE run needs the typed LIVE confirmation.",
    graph: build(
      "tpl-trading-beta-screen",
      "High-beta paper order",
      "Beta screen that routes a paper buy when beta is above 1.2.",
      [
        { id: "n1", kind: "fn:BETA", x: 40, y: 80, params: { symbol: "TSLA" } },
        {
          id: "n2",
          kind: "logic.condition",
          x: 300,
          y: 80,
          params: { field: "beta", op: "gt", threshold: 1.2 },
        },
        {
          id: "n3",
          kind: "trade.order",
          x: 560,
          y: 80,
          params: { symbol: "TSLA", side: "buy", quantity: 10, orderType: "market" },
        },
      ],
      [
        ["n1", "result", "n2", "value"],
        ["n2", "true", "n3", "trigger"],
      ],
    ),
  },
  {
    id: "risk-var-limit",
    category: "risk",
    title: "Daily VaR limit alert",
    summary: "Raise an alert when the portfolio value-at-risk is above the limit.",
    math: "Historical VaR at the chosen confidence from the PVAR function. The condition compares it with the limit (5 percent here); the alert fires on the true branch.",
    applicability: "Daily risk monitoring. Change the threshold to your own limit.",
    graph: build(
      "tpl-risk-var-limit",
      "Daily VaR limit alert",
      "Portfolio VaR compared with a 5 percent limit, alert on breach.",
      [
        { id: "n1", kind: "fn:PVAR", x: 40, y: 80 },
        {
          id: "n2",
          kind: "logic.condition",
          x: 300,
          y: 80,
          params: { field: "var", op: "gt", threshold: 0.05 },
        },
        {
          id: "n3",
          kind: "alert.notify",
          x: 560,
          y: 80,
          params: { field: "var", message: "VaR above limit: {value}", op: "truthy" },
        },
      ],
      [
        ["n1", "result", "n2", "value"],
        ["n2", "true", "n3", "value"],
      ],
    ),
  },
  {
    id: "reporting-correlation-pairs",
    category: "reporting",
    title: "Strong correlation pairs",
    summary: "Keep only the correlation pairs at or above 0.5 for a report table.",
    math: "Filter: keep row when correlation >= 0.5. Rows with no correlation value are dropped, not counted as zero.",
    applicability:
      "Periodic reporting from the correlation matrix. Adjust the cut-off to the report's rule.",
    graph: build(
      "tpl-reporting-correlation-pairs",
      "Strong correlation pairs",
      "Correlation output filtered to pairs at or above 0.5.",
      [
        { id: "n1", kind: "fn:CORR", x: 40, y: 80 },
        {
          id: "n2",
          kind: "transform.filter",
          x: 300,
          y: 80,
          params: { field: "correlation", op: "gte", value: 0.5 },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
];

export function templatesFor(category: TemplateCategory): WorkflowTemplate[] {
  return WORKFLOW_TEMPLATES.filter((template) => template.category === category);
}
