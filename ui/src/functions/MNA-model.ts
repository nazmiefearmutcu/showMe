/**
 * MNA-model — input specs and result helpers for the M&A Toolkit pane.
 *
 * Every default is an assumption the user can overwrite. Defaults are round
 * placeholder deal terms, not market data: the pane labels them as such, and
 * no market input (price, share count) is fetched from a provider.
 */
import type { FormSpec, TableSpec } from "./deal-form";

export type MnaAnalysis =
  | "lbo"
  | "accretion"
  | "exchange_ratio"
  | "synergies"
  | "premium"
  | "football_field"
  | "monte_carlo"
  | "regression"
  | "deal_scan";

export const LBO_SPEC: FormSpec = {
  fields: [
    {
      id: "entry_ebitda",
      path: "entry_ebitda",
      label: "Entry EBITDA",
      kind: "number",
      unit: "$m",
      value: "100",
    },
    {
      id: "entry_multiple",
      path: "entry_multiple",
      label: "Entry multiple",
      kind: "number",
      unit: "x",
      value: "8",
    },
    {
      id: "exit_multiple",
      path: "exit_multiple",
      label: "Exit multiple",
      kind: "number",
      unit: "x",
      value: "8",
    },
    {
      id: "hold_years",
      path: "hold_years",
      label: "Hold period",
      kind: "number",
      unit: "years",
      value: "5",
      hint: "1 to 10",
    },
    {
      id: "ebitda_growth",
      path: "ebitda_growth",
      label: "EBITDA growth",
      kind: "pct",
      unit: "% a year",
      value: "5",
    },
    { id: "tax_rate", path: "tax_rate", label: "Cash tax rate", kind: "pct", value: "25" },
    {
      id: "da_pct_ebitda",
      path: "da_pct_ebitda",
      label: "D&A",
      kind: "pct",
      unit: "% of EBITDA",
      value: "10",
    },
    {
      id: "capex_pct_ebitda",
      path: "capex_pct_ebitda",
      label: "Capex",
      kind: "pct",
      unit: "% of EBITDA",
      value: "5",
    },
    {
      id: "nwc_pct_ebitda_change",
      path: "nwc_pct_ebitda_change",
      label: "Working capital",
      kind: "pct",
      unit: "% of EBITDA change",
      value: "10",
    },
    {
      id: "transaction_fee_pct",
      path: "transaction_fee_pct",
      label: "Transaction fees",
      kind: "pct",
      unit: "% of EV",
      value: "2",
    },
    {
      id: "financing_fee_pct",
      path: "financing_fee_pct",
      label: "Financing fees",
      kind: "pct",
      unit: "% of debt",
      value: "2",
    },
    {
      id: "min_cash",
      path: "min_cash",
      label: "Minimum cash",
      kind: "number",
      unit: "$m",
      value: "5",
    },
    {
      id: "sweep_pct",
      path: "sweep_pct",
      label: "Cash sweep",
      kind: "pct",
      unit: "% of excess cash",
      value: "50",
    },
  ],
  tables: [
    {
      id: "tranches",
      path: "tranches",
      label: "Debt tranches",
      hint: "Give each tranche an amount or an x EBITDA multiple. A revolver row is drawn at close by its amount, capped by its commitment.",
      columns: [
        { key: "name", label: "Tranche", kind: "text" },
        { key: "x_ebitda", label: "x EBITDA", kind: "number" },
        { key: "amount", label: "Amount $m", kind: "number" },
        { key: "rate", label: "Rate %", kind: "pct" },
        { key: "amort_pct", label: "Amort. % a year", kind: "pct" },
        { key: "sweep", label: "Sweep", kind: "flag" },
        { key: "revolver", label: "Revolver", kind: "flag" },
        { key: "commitment", label: "Commitment $m", kind: "number" },
      ],
      rows: [
        {
          name: "Term loan B",
          x_ebitda: "4",
          amount: "",
          rate: "8",
          amort_pct: "1",
          sweep: "yes",
          revolver: "",
          commitment: "",
        },
        {
          name: "Senior notes",
          x_ebitda: "2",
          amount: "",
          rate: "9.5",
          amort_pct: "0",
          sweep: "",
          revolver: "",
          commitment: "",
        },
        {
          name: "Revolver",
          x_ebitda: "0",
          amount: "",
          rate: "7",
          amort_pct: "0",
          sweep: "",
          revolver: "yes",
          commitment: "20",
        },
      ],
    },
  ],
};

export const ACCRETION_SPEC: FormSpec = {
  fields: [
    {
      id: "acquirer_price",
      path: "acquirer_price",
      label: "Acquirer share price",
      kind: "number",
      unit: "$/share",
      value: "50",
    },
    {
      id: "acquirer_shares",
      path: "acquirer_shares",
      label: "Acquirer shares",
      kind: "number",
      unit: "m",
      value: "100",
    },
    {
      id: "acquirer_net_income",
      path: "acquirer_net_income",
      label: "Acquirer net income",
      kind: "number",
      unit: "$m",
      value: "300",
    },
    {
      id: "target_unaffected_price",
      path: "target_unaffected_price",
      label: "Target unaffected price",
      kind: "number",
      unit: "$/share",
      value: "30",
    },
    {
      id: "target_shares",
      path: "target_shares",
      label: "Target shares",
      kind: "number",
      unit: "m",
      value: "40",
    },
    {
      id: "target_net_income",
      path: "target_net_income",
      label: "Target net income",
      kind: "number",
      unit: "$m",
      value: "60",
    },
    {
      id: "offer_price",
      path: "offer_price",
      label: "Offer price",
      kind: "number",
      unit: "$/share",
      value: "",
      hint: "Leave blank to use the premium below",
    },
    {
      id: "offer_premium_pct",
      path: "offer_premium_pct",
      label: "Offer premium",
      kind: "pct",
      unit: "% to unaffected",
      value: "30",
    },
    {
      id: "cash_pct",
      path: "cash_pct",
      label: "Cash share of price",
      kind: "pct",
      unit: "%",
      value: "50",
    },
    {
      id: "debt_share_of_cash",
      path: "debt_share_of_cash",
      label: "Cash funded by new debt",
      kind: "pct",
      unit: "%",
      value: "60",
    },
    {
      id: "debt_rate",
      path: "debt_rate",
      label: "Interest on new debt",
      kind: "pct",
      unit: "%",
      value: "6",
    },
    {
      id: "cash_yield",
      path: "cash_yield",
      label: "Forgone yield on cash",
      kind: "pct",
      unit: "%",
      value: "3",
    },
    { id: "tax_rate", path: "tax_rate", label: "Tax rate", kind: "pct", value: "25" },
    {
      id: "transaction_fee_pct",
      path: "transaction_fee_pct",
      label: "Deal fees",
      kind: "pct",
      unit: "% of equity value",
      value: "1",
    },
    {
      id: "run_rate_synergies",
      path: "run_rate_synergies",
      label: "Run-rate pre-tax synergies",
      kind: "number",
      unit: "$m",
      value: "20",
    },
    {
      id: "synergy_phase_in_pct",
      path: "synergy_phase_in_pct",
      label: "Synergies in year one",
      kind: "pct",
      unit: "%",
      value: "50",
    },
    {
      id: "incremental_da",
      path: "incremental_da",
      label: "Incremental D&A",
      kind: "number",
      unit: "$m",
      value: "5",
    },
    {
      id: "projection_years",
      path: "projection_years",
      label: "Projection years",
      kind: "number",
      value: "5",
      hint: "0 to 10; 0 skips the projection",
    },
    {
      id: "acquirer_ni_growth",
      path: "acquirer_ni_growth",
      label: "Acquirer earnings growth",
      kind: "pct",
      unit: "% a year",
      value: "3",
    },
    {
      id: "target_ni_growth",
      path: "target_ni_growth",
      label: "Target earnings growth",
      kind: "pct",
      unit: "% a year",
      value: "3",
    },
    {
      id: "synergy_ramp",
      path: "synergy_ramp",
      label: "Synergy ramp",
      kind: "pctlist",
      unit: "% by year",
      value: "50, 75, 100",
    },
  ],
  tables: [],
};

export const EXCHANGE_SPEC: FormSpec = {
  fields: [
    {
      id: "structure",
      path: "structure",
      label: "Structure",
      kind: "select",
      value: "fixed",
      options: [
        { value: "fixed", label: "Fixed exchange ratio" },
        { value: "fixed_value", label: "Fixed value per share" },
        { value: "fixed_ratio_collar", label: "Fixed ratio with collar" },
        { value: "fixed_value_collar", label: "Fixed value with collar" },
      ],
    },
    {
      id: "acquirer_reference_price",
      path: "acquirer_reference_price",
      label: "Acquirer reference price",
      kind: "number",
      unit: "$/share",
      value: "50",
    },
    {
      id: "target_unaffected_price",
      path: "target_unaffected_price",
      label: "Target unaffected price",
      kind: "number",
      unit: "$/share",
      value: "30",
    },
    {
      id: "offer_price",
      path: "offer_price",
      label: "Offer price",
      kind: "number",
      unit: "$/share",
      value: "40",
      hint: "Fixed-ratio structures derive the ratio from this",
    },
    {
      id: "exchange_ratio",
      path: "exchange_ratio",
      label: "Exchange ratio",
      kind: "number",
      unit: "acquirer shares per target share",
      value: "",
      hint: "Optional; overrides the offer price",
    },
    {
      id: "offer_value_per_share",
      path: "offer_value_per_share",
      label: "Value per target share",
      kind: "number",
      unit: "$",
      value: "40",
      hint: "Used by fixed-value structures",
    },
    {
      id: "collar_band_pct",
      path: "collar_band_pct",
      label: "Collar band",
      kind: "pct",
      unit: "% either side",
      value: "10",
      hint: "Collar structures only",
    },
    {
      id: "acquirer_shares",
      path: "acquirer_shares",
      label: "Acquirer shares",
      kind: "number",
      unit: "m",
      value: "100",
    },
    {
      id: "target_shares",
      path: "target_shares",
      label: "Target shares",
      kind: "number",
      unit: "m",
      value: "40",
    },
    {
      id: "acquirer_revenue",
      path: "acquirer_revenue",
      label: "Acquirer revenue",
      kind: "number",
      unit: "$m",
      value: "800",
    },
    {
      id: "target_revenue",
      path: "target_revenue",
      label: "Target revenue",
      kind: "number",
      unit: "$m",
      value: "300",
    },
    {
      id: "acquirer_net_income_c",
      path: "acquirer_net_income",
      label: "Acquirer net income",
      kind: "number",
      unit: "$m",
      value: "300",
    },
    {
      id: "target_net_income_c",
      path: "target_net_income",
      label: "Target net income",
      kind: "number",
      unit: "$m",
      value: "60",
    },
    {
      id: "acquirer_equity_value",
      path: "acquirer_equity_value",
      label: "Acquirer equity value",
      kind: "number",
      unit: "$m",
      value: "5000",
    },
    {
      id: "target_equity_value",
      path: "target_equity_value",
      label: "Target equity value",
      kind: "number",
      unit: "$m",
      value: "1200",
    },
  ],
  tables: [
    {
      id: "contingent",
      path: "contingent",
      label: "Contingent value rights and earn-outs",
      hint: "Optional. Each tier is valued at amount x probability, discounted at its own rate.",
      columns: [
        { key: "name", label: "Tier", kind: "text" },
        { key: "amount", label: "Amount $/share", kind: "number" },
        { key: "probability", label: "Probability %", kind: "pct" },
        { key: "years", label: "Years", kind: "number" },
        { key: "discount_rate", label: "Discount rate %", kind: "pct" },
      ],
      rows: [],
    },
  ],
};

export const SYNERGY_SPEC: FormSpec = {
  fields: [
    {
      id: "horizon_years",
      path: "horizon_years",
      label: "Horizon",
      kind: "number",
      unit: "years",
      value: "5",
      hint: "1 to 15",
    },
    { id: "tax_rate", path: "tax_rate", label: "Tax rate", kind: "pct", value: "25" },
    {
      id: "discount_rate",
      path: "discount_rate",
      label: "Discount rate",
      kind: "pct",
      value: "9",
    },
    {
      id: "terminal_growth",
      path: "terminal_growth",
      label: "Terminal growth",
      kind: "pct",
      value: "2",
    },
    {
      id: "premium_paid",
      path: "premium_paid",
      label: "Premium paid",
      kind: "number",
      unit: "$m",
      value: "",
      hint: "Optional; gives the NPV to premium ratio",
    },
    {
      id: "integration_costs",
      path: "integration_costs",
      label: "Integration costs",
      kind: "list",
      unit: "$m by year",
      value: "40, 20",
    },
  ],
  tables: [
    {
      id: "cost_synergies",
      path: "cost_synergies",
      label: "Cost synergies",
      columns: [
        { key: "name", label: "Item", kind: "text" },
        { key: "run_rate", label: "Run-rate $m", kind: "number" },
        { key: "probability", label: "Probability %", kind: "pct" },
        { key: "ramp", label: "Ramp % by year", kind: "pctlist" },
      ],
      rows: [
        { name: "Procurement", run_rate: "15", probability: "80", ramp: "30, 70, 100" },
        { name: "Overhead", run_rate: "10", probability: "90", ramp: "50, 100" },
      ],
    },
    {
      id: "revenue_synergies",
      path: "revenue_synergies",
      label: "Revenue synergies",
      columns: [
        { key: "name", label: "Item", kind: "text" },
        { key: "run_rate", label: "Revenue $m", kind: "number" },
        { key: "margin", label: "Margin %", kind: "pct" },
        { key: "probability", label: "Probability %", kind: "pct" },
        { key: "ramp", label: "Ramp % by year", kind: "pctlist" },
      ],
      rows: [
        {
          name: "Cross-sell",
          run_rate: "12",
          margin: "35",
          probability: "50",
          ramp: "0, 50, 100",
        },
      ],
    },
  ],
};

const PROCESS_ITEMS: { id: string; label: string }[] = [
  { id: "market_check", label: "Market check" },
  { id: "special_committee", label: "Special committee" },
  { id: "independent_advisor", label: "Independent advisor" },
  { id: "negotiation", label: "Negotiation" },
  { id: "timing", label: "Timing" },
];

const PREMIUM_FIELDS: FormSpec["fields"] = [
  {
    id: "offer_price",
    path: "offer_price",
    label: "Offer price",
    kind: "number",
    unit: "$/share",
    value: "40",
  },
  {
    id: "price_1d",
    path: "price_1d",
    label: "Price one day before",
    kind: "number",
    unit: "$/share",
    value: "",
    hint: "Market price from your source. Blank leaves the premium as a gap.",
  },
  {
    id: "price_4w_avg",
    path: "price_4w_avg",
    label: "Four-week average",
    kind: "number",
    unit: "$/share",
    value: "",
    hint: "Market price from your source. Blank leaves the premium as a gap.",
  },
  {
    id: "price_52w_high",
    path: "price_52w_high",
    label: "52-week high",
    kind: "number",
    unit: "$/share",
    value: "",
    hint: "Market price from your source. Blank leaves the premium as a gap.",
  },
  {
    id: "benchmark_premiums",
    path: "benchmark_premiums",
    label: "Precedent premiums",
    kind: "pctlist",
    unit: "% list",
    value: "25, 30, 35, 40, 45",
    hint: "Comma separated, from comparable deals; quartiles are computed",
  },
  ...PROCESS_ITEMS.flatMap((item) => [
    {
      id: `process_${item.id}`,
      path: `process.${item.id}.answer`,
      label: `${item.label}: answer`,
      kind: "select" as const,
      value: "unknown",
      options: [
        { value: "yes", label: "Yes" },
        { value: "no", label: "No" },
        { value: "unknown", label: "Unknown" },
      ],
    },
    {
      id: `process_${item.id}_evidence`,
      path: `process.${item.id}.evidence`,
      label: `${item.label}: evidence`,
      kind: "text" as const,
      value: "",
    },
  ]),
];

export const PREMIUM_SPEC: FormSpec = { fields: PREMIUM_FIELDS, tables: [] };

/**
 * Football-field ranges. The rows start empty: the pane prefills them from the
 * DCFS sensitivity grid and the RV implied-price range for the symbol, and the
 * user can overwrite or add rows (trading comps, precedents, 52-week). A blank
 * bound is a gap with its reason, never a placeholder number.
 */
const FOOTBALL_TABLE: TableSpec = {
  id: "methods",
  path: "methods",
  label: "Valuation ranges ($/share)",
  hint: "Prefilled from the DCFS grid and the RV peer range for the symbol until you edit this table. Add your own methods; a blank bound is shown as a gap.",
  columns: [
    { key: "name", label: "Method", kind: "text" },
    { key: "low", label: "Low", kind: "number" },
    { key: "high", label: "High", kind: "number" },
  ],
  rows: [],
};

export const FOOTBALL_SPEC: FormSpec = {
  fields: [
    {
      id: "current_price",
      path: "current_price",
      label: "Current share price",
      kind: "number",
      unit: "$/share",
      value: "",
      hint: "Enter the current price from your source. Blank draws no reference line.",
    },
    {
      id: "lbo_shares_outstanding",
      path: "lbo.shares_outstanding",
      label: "Shares outstanding (m)",
      kind: "number",
      unit: "m shares",
      value: "",
      hint: "For the LBO band: converts the LBO equity value to a per-share price. Blank uses the DCFS share count for the symbol.",
    },
    {
      id: "lbo_existing_net_debt",
      path: "lbo.existing_net_debt",
      label: "Existing net debt",
      kind: "number",
      unit: "$m",
      value: "",
      hint: "Net debt the buyer takes over, in millions of the price currency. Blank uses the provider's total debt less total cash for the symbol when both are in the price currency; otherwise the LBO row is a gap.",
    },
    {
      id: "lbo_target_irr_low",
      path: "lbo.target_irr_low",
      label: "Target IRR, low end",
      kind: "pct",
      unit: "% IRR",
      value: "20",
      hint: "The LBO band runs from the price at this IRR to the price at the high end.",
    },
    {
      id: "lbo_target_irr_high",
      path: "lbo.target_irr_high",
      label: "Target IRR, high end",
      kind: "pct",
      unit: "% IRR",
      value: "25",
    },
  ],
  tables: [FOOTBALL_TABLE],
};

const REGRESSION_TABLE: TableSpec = {
  id: "deal_rows",
  path: "rows",
  label: "Comparable deals",
  hint: "One row per deal: premium (%), EV/EBITDA multiple (x) and announcement year. Rows missing a term are excluded and counted; eight complete rows are needed for a fit.",
  columns: [
    { key: "premium", label: "Premium", kind: "pct" },
    { key: "multiple", label: "Multiple (x)", kind: "number" },
    { key: "year", label: "Year", kind: "number" },
  ],
  rows: [],
};

export const REGRESSION_SPEC: FormSpec = {
  fields: [
    {
      id: "target",
      path: "target",
      label: "Dependent term",
      kind: "select",
      value: "premium",
      options: [
        { value: "premium", label: "Premium on multiple and year" },
        { value: "multiple", label: "Multiple on premium and year" },
      ],
    },
  ],
  tables: [REGRESSION_TABLE],
};

export const MONTE_CARLO_SPEC: FormSpec = {
  fields: [
    {
      id: "base_revenue",
      path: "base_revenue",
      label: "Base revenue",
      kind: "number",
      unit: "$m",
      value: "1000",
    },
    {
      id: "years",
      path: "years",
      label: "Forecast years",
      kind: "number",
      value: "5",
      hint: "1 to 15",
    },
    {
      id: "growth_mean",
      path: "growth_mean",
      label: "Revenue growth, mean",
      kind: "pct",
      unit: "% a year",
      value: "5",
    },
    {
      id: "growth_sd",
      path: "growth_sd",
      label: "Revenue growth, std dev",
      kind: "pct",
      unit: "%",
      value: "2",
    },
    {
      id: "margin_mean",
      path: "margin_mean",
      label: "EBIT margin, mean",
      kind: "pct",
      unit: "%",
      value: "15",
    },
    {
      id: "margin_sd",
      path: "margin_sd",
      label: "EBIT margin, std dev",
      kind: "pct",
      unit: "%",
      value: "2",
    },
    {
      id: "reinvestment_rate",
      path: "reinvestment_rate",
      label: "Reinvestment rate",
      kind: "pct",
      unit: "% of NOPAT",
      value: "30",
    },
    { id: "tax_rate", path: "tax_rate", label: "Tax rate", kind: "pct", value: "25" },
    {
      id: "discount_rate",
      path: "discount_rate",
      label: "Discount rate",
      kind: "pct",
      unit: "% WACC",
      value: "9",
    },
    {
      id: "terminal_growth",
      path: "terminal_growth",
      label: "Terminal growth",
      kind: "pct",
      value: "2",
    },
    {
      id: "net_debt",
      path: "net_debt",
      label: "Net debt",
      kind: "number",
      unit: "$m",
      value: "200",
    },
    {
      id: "shares_outstanding",
      path: "shares_outstanding",
      label: "Shares outstanding",
      kind: "number",
      unit: "m",
      value: "100",
    },
    {
      id: "seed",
      path: "seed",
      label: "Random seed",
      kind: "number",
      value: "42",
      hint: "The same seed gives the same result",
    },
    {
      id: "samples",
      path: "samples",
      label: "Samples",
      kind: "number",
      value: "5000",
      hint: "100 to 200000",
    },
  ],
  tables: [],
};

export const SCAN_FIELDS: FormSpec["fields"] = [
  {
    id: "query",
    path: "query",
    label: "Search phrase",
    kind: "text",
    value: '"merger agreement"',
  },
  {
    id: "forms",
    path: "forms",
    label: "Form types",
    kind: "text",
    value: "8-K, S-4, DEFM14A",
    hint: "Comma separated",
  },
  {
    id: "date_from",
    path: "date_from",
    label: "From",
    kind: "text",
    value: "",
    hint: "YYYY-MM-DD, optional",
  },
  {
    id: "date_to",
    path: "date_to",
    label: "To",
    kind: "text",
    value: "",
    hint: "YYYY-MM-DD, optional",
  },
  {
    id: "limit",
    path: "limit",
    label: "Rows",
    kind: "number",
    value: "50",
    hint: "1 to 100",
  },
];

export const SPECS: Record<Exclude<MnaAnalysis, "deal_scan">, FormSpec> = {
  lbo: LBO_SPEC,
  accretion: ACCRETION_SPEC,
  exchange_ratio: EXCHANGE_SPEC,
  synergies: SYNERGY_SPEC,
  premium: PREMIUM_SPEC,
  football_field: FOOTBALL_SPEC,
  monte_carlo: MONTE_CARLO_SPEC,
  regression: REGRESSION_SPEC,
};

export const PROCESS_LABELS: Record<string, string> = Object.fromEntries(
  PROCESS_ITEMS.map((i) => [i.id, i.label]),
);

/** Scalar result fields are read defensively: anything not a finite number is null. */
export function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Plain-object accessor for backend payloads. */
export function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
}

/** Text for a backend field that may be absent or null, shown as an em dash. */
export function text(v: unknown): string {
  if (v === null || v === undefined || v === "") return "not stated";
  return String(v);
}

export const NOT_COMPUTED = "not computed";
