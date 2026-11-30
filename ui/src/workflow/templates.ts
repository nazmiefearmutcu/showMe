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
          params: { field: "targetMean", as: "target" },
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
    math: "VaR as a fraction of portfolio value (var_pct) from the PVAR function. The condition compares it with the limit (0.05 = 5 percent); the alert fires on the true branch. PVAR reports status modeled when it has no live returns; such a run is not market data, so check the status before acting.",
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
          params: { field: "var_pct", op: "gt", threshold: 0.05 },
        },
        {
          id: "n3",
          kind: "alert.notify",
          x: 560,
          y: 80,
          params: { field: "var_pct", message: "VaR above limit: {value}", op: "truthy" },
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
    title: "Strongly correlated symbols",
    summary:
      "Keep the symbols whose average pairwise correlation is at or above 0.5 for a report table.",
    math: "Filter: keep row when avg_pearson_correlation >= 0.5, the mean of each symbol's correlations with the others from the CORR function. Rows with no value are dropped, not counted as zero.",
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
          params: { field: "avg_pearson_correlation", op: "gte", value: 0.5 },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
  {
    id: "research-stock-quote-lookup",
    category: "research",
    title: "Stock quote lookup",
    summary:
      "Pull the price series for one symbol and keep the close as a single column for a quick quote read.",
    math: "Projection only: each row keeps the close field the price-graph function returns. A row without a close is a gap (null), not a zero price.",
    applicability:
      "Quick check of the latest recorded close for one name before opening a full chart. Change the symbol in the node parameters.",
    graph: build(
      "tpl-research-stock-quote-lookup",
      "Stock quote lookup",
      "Price graph for one symbol projected to its close column.",
      [
        { id: "n1", kind: "fn:GP", x: 40, y: 80, params: { symbol: "AAPL" } },
        {
          id: "n2",
          kind: "transform.map",
          x: 320,
          y: 80,
          params: { field: "close", as: "last_close" },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
  {
    id: "research-multi-indicator-scanner",
    category: "research",
    title: "Oversold RSI scanner",
    summary:
      "Read the technical indicator set for one symbol and raise an alert when RSI is below 30.",
    math: "RSI = 100 - 100 / (1 + average_gain / average_loss) over the chosen period, from the TECH function. The condition tests rsi < 30 (the conventional oversold line); a missing RSI takes neither branch, so no alert fires on a gap.",
    applicability:
      "Mean-reversion screening on a watch list. RSI is one indicator, so confirm with price action before acting. Change the threshold in the condition node.",
    graph: build(
      "tpl-research-multi-indicator-scanner",
      "Oversold RSI scanner",
      "Technical indicators for one symbol; alert when RSI is below 30.",
      [
        { id: "n1", kind: "fn:TECH", x: 40, y: 80, params: { symbol: "AAPL" } },
        {
          id: "n2",
          kind: "logic.condition",
          x: 300,
          y: 80,
          params: { field: "rsi", op: "lt", threshold: 30 },
        },
        {
          id: "n3",
          kind: "alert.notify",
          x: 560,
          y: 80,
          params: { field: "rsi", message: "RSI below 30 (oversold): {value}", op: "truthy" },
        },
      ],
      [
        ["n1", "result", "n2", "value"],
        ["n2", "true", "n3", "value"],
      ],
    ),
  },
  {
    id: "research-sector-correlation",
    category: "research",
    title: "Diversifying pairs",
    summary:
      "Keep the symbols whose average correlation with the rest of the set is below 0.3, as diversification candidates.",
    math: "Filter: keep row when avg_pearson_correlation < 0.3, the mean of each symbol's Pearson correlations with the others from the CORR function. A symbol with no correlation value is dropped, not counted as zero.",
    applicability:
      "Building a basket across sectors where low co-movement is the goal. Correlation is measured on the window the function uses, so it can change with the window.",
    graph: build(
      "tpl-research-sector-correlation",
      "Diversifying pairs",
      "Correlation output filtered to symbols below 0.3 average correlation.",
      [
        { id: "n1", kind: "fn:CORR", x: 40, y: 80 },
        {
          id: "n2",
          kind: "transform.filter",
          x: 300,
          y: 80,
          params: { field: "avg_pearson_correlation", op: "lt", value: 0.3 },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
  {
    id: "research-ai-research-agent",
    category: "research",
    title: "Daily digest for research",
    summary:
      "Run the daily TL;DR digest and keep its bullet list as the research note body.",
    math: "The TL;DR function returns up to eight bullets. When no language model answers it falls back to a deterministic template, labelled as such. The graph keeps the bullets field unchanged; nothing is rewritten or scored.",
    applicability:
      "Morning research prep. Check the source label on the digest before quoting it: model output is a summary, not a fact, and the cited headlines are the record.",
    graph: build(
      "tpl-research-ai-research-agent",
      "Daily digest for research",
      "TL;DR digest with the bullet list kept as the digest column.",
      [
        { id: "n1", kind: "fn:TLDR", x: 40, y: 80 },
        {
          id: "n2",
          kind: "transform.map",
          x: 320,
          y: 80,
          params: { field: "bullets", as: "digest" },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
  {
    id: "research-news-sentiment-pipeline",
    category: "research",
    title: "Market sentiment pipeline",
    summary:
      "Pull the market sentiment snapshot and project the CNN fear and greed reading into one column.",
    math: "Projection only. The CNN reading is taken as the source reports it; a missing reading is a gap. No sentiment score is computed here.",
    applicability:
      "Context for risk-on or risk-off checks. The sentiment feed can be a cached snapshot, so read the status and as-of time before using it.",
    graph: build(
      "tpl-research-news-sentiment-pipeline",
      "Market sentiment pipeline",
      "Market sentiment snapshot projected to the CNN reading.",
      [
        { id: "n1", kind: "fn:MSENT", x: 40, y: 80 },
        {
          id: "n2",
          kind: "transform.map",
          x: 320,
          y: 80,
          params: { field: "cnn", as: "fear_greed" },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
  {
    id: "reporting-economic-dashboard",
    category: "reporting",
    title: "Economic calendar column",
    summary:
      "Project the economic calendar to its event column for a dated report table.",
    math: "Projection only: each row keeps the event field from the economic calendar. A missing event is a gap, never an invented entry.",
    applicability:
      "Weekly macro report that lists upcoming releases. Calendar dates come from the provider, so check the as-of time in the function header.",
    graph: build(
      "tpl-reporting-economic-dashboard",
      "Economic calendar column",
      "Economic calendar projected to its event column.",
      [
        { id: "n1", kind: "fn:ECO", x: 40, y: 80 },
        {
          id: "n2",
          kind: "transform.map",
          x: 320,
          y: 80,
          params: { field: "event", as: "event" },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
  {
    id: "reporting-data-export-pipeline",
    category: "reporting",
    title: "Technical data export",
    summary:
      "Export the RSI column from the technical indicator table as a report-ready table.",
    math: "Projection only: each row keeps the rsi value the TECH function computed for that bar. Bars with no RSI yet (the warm-up period) are gaps, not zeros.",
    applicability:
      "Exporting a time series for a report or spreadsheet. Save the result from the Report Builder or File Manager, which record the source.",
    graph: build(
      "tpl-reporting-data-export-pipeline",
      "Technical data export",
      "Technical indicator rows projected to the RSI column.",
      [
        { id: "n1", kind: "fn:TECH", x: 40, y: 80, params: { symbol: "AAPL" } },
        {
          id: "n2",
          kind: "transform.map",
          x: 320,
          y: 80,
          params: { field: "rsi", as: "rsi_14" },
        },
      ],
      [["n1", "result", "n2", "table"]],
    ),
  },
  {
    id: "trading-price-alert",
    category: "trading",
    title: "Price alert, paper sell",
    summary:
      "When the close is above the level, place a paper sell. The order is simulated and nothing is sent.",
    math: "The condition tests close > level on the price-graph output. The order fires only on the true branch. A missing close takes neither branch, so no order is placed on a gap.",
    applicability:
      "Testing a take-profit rule on paper. A LIVE run needs the typed LIVE confirmation, and the level should be set by you, not taken from the template.",
    graph: build(
      "tpl-trading-price-alert",
      "Price alert, paper sell",
      "Price graph close compared with 200; paper sell on breach.",
      [
        { id: "n1", kind: "fn:GP", x: 40, y: 80, params: { symbol: "AAPL" } },
        {
          id: "n2",
          kind: "logic.condition",
          x: 300,
          y: 80,
          params: { field: "close", op: "gt", threshold: 200 },
        },
        {
          id: "n3",
          kind: "trade.order",
          x: 560,
          y: 80,
          params: { symbol: "AAPL", side: "sell", quantity: 5, orderType: "market" },
        },
      ],
      [
        ["n1", "result", "n2", "value"],
        ["n2", "true", "n3", "trigger"],
      ],
    ),
  },
  {
    id: "trading-signal-automation",
    category: "trading",
    title: "ML signal, paper buy",
    summary:
      "When the ML signal reads long bias, place a paper buy. The order is simulated and nothing is sent.",
    math: "The ML classifier returns one of long_bias, short_bias or neutral from a live latest-bar prediction. The condition tests signal equals long_bias; a missing signal takes neither branch. Accuracy is reported separately and is not used here.",
    applicability:
      "Checking how a model signal would have acted on paper. A signal is a prediction, not a recommendation, and the paper result is not a backtest.",
    graph: build(
      "tpl-trading-signal-automation",
      "ML signal, paper buy",
      "ML signal classifier; paper buy when the signal is long bias.",
      [
        { id: "n1", kind: "fn:MLSIG", x: 40, y: 80 },
        {
          id: "n2",
          kind: "logic.condition",
          x: 300,
          y: 80,
          params: { field: "signal", op: "eq", threshold: "long_bias" },
        },
        {
          id: "n3",
          kind: "trade.order",
          x: 560,
          y: 80,
          params: { symbol: "AAPL", side: "buy", quantity: 1, orderType: "market" },
        },
      ],
      [
        ["n1", "result", "n2", "value"],
        ["n2", "true", "n3", "trigger"],
      ],
    ),
  },
  {
    id: "risk-daily-monitor",
    category: "risk",
    title: "Daily VaR headroom",
    summary:
      "Compute the headroom between the 5 percent VaR limit and today's VaR, and keep only the rows in breach.",
    math: "headroom = var_pct - 0.05, from the PVAR function. The filter keeps rows where headroom < 0, which means VaR is above the 5 percent limit. A missing var_pct gives a null headroom and the row is dropped, not counted as safe.",
    applicability:
      "Daily risk monitoring that shows the size of a breach rather than only a yes or no. PVAR reports status modeled without live returns; check the status before acting.",
    graph: build(
      "tpl-risk-daily-monitor",
      "Daily VaR headroom",
      "VaR headroom against a 5 percent limit; keeps rows in breach.",
      [
        { id: "n1", kind: "fn:PVAR", x: 40, y: 80 },
        {
          id: "n2",
          kind: "transform.compute",
          x: 300,
          y: 80,
          params: {
            name: "headroom",
            leftField: "var_pct",
            op: "sub",
            rightValue: 0.05,
          },
        },
        {
          id: "n3",
          kind: "transform.filter",
          x: 560,
          y: 80,
          params: { field: "headroom", op: "lt", value: 0 },
        },
      ],
      [
        ["n1", "result", "n2", "table"],
        ["n2", "table", "n3", "table"],
      ],
    ),
  },
  {
    id: "risk-pre-trade-compliance",
    category: "risk",
    title: "Pre-trade beta check",
    summary:
      "Raise an alert before a trade when the symbol's beta is above 1.5.",
    math: "Beta = cov(r_i, r_m) / var(r_m) from the BETA function. The condition tests beta > 1.5; the alert fires on the true branch. A missing beta fires nothing, so a gap is never read as a pass.",
    applicability:
      "A pre-trade screen for a risk limit on single-name beta. It alerts only; it does not block or place an order.",
    graph: build(
      "tpl-risk-pre-trade-compliance",
      "Pre-trade beta check",
      "CAPM beta; alert when above the 1.5 limit.",
      [
        { id: "n1", kind: "fn:BETA", x: 40, y: 80, params: { symbol: "TSLA" } },
        {
          id: "n2",
          kind: "logic.condition",
          x: 300,
          y: 80,
          params: { field: "beta", op: "gt", threshold: 1.5 },
        },
        {
          id: "n3",
          kind: "alert.notify",
          x: 560,
          y: 80,
          params: {
            field: "beta",
            message: "Pre-trade: beta above 1.5 ({value})",
            op: "truthy",
          },
        },
      ],
      [
        ["n1", "result", "n2", "value"],
        ["n2", "true", "n3", "value"],
      ],
    ),
  },
];

export function templatesFor(category: TemplateCategory): WorkflowTemplate[] {
  return WORKFLOW_TEMPLATES.filter((template) => template.category === category);
}
