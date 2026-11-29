/**
 * TPCL — Trade Policy Calculator.
 *
 * Tariff cost and benefit for the inputs you set: tariff revenue, deadweight loss, the efficiency
 * gain from barrier removal and a sensitivity grid. Each input is tagged "user" or "assumption" and
 * every formula is listed next to the numbers. Elasticity has no default; a missing input is named
 * and no result is shown for it.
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
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";
import { formatAsOf } from "./vsl-model";

export interface TpclInput {
  key: string;
  value: number;
  source: "user" | "assumption";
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

export interface TpclPayload {
  status: "ok" | "needs_input" | "input_error";
  as_of_fetch?: string | null;
  reason?: string | null;
  missing?: string[];
  inputs?: TpclInput[];
  scenario?: TpclScenario;
  removal?: TpclScenario;
  barrier_removal_efficiency_gain_usd?: number;
  grid?: TpclGridRow[];
  grid_axes?: { tariff_pct: number[]; elasticity: number[] };
  formulas?: string[];
  notes?: string[];
}

interface Draft {
  importValue: string;
  tariff: string;
  elasticity: string;
  passThrough: string;
}

const EMPTY: Draft = { importValue: "", tariff: "", elasticity: "", passThrough: "" };

function toNumber(raw: string): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/** Parameters sent to the handler. Blank fields are omitted so the server names them as missing. */
export function buildTpclParams(d: Draft): Record<string, number> {
  const out: Record<string, number> = {};
  const pairs: [keyof Draft, string][] = [
    ["importValue", "import_value_usd"],
    ["tariff", "tariff_pct"],
    ["elasticity", "elasticity"],
    ["passThrough", "pass_through"],
  ];
  for (const [field, key] of pairs) {
    const n = toNumber(d[field]);
    if (n !== undefined) out[key] = n;
  }
  return out;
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

export function TPCLPane({ code }: FunctionPaneProps) {
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [applied, setApplied] = useState<Draft>(EMPTY);
  const [formError, setFormError] = useState<string | null>(null);
  const { state, data, error } = useFunction<TpclPayload>({
    code,
    params: buildTpclParams(applied),
    autoRefreshMs: false,
  });
  const payload = data?.data;
  const ok = payload?.status === "ok" && payload.scenario && payload.removal;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    for (const [label, raw] of [
      ["Import value", draft.importValue],
      ["Tariff", draft.tariff],
      ["Elasticity", draft.elasticity],
      ["Pass-through", draft.passThrough],
    ] as const) {
      if (raw.trim() && toNumber(raw) === undefined) {
        setFormError(`${label} must be a number.`);
        return;
      }
    }
    setFormError(null);
    setApplied({ ...draft });
  };

  const gridColumns: DataGridColumn<TpclGridRow>[] = (
    payload?.grid_axes?.elasticity ?? []
  ).map((e) => ({
    key: `e${e}`,
    header: `Elasticity ${e}`,
    align: "right",
    render: (row: TpclGridRow) =>
      usd(row.cells.find((c) => c.elasticity === e)?.deadweight_loss_usd),
  }));
  gridColumns.unshift({
    key: "tariff",
    header: "Tariff",
    align: "right",
    render: (row: TpclGridRow) => pct(row.tariff_pct),
  });

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Trade Policy Calculator"
          subtitle="Tariff cost and benefit from your inputs · small-country partial equilibrium · no data is fetched"
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={payload?.status ?? null} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <form className="vsl-filters" onSubmit={submit} aria-label="Tariff inputs">
            <label className="vsl-field">
              <span>Import value (USD)</span>
              <input
                inputMode="decimal"
                value={draft.importValue}
                onChange={(e) => setDraft({ ...draft, importValue: e.target.value })}
                aria-label="Import value (USD)"
                placeholder="1000000"
              />
            </label>
            <label className="vsl-field">
              <span>Tariff (%)</span>
              <input
                inputMode="decimal"
                value={draft.tariff}
                onChange={(e) => setDraft({ ...draft, tariff: e.target.value })}
                aria-label="Tariff (%)"
                placeholder="10"
              />
            </label>
            <label className="vsl-field">
              <span>Import elasticity (your assumption)</span>
              <input
                inputMode="decimal"
                value={draft.elasticity}
                onChange={(e) => setDraft({ ...draft, elasticity: e.target.value })}
                aria-label="Import demand elasticity"
                placeholder="1.5"
              />
            </label>
            <label className="vsl-field">
              <span>Pass-through 0 to 1 (blank = 1.0 assumption)</span>
              <input
                inputMode="decimal"
                value={draft.passThrough}
                onChange={(e) => setDraft({ ...draft, passThrough: e.target.value })}
                aria-label="Pass-through"
                placeholder="1.0"
              />
            </label>
            <button type="submit" className="btn">
              Calculate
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
          {payload && payload.status !== "ok" && (
            <div
              className={`vsl-notice ${payload.status === "needs_input" ? "vsl-notice--muted" : "vsl-notice--warn"}`}
              role="status"
            >
              {payload.reason ?? "Enter the inputs to calculate."}
            </div>
          )}

          {ok && payload.scenario && payload.removal && (
            <>
              <div className="vsl-kpis" aria-label="Tariff results">
                <StatCard
                  label="Tariff revenue"
                  value={usd(payload.scenario.tariff_revenue_usd)}
                />
                <StatCard
                  label="Deadweight loss"
                  value={usd(payload.scenario.deadweight_loss_usd)}
                />
                <StatCard
                  label="Import change"
                  value={pct(payload.scenario.import_change_pct)}
                />
                <StatCard
                  label="Domestic price rise"
                  value={pct(payload.scenario.domestic_price_rise_pct)}
                />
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
              <h4 className="vsl-section">Inputs and their source</h4>
              <table className="vsl-inputs" aria-label="Inputs">
                <tbody>
                  {(payload.inputs ?? []).map((i) => (
                    <tr key={i.key}>
                      <td>{i.key}</td>
                      <td className="u-num">{i.value.toLocaleString("en-US")}</td>
                      <td>{i.source === "user" ? "your input" : "assumption"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <h4 className="vsl-section">Formulas</h4>
              <ol className="vsl-formulas">
                {(payload.formulas ?? []).map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ol>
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
        </PaneBody>
        <PaneFooter>
          <StatusSection label="source" value="your inputs (no market data)" />
          <StatusSection label="model" value="small-country partial equilibrium" />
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
