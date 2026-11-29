/**
 * ALTV-model — input specs for the Alternatives Analyser pane.
 *
 * Defaults are round placeholder inputs labelled as assumptions. They are not
 * market data, and no value is fetched. Each analysis is complete on its own,
 * so the first run already shows a result the user can then overwrite.
 */
import type { FormSpec, FieldSpec, TableSpec } from "./deal-form";

export type AltvAnalysis = "startup" | "private_funds" | "hedge_fund" | "real_estate";

export const BERKUS_FACTORS = [
  { id: "sound_idea", label: "Sound idea" },
  { id: "prototype", label: "Prototype" },
  { id: "quality_management", label: "Quality management" },
  { id: "strategic_relationships", label: "Strategic relationships" },
  { id: "product_rollout_sales", label: "Product rollout and sales" },
] as const;

export const SCORECARD_FACTORS = [
  { id: "team", label: "Team", weight: "0.25" },
  { id: "size_of_opportunity", label: "Size of opportunity", weight: "0.20" },
  { id: "product", label: "Product", weight: "0.15" },
  { id: "competitive_environment", label: "Competitive environment", weight: "0.10" },
  { id: "marketing_sales", label: "Marketing and sales", weight: "0.10" },
  {
    id: "need_for_additional_investment",
    label: "Need for more investment",
    weight: "0.10",
  },
  { id: "other", label: "Other", weight: "0.10" },
] as const;

export const RISK_FACTORS = [
  "management",
  "stage",
  "legislation",
  "manufacturing",
  "sales_channel",
  "funding",
  "competition",
  "technology",
  "litigation",
  "international",
  "reputation",
  "exit",
] as const;

const RISK_LABEL: Record<string, string> = {
  management: "Management",
  stage: "Stage of business",
  legislation: "Legislation and policy",
  manufacturing: "Manufacturing",
  sales_channel: "Sales channel",
  funding: "Funding",
  competition: "Competition",
  technology: "Technology",
  litigation: "Litigation",
  international: "International",
  reputation: "Reputation",
  exit: "Exit",
};

const berkusFields: FieldSpec[] = BERKUS_FACTORS.map((f) => ({
  id: `bk_${f.id}`,
  path: `berkus.berkus_scores.${f.id}`,
  label: f.label,
  kind: "number",
  value: "0.5",
  hint: "0 to 1",
}));

const scorecardFields: FieldSpec[] = [
  ...SCORECARD_FACTORS.map((f) => ({
    id: `sw_${f.id}`,
    path: `scorecard.scorecard_weights.${f.id}`,
    label: `${f.label} weight`,
    kind: "number" as const,
    value: f.weight,
    hint: "weights sum to 1",
  })),
  ...SCORECARD_FACTORS.map((f) => ({
    id: `sr_${f.id}`,
    path: `scorecard.scorecard_ratings.${f.id}`,
    label: `${f.label} rating`,
    kind: "number" as const,
    value: "1",
    hint: "1 = same as benchmark",
  })),
];

const riskFields: FieldSpec[] = RISK_FACTORS.map((f) => ({
  id: `rf_${f}`,
  path: `risk_factor.risk_ratings.${f}`,
  label: RISK_LABEL[f],
  kind: "number",
  value: "0",
  hint: "-2 to 2",
}));

const scenarioTable: TableSpec = {
  id: "scenarios",
  path: "first_chicago.scenarios",
  label: "Exit scenarios",
  hint: "Probabilities should sum to 100%.",
  columns: [
    { key: "name", label: "Scenario", kind: "text" },
    { key: "probability", label: "Probability %", kind: "pct" },
    { key: "exit_value", label: "Exit value $m", kind: "number" },
    { key: "years", label: "Years", kind: "number" },
  ],
  rows: [
    { name: "Downside", probability: "25", exit_value: "50", years: "5" },
    { name: "Base", probability: "50", exit_value: "200", years: "5" },
    { name: "Upside", probability: "25", exit_value: "800", years: "5" },
  ],
};

export const STARTUP_SPEC: FormSpec = {
  fields: [
    {
      id: "vc_exit_value",
      path: "vc.exit_value",
      label: "Exit value",
      kind: "number",
      unit: "$m",
      value: "500",
    },
    {
      id: "vc_years",
      path: "vc.years_to_exit",
      label: "Years to exit",
      kind: "number",
      value: "5",
    },
    {
      id: "vc_target",
      path: "vc.target_return",
      label: "Target return",
      kind: "pct",
      unit: "% a year",
      value: "40",
    },
    {
      id: "vc_investment",
      path: "vc.investment",
      label: "Investment",
      kind: "number",
      unit: "$m",
      value: "5",
    },
    {
      id: "vc_retention",
      path: "vc.retention",
      label: "Retained after dilution",
      kind: "pct",
      unit: "%",
      value: "70",
    },
    {
      id: "bk_max",
      path: "berkus.max_per_factor",
      label: "Maximum per factor",
      kind: "number",
      unit: "$m",
      value: "0.5",
      hint: "Berkus standard, in $m like the other methods",
    },
    {
      id: "sc_benchmark",
      path: "scorecard.benchmark_pre_money",
      label: "Benchmark pre-money",
      kind: "number",
      unit: "$m",
      value: "4",
    },
    {
      id: "fc_target",
      path: "first_chicago.target_return",
      label: "Target return",
      kind: "pct",
      unit: "% a year",
      value: "40",
    },
    {
      id: "fc_investment",
      path: "first_chicago.investment",
      label: "Investment",
      kind: "number",
      unit: "$m",
      value: "5",
    },
    {
      id: "rf_base",
      path: "risk_factor.base_pre_money",
      label: "Base pre-money",
      kind: "number",
      unit: "$m",
      value: "4",
    },
    {
      id: "rf_step",
      path: "risk_factor.risk_step",
      label: "Step per factor",
      kind: "number",
      unit: "$m",
      value: "0.25",
    },
    {
      id: "req_metric",
      path: "required_exit.exit_metric",
      label: "Exit revenue",
      kind: "number",
      unit: "$m",
      value: "20",
      hint: "Used for the required exit multiple",
    },
    {
      id: "req_target",
      path: "required_exit.target_return",
      label: "Required return",
      kind: "pct",
      unit: "% a year",
      value: "40",
    },
    {
      id: "req_years",
      path: "required_exit.years_to_exit",
      label: "Years to exit",
      kind: "number",
      value: "5",
    },
    ...berkusFields,
    ...scorecardFields,
    ...riskFields,
  ],
  tables: [scenarioTable],
};

export const PRIVATE_FUNDS_SPEC: FormSpec = {
  fields: [
    {
      id: "nav_date",
      path: "nav.date",
      label: "Valuation date",
      kind: "text",
      value: "2026-06-30",
      hint: "YYYY-MM-DD",
    },
    {
      id: "nav_value",
      path: "nav.value",
      label: "Net asset value",
      kind: "number",
      unit: "$m",
      value: "20",
      hint: "Residual value of the LP interest",
    },
  ],
  tables: [
    {
      id: "cash_flows",
      path: "cash_flows",
      label: "LP cash flows",
      hint: "Contributions are negative, distributions positive. Every row needs a valid date.",
      columns: [
        { key: "date", label: "Date (YYYY-MM-DD)", kind: "text" },
        { key: "amount", label: "Amount $m", kind: "number" },
      ],
      rows: [
        { date: "2021-03-31", amount: "-10" },
        { date: "2021-09-30", amount: "-15" },
        { date: "2022-06-30", amount: "-10" },
        { date: "2023-03-31", amount: "4" },
        { date: "2024-06-30", amount: "8" },
      ],
    },
  ],
};

export const HEDGE_SPEC: FormSpec = {
  fields: [
    {
      id: "monthly_returns",
      path: "monthly_returns",
      label: "Monthly gross returns",
      kind: "pctlist",
      unit: "% list",
      value: "1.2, -0.8, 2.1, 0.5, -1.4, 3.0, 1.1, 0.7, -0.3, 2.4, 0.9, 1.6",
      hint: "Oldest first, before fees",
    },
    {
      id: "management_fee",
      path: "management_fee",
      label: "Management fee",
      kind: "pct",
      unit: "% a year",
      value: "2",
    },
    {
      id: "performance_fee",
      path: "performance_fee",
      label: "Performance fee",
      kind: "pct",
      unit: "% above high-water mark",
      value: "20",
    },
    {
      id: "risk_free_rate",
      path: "risk_free_rate",
      label: "Risk-free rate",
      kind: "pct",
      unit: "% a year",
      value: "3",
    },
  ],
  tables: [],
};

export const REAL_ESTATE_SPEC: FormSpec = {
  fields: [
    {
      id: "purchase_price",
      path: "purchase_price",
      label: "Purchase price",
      kind: "number",
      unit: "$",
      value: "5000000",
    },
    {
      id: "vacancy_pct",
      path: "vacancy_pct",
      label: "Vacancy",
      kind: "pct",
      unit: "% of gross rent",
      value: "5",
    },
    {
      id: "hold_years",
      path: "hold_years",
      label: "Hold period",
      kind: "number",
      unit: "years",
      value: "5",
    },
    {
      id: "noi_growth",
      path: "noi_growth",
      label: "NOI growth",
      kind: "pct",
      unit: "% a year",
      value: "2.5",
    },
    {
      id: "exit_cap_rate",
      path: "exit_cap_rate",
      label: "Exit cap rate",
      kind: "pct",
      unit: "%",
      value: "6.5",
    },
    {
      id: "discount_rate",
      path: "discount_rate",
      label: "Discount rate",
      kind: "pct",
      unit: "%",
      value: "8",
    },
    {
      id: "sale_cost_pct",
      path: "sale_cost_pct",
      label: "Sale costs",
      kind: "pct",
      unit: "% of sale",
      value: "2",
    },
    { id: "ltv", path: "ltv", label: "Loan to value", kind: "pct", unit: "%", value: "60" },
    {
      id: "loan_rate",
      path: "loan_rate",
      label: "Loan rate",
      kind: "pct",
      unit: "%",
      value: "6",
    },
    {
      id: "amortisation_years",
      path: "amortisation_years",
      label: "Amortisation",
      kind: "number",
      unit: "years",
      value: "25",
    },
    {
      id: "closing_cost_pct",
      path: "closing_cost_pct",
      label: "Closing costs",
      kind: "pct",
      unit: "% of price",
      value: "2",
    },
  ],
  tables: [
    {
      id: "rent_lines",
      path: "rent_lines",
      label: "Income",
      columns: [
        { key: "name", label: "Line", kind: "text" },
        { key: "annual", label: "Annual $", kind: "number" },
      ],
      rows: [
        { name: "Office rent", annual: "600000" },
        { name: "Parking", annual: "40000" },
      ],
    },
    {
      id: "expense_lines",
      path: "expense_lines",
      label: "Operating expenses",
      columns: [
        { key: "name", label: "Line", kind: "text" },
        { key: "annual", label: "Annual $", kind: "number" },
      ],
      rows: [
        { name: "Property tax", annual: "90000" },
        { name: "Insurance", annual: "25000" },
        { name: "Management", annual: "45000" },
        { name: "Maintenance", annual: "60000" },
      ],
    },
  ],
};

export const ALTV_SPECS: Record<AltvAnalysis, FormSpec> = {
  startup: STARTUP_SPEC,
  private_funds: PRIVATE_FUNDS_SPEC,
  hedge_fund: HEDGE_SPEC,
  real_estate: REAL_ESTATE_SPEC,
};
