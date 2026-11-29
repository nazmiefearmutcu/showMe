/**
 * TPCL — Trade Policy Calculator.
 *
 * One calculator at a time, chosen with a segmented control: tariff cost and benefit (with the
 * barrier-removal gain and sensitivity grid), trade-to-GDP openness, Viner creation and diversion,
 * quota equivalent and rent, production subsidy, and a non-tariff barrier as an ad valorem
 * equivalent. Each input is tagged "user" or "assumption" and every formula is listed next to the
 * numbers. Nothing is fetched and no default is assumed: a missing input is named and no result is
 * shown for it; a blank result value shows an em dash, never zero.
 */
import { useState, type FormEvent } from "react";
import "./VSL.css";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  StatCard,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";
import { formatAsOf } from "./vsl-model";

export interface TpclInput {
  key: string;
  /** Null when the optional input was not given. */
  value: number | null;
  /** "data" is a World Bank value fetched by the server; the others are typed or assumed here. */
  source: "user" | "assumption" | "missing" | "data";
  year?: number | null;
}

interface TpclScenario {
  tariff_pct: number;
  imports_before_usd: number;
  imports_after_usd: number;
  import_change_pct: number | null;
  domestic_price_rise_pct: number;
  tariff_revenue_usd: number;
  deadweight_loss_usd: number;
  clamped: boolean;
}

interface TpclGridRow {
  tariff_pct: number;
  cells: { elasticity: number; deadweight_loss_usd: number; tariff_revenue_usd: number }[];
}

export type TpclMode = "tariff" | "trade_gdp" | "viner" | "quota" | "subsidy" | "ntb";

export interface TpclPayload {
  status: "ok" | "needs_input" | "input_error";
  mode?: TpclMode;
  as_of_fetch?: string | null;
  reason?: string | null;
  missing?: string[];
  inputs?: TpclInput[];
  // tariff mode
  scenario?: TpclScenario;
  removal?: TpclScenario;
  barrier_removal_efficiency_gain_usd?: number;
  grid?: TpclGridRow[];
  grid_axes?: { tariff_pct: number[]; elasticity: number[] };
  // trade_gdp
  trade_to_gdp_pct?: number | null;
  /** "data" when the World Bank value is shown; "user" for a typed fallback; null when neither. */
  source?: "data" | "user" | null;
  year?: number | null;
  country?: string;
  // viner
  switch_to_member?: boolean;
  diversion_cost_usd?: number | null;
  resource_saving_usd?: number | null;
  tariff_revenue_change_usd?: number | null;
  trade_creation_gain_usd?: number | null;
  net_welfare_usd?: number | null;
  // quota
  imports_after_usd?: number | null;
  price_rise_pct?: number | null;
  tariff_equivalent_pct?: number | null;
  quota_rent_usd?: number | null;
  // subsidy
  output_after_usd?: number | null;
  output_change_usd?: number | null;
  fiscal_cost_usd?: number | null;
  deadweight_loss_usd?: number | null;
  // ntb
  ave_pct?: number | null;
  formulas?: string[];
  notes?: string[];
}

/** Text of every field a mode can read. Blank fields are omitted from the request. */
export interface TpclDraft {
  mode?: TpclMode;
  importValue?: string;
  tariff?: string;
  elasticity?: string;
  passThrough?: string;
  trade?: string;
  gdp?: string;
  country?: string;
  nonmember?: string;
  costRatio?: string;
  creation?: string;
  premium?: string;
  cut?: string;
  output?: string;
  supplyElasticity?: string;
  subsidy?: string;
  ave?: string;
}

type FieldKey = Exclude<keyof TpclDraft, "mode">;

interface FieldSpec {
  field: FieldKey;
  param: string;
  label: string;
  placeholder: string;
  aria?: string;
  /** Free text (an ISO3 code), not a number. */
  text?: boolean;
}

const MODE_FIELDS: Record<TpclMode, FieldSpec[]> = {
  tariff: [
    { field: "importValue", param: "import_value_usd", label: "Import value (USD)", placeholder: "1000000", aria: "Import value (USD)" },
    { field: "tariff", param: "tariff_pct", label: "Tariff (%)", placeholder: "10", aria: "Tariff (%)" },
    { field: "elasticity", param: "elasticity", label: "Import elasticity (your assumption)", placeholder: "1.5", aria: "Import demand elasticity" },
    { field: "passThrough", param: "pass_through", label: "Pass-through 0 to 1 (blank = 1.0 assumption)", placeholder: "1.0", aria: "Pass-through" },
  ],
  trade_gdp: [
    {
      field: "country",
      param: "country",
      label: "Country (ISO3, World Bank share)",
      placeholder: "USA",
      aria: "Country ISO3",
      text: true,
    },
    { field: "trade", param: "trade_usd", label: "Exports plus imports (USD)", placeholder: "500000000000" },
    { field: "gdp", param: "gdp_usd", label: "GDP (USD, same year)", placeholder: "2000000000000" },
  ],
  viner: [
    { field: "nonmember", param: "nonmember_imports_usd", label: "Imports from non-member (USD)", placeholder: "1000000" },
    { field: "costRatio", param: "cost_ratio", label: "Member / non-member cost ratio (your estimate)", placeholder: "1.1" },
    { field: "tariff", param: "tariff_pct", label: "Tariff on non-member (%)", placeholder: "20" },
    { field: "creation", param: "creation_volume_usd", label: "Trade creation volume (USD, optional)", placeholder: "500000" },
    { field: "premium", param: "domestic_premium_pct", label: "Domestic cost premium (%, optional)", placeholder: "20" },
  ],
  quota: [
    { field: "importValue", param: "import_value_usd", label: "Import value (USD)", placeholder: "1000000" },
    { field: "elasticity", param: "elasticity", label: "Import elasticity (your assumption)", placeholder: "2" },
    { field: "cut", param: "cut_pct", label: "Import cut from quota (%)", placeholder: "20" },
    { field: "passThrough", param: "pass_through", label: "Pass-through 0 to 1 (blank = 1.0 assumption)", placeholder: "1.0" },
  ],
  subsidy: [
    { field: "output", param: "output_value_usd", label: "Domestic output value (USD)", placeholder: "1000000" },
    { field: "supplyElasticity", param: "supply_elasticity", label: "Supply elasticity (your assumption)", placeholder: "2" },
    { field: "subsidy", param: "subsidy_pct", label: "Subsidy (% of price)", placeholder: "10" },
  ],
  ntb: [
    { field: "importValue", param: "import_value_usd", label: "Import value (USD)", placeholder: "1000000" },
    { field: "elasticity", param: "elasticity", label: "Import elasticity (your assumption)", placeholder: "2" },
    { field: "ave", param: "ave_pct", label: "Ad valorem equivalent (%, your estimate)", placeholder: "10" },
    { field: "passThrough", param: "pass_through", label: "Pass-through 0 to 1 (blank = 1.0 assumption)", placeholder: "1.0" },
  ],
};

export const TPCL_MODE_OPTIONS: { value: TpclMode; label: string }[] = [
  { value: "tariff", label: "Tariff" },
  { value: "trade_gdp", label: "Trade to GDP" },
  { value: "viner", label: "Viner" },
  { value: "quota", label: "Quota" },
  { value: "subsidy", label: "Subsidy" },
  { value: "ntb", label: "Non-tariff" },
];

function toNumber(raw: string | undefined): number | undefined {
  const t = (raw ?? "").trim();
  if (!t) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parameters sent to the handler for the chosen mode. Blank fields are omitted so the server names
 * them as missing. Tariff is the server default, so its request omits the mode.
 */
export function buildTpclParams(d: TpclDraft): Record<string, number | string> {
  const mode: TpclMode = d.mode ?? "tariff";
  const out: Record<string, number | string> = {};
  for (const spec of MODE_FIELDS[mode]) {
    if (spec.text) {
      const code = (d[spec.field] ?? "").trim().toUpperCase();
      if (code) out[spec.param] = code;
      continue;
    }
    const n = toNumber(d[spec.field]);
    if (n !== undefined) out[spec.param] = n;
  }
  if (mode !== "tariff") out.mode = mode;
  return out;
}

/** Labels of blank or non-numeric fields in the chosen mode, for the form error. */
function fieldProblem(d: TpclDraft): string | null {
  const mode: TpclMode = d.mode ?? "tariff";
  for (const spec of MODE_FIELDS[mode]) {
    if (spec.text) continue;
    const raw = d[spec.field] ?? "";
    if (raw.trim() && toNumber(raw) === undefined) {
      return `${spec.label.replace(/ \(.*\)$/, "")} must be a number.`;
    }
  }
  return null;
}

const usd = (v: number | null | undefined) =>
  typeof v === "number" && Number.isFinite(v)
    ? v.toLocaleString("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 0,
      })
    : "—";
const pct = (v: number | null | undefined) =>
  typeof v === "number" && Number.isFinite(v)
    ? `${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}%`
    : "—";

interface Metric {
  label: string;
  value: string;
}

/** Headline numbers for a non-tariff mode. A null payload value renders as an em dash. */
function metricsFor(mode: TpclMode, p: TpclPayload): Metric[] {
  switch (mode) {
    case "trade_gdp":
      return [
        {
          label:
            p.source === "data" && p.year != null
              ? `Trade to GDP, World Bank ${p.year}`
              : "Trade to GDP",
          value: pct(p.trade_to_gdp_pct),
        },
      ];
    case "viner":
      return [
        { label: "Switch to member", value: p.switch_to_member == null ? "—" : p.switch_to_member ? "Yes" : "No" },
        { label: "Diversion cost", value: usd(p.diversion_cost_usd) },
        { label: "Resource saving", value: usd(p.resource_saving_usd) },
        { label: "Tariff revenue change", value: usd(p.tariff_revenue_change_usd) },
        { label: "Trade creation gain", value: usd(p.trade_creation_gain_usd) },
        { label: "Net welfare", value: usd(p.net_welfare_usd) },
      ];
    case "quota":
      return [
        { label: "Imports after quota", value: usd(p.imports_after_usd) },
        { label: "Price rise", value: pct(p.price_rise_pct) },
        { label: "Tariff equivalent", value: pct(p.tariff_equivalent_pct) },
        { label: "Quota rent", value: usd(p.quota_rent_usd) },
      ];
    case "subsidy":
      return [
        { label: "Output after subsidy", value: usd(p.output_after_usd) },
        { label: "Output change", value: usd(p.output_change_usd) },
        { label: "Fiscal cost", value: usd(p.fiscal_cost_usd) },
        { label: "Deadweight loss", value: usd(p.deadweight_loss_usd) },
      ];
    case "ntb":
      return [
        { label: "Ad valorem equivalent", value: pct(p.ave_pct) },
        { label: "Import change", value: pct(p.scenario?.import_change_pct) },
        { label: "Revenue equivalent", value: usd(p.scenario?.tariff_revenue_usd) },
        { label: "Deadweight loss", value: usd(p.scenario?.deadweight_loss_usd) },
      ];
    default:
      return [];
  }
}

export function TPCLPane({ code }: FunctionPaneProps) {
  const [mode, setMode] = useState<TpclMode>("tariff");
  const [draft, setDraft] = useState<TpclDraft>({ mode: "tariff" });
  const [applied, setApplied] = useState<TpclDraft>({ mode: "tariff" });
  const [formError, setFormError] = useState<string | null>(null);
  const { state, data, error } = useFunction<TpclPayload>({
    code,
    params: buildTpclParams(applied),
    autoRefreshMs: false,
  });
  // A result belongs to the calculator that produced it. After the user switches calculator, the
  // old result is hidden until Calculate runs again, so no numbers of one mode sit under another.
  const latest = data?.data;
  // A payload without a mode field is a tariff result (the original contract).
  const payload = latest && (latest.mode ?? "tariff") === mode ? latest : undefined;
  const shownMode: TpclMode = mode;
  const ok = payload?.status === "ok";
  const tariffOk = ok && shownMode === "tariff" && payload?.scenario && payload.removal;

  const setField = (field: FieldKey, value: string) => setDraft({ ...draft, mode, [field]: value });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problem = fieldProblem({ ...draft, mode });
    if (problem) {
      setFormError(problem);
      return;
    }
    setFormError(null);
    setApplied({ ...draft, mode });
  };

  const gridColumns: DataGridColumn<TpclGridRow>[] = (
    payload?.grid_axes?.elasticity ?? []
  ).map((en) => ({
    key: `e${en}`,
    header: `Elasticity ${en}`,
    align: "right",
    render: (row: TpclGridRow) =>
      usd(row.cells.find((c) => c.elasticity === en)?.deadweight_loss_usd),
  }));
  gridColumns.unshift({
    key: "tariff",
    header: "Tariff",
    align: "right",
    render: (row: TpclGridRow) => pct(row.tariff_pct),
  });

  const metrics = ok && shownMode !== "tariff" && payload ? metricsFor(shownMode, payload) : [];

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Trade Policy Calculator"
          subtitle={
            shownMode === "trade_gdp"
              ? "Your inputs, your assumptions · World Bank trade share on request · formulas shown"
              : "Your inputs, your assumptions · no market data is fetched · formulas shown"
          }
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={payload?.status ?? null} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div className="vsl-controls">
            <SegmentedControl
              label="CALCULATOR"
              value={mode}
              options={TPCL_MODE_OPTIONS}
              onChange={(v) => {
                setMode(v);
                setFormError(null);
              }}
            />
          </div>
          <form className="vsl-filters" onSubmit={submit} aria-label="Calculator inputs">
            {MODE_FIELDS[mode].map((spec) => (
              <label className="vsl-field" key={`${mode}-${spec.field}`}>
                <span>{spec.label}</span>
                <input
                  inputMode={spec.text ? "text" : "decimal"}
                  value={draft[spec.field] ?? ""}
                  onChange={(e) => setField(spec.field, e.target.value)}
                  aria-label={spec.aria ?? spec.label}
                  placeholder={spec.placeholder}
                />
              </label>
            ))}
            <button type="submit" className="btn">
              {shownMode === "trade_gdp" && (draft.country ?? "").trim()
                ? "Fetch trade share"
                : "Calculate"}
            </button>
          </form>
          {formError && (
            <div className="vsl-notice vsl-notice--warn" role="alert">
              {formError}
            </div>
          )}
          {error && (
            <div className="vsl-notice vsl-notice--warn" role="alert">
              Request failed: {error.message}
            </div>
          )}
          {ok && payload?.reason && (
            <div className="vsl-notice vsl-notice--warn" role="status">
              {payload.reason}
            </div>
          )}
          {payload && payload.status !== "ok" && (
            <div
              className={`vsl-notice ${payload.status === "needs_input" ? "vsl-notice--muted" : "vsl-notice--warn"}`}
              role="status"
            >
              {payload.reason ?? "Enter the inputs to calculate."}
            </div>
          )}

          {tariffOk && payload.scenario && payload.removal && (
            <>
              <div className="vsl-kpis" aria-label="Tariff results">
                <StatCard label="Tariff revenue" value={usd(payload.scenario.tariff_revenue_usd)} />
                <StatCard label="Deadweight loss" value={usd(payload.scenario.deadweight_loss_usd)} />
                <StatCard label="Import change" value={pct(payload.scenario.import_change_pct)} />
                <StatCard label="Domestic price rise" value={pct(payload.scenario.domestic_price_rise_pct)} />
                <StatCard
                  label="Removal efficiency gain"
                  value={usd(payload.barrier_removal_efficiency_gain_usd)}
                />
              </div>
              {payload.scenario.clamped && (
                <div className="vsl-notice vsl-notice--warn" role="note">
                  The import response reached 100 percent, so post-tariff imports are
                  floored at zero.
                </div>
              )}
              <h4 className="vsl-section">Deadweight loss by tariff and elasticity</h4>
              <DataGrid
                columns={gridColumns}
                rows={payload.grid ?? []}
                rowKey={(r) => String(r.tariff_pct)}
                density="compact"
                ariaLabel="Sensitivity grid"
              />
            </>
          )}

          {metrics.length > 0 && (
            <div className="vsl-kpis" aria-label="Calculator results">
              {metrics.map((m) => (
                <StatCard key={m.label} label={m.label} value={m.value} />
              ))}
            </div>
          )}

          {ok && payload && (
            <>
              {(payload.inputs ?? []).length > 0 && (
                <>
                  <h4 className="vsl-section">Inputs and their source</h4>
                  <table className="vsl-inputs" aria-label="Inputs">
                    <tbody>
                      {(payload.inputs ?? []).map((i) => (
                        <tr key={i.key}>
                          <td>{i.key}</td>
                          <td className="u-num">
                            {typeof i.value === "number" && Number.isFinite(i.value)
                              ? i.value.toLocaleString("en-US")
                              : "—"}
                          </td>
                          <td>
                            {i.source === "data"
                              ? `World Bank${i.year != null ? `, ${i.year}` : ""}`
                              : i.source === "user"
                                ? "your input"
                                : i.source === "assumption"
                                  ? "assumption"
                                  : "not set"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
              {(payload.formulas ?? []).length > 0 && (
                <>
                  <h4 className="vsl-section">Formulas</h4>
                  <ol className="vsl-formulas">
                    {(payload.formulas ?? []).map((f) => (
                      <li key={f}>{f}</li>
                    ))}
                  </ol>
                </>
              )}
              {(payload.notes ?? []).length > 0 && (
                <ul className="vsl-formulas" aria-label="Notes">
                  {(payload.notes ?? []).map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection
            label="source"
            value={
              shownMode === "trade_gdp" && payload?.source === "data"
                ? `World Bank NE.TRD.GNFS.ZS, ${payload.year ?? "latest year"}`
                : "your inputs (no market data)"
            }
          />
          <StatusSection
            label="model"
            value={
              shownMode === "tariff"
                ? "small-country partial equilibrium"
                : TPCL_MODE_OPTIONS.find((o) => o.value === shownMode)?.label ?? "—"
            }
          />
          <StatusSection
            label="as of"
            value={payload?.as_of_fetch ? formatAsOf(payload.as_of_fetch) : "—"}
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default TPCLPane;
