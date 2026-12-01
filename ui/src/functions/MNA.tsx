/**
 * MNA — M&A Toolkit.
 *
 * One calculator, six tabs: LBO, Accretion / dilution, Exchange ratio,
 * Synergies, Premium & football field (with a seeded simulation), and the
 * Deal scanner over SEC EDGAR merger filings.
 *
 * Inputs are the user's own deal terms. Every input is a labelled assumption
 * with a placeholder default; nothing is fetched as market data. A calculation
 * runs as the user types (debounced), so there is no Refresh button. The
 * scanner is live EDGAR data and refreshes through the function live policy.
 * A blank input is left out of the request, so the backend names it.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Pane, PaneBody, PaneFooter, PaneHeader, PaneState, Tabs } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import type { FunctionPaneProps } from "./registry-types";
import { FootballPrefill, type PrefillMark, type ReverseDcfInputs } from "./MNA-football";
import { InputErrors, FieldControl, FormSection, RowsEditor } from "./deal-form-ui";
import {
  buildPayload,
  fieldValue,
  initialValues,
  tableRows,
  withField,
  withRows,
  formKey,
  payloadKey,
  type FormSpec,
  type FormValues,
  type Row,
} from "./deal-form";
import {
  ACCRETION_SPEC,
  EXCHANGE_SPEC,
  FOOTBALL_SPEC,
  LBO_SPEC,
  MONTE_CARLO_SPEC,
  PREMIUM_SPEC,
  PROCESS_LABELS,
  REGRESSION_SPEC,
  SCAN_FIELDS,
  SPECS,
  SYNERGY_SPEC,
  obj,
  arr,
  type MnaAnalysis,
} from "./MNA-model";
import {
  AccretionResult,
  ExchangeResult,
  FootballResult,
  LboResult,
  Notice,
  PremiumResult,
  RegressionResult,
  ScanResult,
  SimulationResult,
  SynergyResult,
  exportTable,
  type Cell,
} from "./MNA-views";

type MnaTab = "lbo" | "accretion" | "exchange" | "synergies" | "premium" | "scanner";
type PremiumView = "premium" | "football" | "simulation" | "regression";

const TABS: { id: MnaTab; label: string }[] = [
  { id: "lbo", label: "LBO" },
  { id: "accretion", label: "Accretion / dilution" },
  { id: "exchange", label: "Exchange ratio" },
  { id: "synergies", label: "Synergies" },
  { id: "premium", label: "Premium & football field" },
  { id: "scanner", label: "Deal scanner" },
];

const PREMIUM_VIEWS: { id: PremiumView; label: string }[] = [
  { id: "premium", label: "Premium" },
  { id: "football", label: "Football field" },
  { id: "simulation", label: "Simulation" },
  { id: "regression", label: "Regression" },
];

const SCAN_SPEC: FormSpec = { fields: SCAN_FIELDS, tables: [] };

const ALL_SPECS: Record<MnaAnalysis, FormSpec> = { ...SPECS, deal_scan: SCAN_SPEC };

const PROCESS_FIELD_IDS = Object.keys(PROCESS_LABELS).flatMap((k) => [
  `process_${k}`,
  `process_${k}_evidence`,
]);

interface Section {
  title: string;
  hint?: string;
  fields?: string[];
  tables?: string[];
}

const SECTIONS: Record<MnaAnalysis, Section[]> = {
  lbo: [
    {
      title: "Transaction",
      fields: [
        "entry_ebitda",
        "entry_multiple",
        "exit_multiple",
        "hold_years",
        "transaction_fee_pct",
        "financing_fee_pct",
        "min_cash",
      ],
    },
    {
      title: "Operations and cash sweep",
      fields: [
        "ebitda_growth",
        "tax_rate",
        "da_pct_ebitda",
        "capex_pct_ebitda",
        "nwc_pct_ebitda_change",
        "sweep_pct",
      ],
    },
    { title: "Debt", tables: ["tranches"] },
  ],
  accretion: [
    {
      title: "Acquirer",
      fields: ["acquirer_price", "acquirer_shares", "acquirer_net_income"],
    },
    {
      title: "Target and offer",
      fields: [
        "target_unaffected_price",
        "target_shares",
        "target_net_income",
        "offer_price",
        "offer_premium_pct",
      ],
    },
    {
      title: "Financing",
      fields: [
        "cash_pct",
        "debt_share_of_cash",
        "debt_rate",
        "cash_yield",
        "tax_rate",
        "transaction_fee_pct",
      ],
    },
    {
      title: "Synergies and projection",
      fields: [
        "run_rate_synergies",
        "synergy_phase_in_pct",
        "incremental_da",
        "projection_years",
        "acquirer_ni_growth",
        "target_ni_growth",
        "synergy_ramp",
      ],
    },
  ],
  exchange_ratio: [
    {
      title: "Structure and prices",
      fields: [
        "structure",
        "acquirer_reference_price",
        "target_unaffected_price",
        "offer_price",
        "exchange_ratio",
        "offer_value_per_share",
        "collar_band_pct",
      ],
    },
    { title: "Ownership", fields: ["acquirer_shares", "target_shares"] },
    {
      title: "Contribution",
      fields: [
        "acquirer_revenue",
        "target_revenue",
        "acquirer_net_income_c",
        "target_net_income_c",
        "acquirer_equity_value",
        "target_equity_value",
      ],
    },
    { title: "Contingent consideration", tables: ["contingent"] },
  ],
  synergies: [
    {
      title: "Valuation",
      fields: [
        "horizon_years",
        "tax_rate",
        "discount_rate",
        "terminal_growth",
        "premium_paid",
        "integration_costs",
      ],
    },
    { title: "Cost synergies", tables: ["cost_synergies"] },
    { title: "Revenue synergies", tables: ["revenue_synergies"] },
  ],
  premium: [
    {
      title: "Prices",
      fields: ["offer_price", "price_1d", "price_4w_avg", "price_52w_high"],
    },
    { title: "Precedents", fields: ["benchmark_premiums"] },
    {
      title: "Process checklist",
      hint: "Answer each item yes, no or unknown. Unknown items are excluded from the score.",
      fields: PROCESS_FIELD_IDS,
    },
  ],
  football_field: [
    { title: "Reference", fields: ["current_price"] },
    {
      title: "LBO band",
      hint: "The LBO range uses the LBO tab's deal terms, and shows a gap until you enter them. Blank shares or net debt fall back to the symbol's DCFS share count and provider net debt.",
      fields: [
        "lbo_shares_outstanding",
        "lbo_existing_net_debt",
        "lbo_target_irr_low",
        "lbo_target_irr_high",
      ],
    },
    { title: "Valuation ranges", tables: ["methods"] },
  ],
  regression: [
    {
      title: "Comparable deals",
      hint: "Fits an ordinary least squares regression on the deal rows you enter. Below eight complete rows it reports insufficient data instead of a fit.",
      fields: ["target"],
      tables: ["deal_rows"],
    },
  ],
  monte_carlo: [
    {
      title: "Operating case",
      fields: [
        "base_revenue",
        "years",
        "growth_mean",
        "growth_sd",
        "margin_mean",
        "margin_sd",
        "reinvestment_rate",
      ],
    },
    {
      title: "Valuation",
      fields: [
        "tax_rate",
        "discount_rate",
        "terminal_growth",
        "net_debt",
        "shares_outstanding",
        "seed",
        "samples",
      ],
    },
  ],
  deal_scan: [
    {
      title: "Search SEC EDGAR",
      hint: "Full-text search of merger filings. Each matched document is read; a term the text does not state is shown as not stated, never inferred.",
      fields: SCAN_FIELDS.map((f) => f.id),
    },
  ],
};

/** Calculator inputs and their stored values, keyed by analysis. */
function specFor(analysis: MnaAnalysis): FormSpec {
  return ALL_SPECS[analysis];
}

function analysisFor(tab: MnaTab, view: PremiumView): MnaAnalysis {
  switch (tab) {
    case "lbo":
      return "lbo";
    case "accretion":
      return "accretion";
    case "exchange":
      return "exchange_ratio";
    case "synergies":
      return "synergies";
    case "premium":
      return view === "football"
        ? "football_field"
        : view === "simulation"
          ? "monte_carlo"
          : view === "regression"
            ? "regression"
            : "premium";
    default:
      return "deal_scan";
  }
}

/** Debounce a string value; the calculation waits for a short pause in typing. */
function useDebounced(value: string, ms: number): string {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

function initialForm(): FormValues {
  return {
    ...initialValues("lbo", LBO_SPEC),
    ...initialValues("accretion", ACCRETION_SPEC),
    ...initialValues("exchange_ratio", EXCHANGE_SPEC),
    ...initialValues("synergies", SYNERGY_SPEC),
    ...initialValues("premium", PREMIUM_SPEC),
    ...initialValues("football_field", FOOTBALL_SPEC),
    ...initialValues("monte_carlo", MONTE_CARLO_SPEC),
    ...initialValues("regression", REGRESSION_SPEC),
    ...initialValues("deal_scan", SCAN_SPEC),
  };
}

/** Scanner parameters: blank values are left out so the backend applies its defaults. */
function scanParams(values: FormValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const query = fieldValue("deal_scan", values, "query").trim();
  const forms = fieldValue("deal_scan", values, "forms").trim();
  const from = fieldValue("deal_scan", values, "date_from").trim();
  const to = fieldValue("deal_scan", values, "date_to").trim();
  const limit = Number(fieldValue("deal_scan", values, "limit").trim());
  if (query) out.query = query;
  if (forms) out.forms = forms;
  if (from) out.date_from = from;
  if (to) out.date_to = to;
  if (Number.isFinite(limit) && limit > 0) out.limit = Math.round(limit);
  return out;
}

interface Envelope {
  status?: string;
  analysis?: string;
  reason?: string;
  as_of?: string;
  result?: Record<string, unknown>;
  rows?: Record<string, unknown>[];
  [key: string]: unknown;
}

/** Flatten nested objects into rows for CSV: dotted keys, one value per row. */
function flatten(value: Record<string, unknown>, prefix = "", depth = 0): Cell[][] {
  const out: Cell[][] = [];
  for (const [k, v] of Object.entries(value)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v === null || v === undefined) out.push([key, null]);
    else if (typeof v === "number" || typeof v === "string" || typeof v === "boolean")
      out.push([key, typeof v === "boolean" ? String(v) : v]);
    else if (Array.isArray(v)) out.push([key, `${v.length} entries`]);
    else if (depth < 2) out.push(...flatten(v as Record<string, unknown>, key, depth + 1));
  }
  return out;
}

function csvFor(
  analysis: MnaAnalysis,
  env: Envelope | undefined,
): { filename: string; header: string[]; rows: Cell[][] } | null {
  if (!env || env.status !== "ok") return null;
  if (analysis === "deal_scan") {
    const rows = arr(env.rows).map((r) => [
      String(r.company ?? ""),
      String(r.form ?? ""),
      String(r.filing_date ?? ""),
      Array.isArray(r.items_in_snippet) ? (r.items_in_snippet as string[]).join(" ") : "",
      String(r.url ?? ""),
    ]);
    return {
      filename: "mna-deal-scan",
      header: ["Company", "Form", "Filed", "Items in snippet", "URL"],
      rows,
    };
  }
  const result = obj(env.result);
  if (analysis === "lbo") {
    const rows = arr(result.schedule).map((r) => [
      r.year as Cell,
      (r.ebitda as Cell) ?? null,
      (r.closing_debt as Cell) ?? null,
      (r.closing_cash as Cell) ?? null,
      (r.net_leverage_x as Cell) ?? null,
      (r.interest_coverage_x as Cell) ?? null,
    ]);
    return {
      filename: "mna-lbo-schedule",
      header: [
        "Year",
        "EBITDA",
        "Closing debt",
        "Closing cash",
        "Net leverage x",
        "Interest cover x",
      ],
      rows,
    };
  }
  return { filename: `mna-${analysis}`, header: ["Field", "Value"], rows: flatten(result) };
}

/** Footer note: what the analysis fetched, if anything. */
function footerNote(isScan: boolean, analysis: MnaAnalysis, symbol: string): string {
  if (isScan) return " · terms the filing text does not state are shown as not stated";
  if (analysis === "football_field")
    return ` · prefilled ranges are provider-backed DCFS and RV outputs for ${symbol}; the LBO band and other rows are your inputs`;
  return " · no market data is fetched";
}

function SectionForm({
  analysis,
  values,
  onField,
  onRows,
}: {
  analysis: MnaAnalysis;
  values: FormValues;
  onField: (id: string, v: string) => void;
  onRows: (id: string, rows: Row[]) => void;
}) {
  const spec = specFor(analysis);
  const fieldById = new Map(spec.fields.map((f) => [f.id, f] as const));
  const tableById = new Map(spec.tables.map((t) => [t.id, t] as const));
  return (
    <>
      {SECTIONS[analysis].map((section) => (
        <FormSection key={section.title} title={section.title} hint={section.hint}>
          {section.fields && section.fields.length > 0 && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 200px), 1fr))",
                gap: 8,
              }}
            >
              {section.fields.map((id) => {
                const f = fieldById.get(id);
                if (!f) return null;
                return (
                  <FieldControl
                    key={formKey(analysis, id)}
                    spec={f}
                    value={fieldValue(analysis, values, id)}
                    onChange={(next) => onField(id, next)}
                  />
                );
              })}
            </div>
          )}
          {section.tables?.map((id) => {
            const t = tableById.get(id);
            if (!t) return null;
            return (
              <RowsEditor
                key={formKey(analysis, id)}
                spec={t}
                rows={tableRows(analysis, values, id)}
                onChange={(next) => onRows(id, next)}
              />
            );
          })}
        </FormSection>
      ))}
    </>
  );
}

const LBO_DEFAULT_VALUES = initialValues("lbo", LBO_SPEC);
const LBO_PLACEHOLDER_REASON =
  "the LBO tab still holds its placeholder terms, so no LBO price is shown. Enter your deal terms on the LBO tab to get this band.";

/** True while every LBO input and debt row still equals its placeholder default. */
function lboTermsArePlaceholder(values: FormValues): boolean {
  return Object.keys(LBO_DEFAULT_VALUES).every(
    (key) => JSON.stringify(values[key]) === JSON.stringify(LBO_DEFAULT_VALUES[key]),
  );
}

export function MNAPane({ code, symbol }: FunctionPaneProps) {
  const [tab, setTab] = useState<MnaTab>("lbo");
  const [view, setView] = useState<PremiumView>("premium");
  const [values, setValues] = useState<FormValues>(initialForm);
  // DCF inputs for the reverse-DCF bound, supplied by the football prefill.
  const [reverse, setReverse] = useState<ReverseDcfInputs | null>(null);
  // What the football table was last prefilled with; survives leaving the view.
  const [prefillMark, setPrefillMark] = useState<PrefillMark | null>(null);
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY"]);

  const analysis = analysisFor(tab, view);
  const spec = specFor(analysis);

  const built = useMemo(() => {
    if (analysis === "deal_scan")
      return {
        errors: [] as string[],
        params: { analysis, ...scanParams(values) } as Record<string, unknown>,
      };
    const { payload, errors } = buildPayload(analysis, spec, values);
    if (analysis === "football_field") {
      // The LBO band uses the LBO tab's deal terms only once the user has entered them.
      // Placeholder terms are never priced: the band is a gap that says so.
      const lbo = buildPayload("lbo", LBO_SPEC, values);
      const lboBlock = payload.lbo as Record<string, unknown> | undefined;
      if (lboBlock) {
        if (lboTermsArePlaceholder(values)) lboBlock.reason = LBO_PLACEHOLDER_REASON;
        else if (lbo.errors.length === 0) lboBlock.payload = lbo.payload;
        else lboBlock.reason = `The LBO deal terms are incomplete: ${lbo.errors[0]}`;
      }
      if (reverse) payload.reverse_dcf = reverse;
    }
    return {
      errors,
      params: { analysis, payload: JSON.stringify(payload) } as Record<string, unknown>,
    };
  }, [analysis, spec, values, reverse]);

  const paramsKey = payloadKey(built.params);
  const debouncedKey = useDebounced(paramsKey, analysis === "deal_scan" ? 800 : 300);
  const debouncedParams = useMemo(
    () => JSON.parse(debouncedKey) as Record<string, unknown>,
    [debouncedKey],
  );
  const isScan = analysis === "deal_scan";
  const enabled = isScan || built.errors.length === 0;

  const { state, data, error, refetch } = useFunction<Envelope>({
    code,
    params: debouncedParams,
    enabled,
    autoRefreshMs: isScan ? undefined : false,
  });

  const env = data?.data;
  const asOf = env?.as_of ?? null;
  const source = isScan
    ? "SEC EDGAR full-text search"
    : analysis === "football_field"
      ? `your inputs; DCFS and RV outputs for ${effectiveSymbol}`
      : "your inputs (modelled)";
  const csv = csvFor(analysis, env);

  const setField = (id: string, v: string) =>
    setValues((prev) => withField(prev, analysis, id, v));
  const setRows = (id: string, rows: Row[]) =>
    setValues((prev) => withRows(prev, analysis, id, rows));

  const renderResult = (): ReactNode => {
    if (!enabled) return null;
    if (!env) return null;
    // Keep the previous analysis on screen only until the current one lands.
    if (env.analysis && env.analysis !== analysis) return null;
    if (env.status === "input_error")
      return <Notice>{env.reason ?? "An input is missing or invalid."}</Notice>;
    if (isScan) {
      if (env.status === "provider_unavailable")
        return (
          <Notice>{`SEC EDGAR is unavailable: ${env.reason ?? "no reason given"}`}</Notice>
        );
      if (env.status === "empty")
        return (
          <Notice>
            No merger filings matched this search. Try a broader phrase or date range.
          </Notice>
        );
      return <ScanResult data={env as unknown as Record<string, unknown>} asOf={asOf} />;
    }
    const result = obj(env.result);
    switch (analysis) {
      case "lbo":
        return <LboResult result={result} asOf={asOf} />;
      case "accretion":
        return <AccretionResult result={result} asOf={asOf} />;
      case "exchange_ratio":
        return <ExchangeResult result={result} asOf={asOf} />;
      case "synergies":
        return <SynergyResult result={result} asOf={asOf} />;
      case "premium":
        return <PremiumResult result={result} />;
      case "football_field":
        return <FootballResult result={result} asOf={asOf} source={source} />;
      case "regression":
        return <RegressionResult result={result} asOf={asOf} />;
      default:
        return <SimulationResult result={result} asOf={asOf} />;
    }
  };

  const onExport = () => {
    if (!csv) return;
    exportTable(csv.filename, csv.header, csv.rows, asOf, source);
  };

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="M&A Toolkit"
          subtitle="Your deal terms, modelled. Results update as you type; defaults are placeholders, not market data."
          trailing={
            <button
              type="button"
              className="btn btn--ghost"
              onClick={onExport}
              disabled={!csv}
              title="Download the table as CSV"
              aria-label="Download the table as CSV"
            >
              CSV
            </button>
          }
        />
        <PaneBody>
          <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
            <Tabs
              items={TABS}
              active={tab}
              onChange={(id) => setTab(id as MnaTab)}
              ariaLabel="M&A analyses"
            />
            {tab === "premium" && (
              <Tabs
                items={PREMIUM_VIEWS}
                active={view}
                onChange={(id) => setView(id as PremiumView)}
                variant="segmented"
                ariaLabel="Premium views"
              />
            )}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 320px), 1fr))",
                gap: 16,
                alignItems: "start",
                minWidth: 0,
              }}
            >
              <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
                {analysis === "football_field" && (
                  <FootballPrefill
                    symbol={effectiveSymbol}
                    rows={tableRows("football_field", values, "methods")}
                    mark={prefillMark}
                    onMark={setPrefillMark}
                    onRows={(rows) => setRows("methods", rows)}
                    onReverse={setReverse}
                  />
                )}
                <SectionForm
                  analysis={analysis}
                  values={values}
                  onField={setField}
                  onRows={setRows}
                />
                <InputErrors errors={built.errors} />
              </div>
              <div style={{ minWidth: 0 }}>
                {enabled ? (
                  <PaneState
                    state={
                      state === "idle" || (env?.analysis && env.analysis !== analysis)
                        ? "loading"
                        : state
                    }
                    error={error}
                    empty={false}
                    onRetry={refetch}
                    retryLabel="Retry"
                  >
                    {renderResult()}
                  </PaneState>
                ) : (
                  <Notice>Fill in the highlighted inputs to run this analysis.</Notice>
                )}
              </div>
            </div>
          </div>
        </PaneBody>
        <PaneFooter>
          {`Source: ${source} · as of ${asOf ?? "—"}${footerNote(isScan, analysis, effectiveSymbol)}`}
        </PaneFooter>
      </Pane>
    </div>
  );
}
