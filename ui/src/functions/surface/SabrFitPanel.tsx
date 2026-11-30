/**
 * Per-expiry SABR calibration summary for the IVOL pane.
 *
 * Shows what the backend fitted: status and quality, parameters, RMSE, the largest
 * residual, and how many strikes the liquidity filter left out. A per-strike residual
 * plot (model minus provider vol, in vol points) sits under the table for one expiry
 * at a time; excluded strikes are marked on the axis with no bar. A failed,
 * under-determined or poor fit is shown as a gap with its reason, never as zeros.
 * Values come from the provider chain only.
 */
import { useMemo, useState, type CSSProperties } from "react";
import { BarChart, Segmented } from "@/viz";
import type { SabrFit } from "./surface-grid";

const STATUS_TEXT: Record<string, string> = {
  ok: "Fitted",
  poor_fit: "Poor fit: RMSE above the threshold, so the parameters are not drawn on the SABR surface",
  insufficient_points: "Not fitted: fewer than 5 usable strikes after the liquidity filter",
  fit_failed: "Not fitted: the optimiser did not converge to a valid smile",
};

const num = (v: number | null, digits: number): string =>
  v == null ? "—" : v.toFixed(digits);

/** Beta as shown in the table: the fitted value, with a marker at a bound; a dash when no fit ran. */
export function betaCell(fit: SabrFit): string {
  if (fit.beta == null) return "—";
  const text = fit.beta.toFixed(3);
  if (!fit.beta_fitted) return `${text} (fixed)`;
  return fit.beta_at_bound ? `${text} (at bound)` : text;
}

/** Largest absolute residual in vol points (x100), or null when no residuals. */
export function maxResidualVolPts(fit: SabrFit): number | null {
  if (fit.residuals.length === 0) return null;
  const worst = Math.max(...fit.residuals.map((r) => Math.abs(r.residual)));
  return worst * 100;
}

export interface ResidualPlotModel {
  categories: string[];
  values: (number | null)[];
  excluded: number;
}

/**
 * One category per strike in ascending order. A fitted strike carries its residual in
 * vol points; an excluded strike is a category with no bar (a gap, marked with a cross).
 */
export function residualPlotModel(fit: SabrFit): ResidualPlotModel {
  const points = [
    ...fit.residuals.map((r) => ({ strike: r.strike, value: r.residual * 100, excluded: false })),
    ...fit.excluded_low_oi.map((x) => ({ strike: x.strike, value: null, excluded: true })),
  ].sort((a, b) => a.strike - b.strike);
  return {
    categories: points.map((p) => (p.excluded ? `${p.strike} ×` : `${p.strike}`)),
    values: points.map((p) => p.value),
    excluded: fit.excluded_low_oi.length,
  };
}

/** Expiries that have something to plot: fitted residuals or excluded strikes. */
function plottable(fits: SabrFit[]): SabrFit[] {
  return fits.filter((f) => f.residuals.length > 0 || f.excluded_low_oi.length > 0);
}

export interface SabrFitPanelProps {
  fits: SabrFit[];
  asOf: string | null;
}

export function SabrFitPanel({ fits, asOf }: SabrFitPanelProps) {
  const choices = useMemo(() => plottable(fits), [fits]);
  const [picked, setPicked] = useState<string | null>(null);
  const selected = choices.find((f) => f.expiry === picked) ?? choices[0];

  if (fits.length === 0) {
    return (
      <div role="status" data-testid="sabr-fit-empty" style={emptyStyle}>
        <span className="u-text-secondary">
          No SABR calibration came back for this chain.
        </span>
      </div>
    );
  }
  const fitted = fits.filter((f) => f.status === "ok").length;
  const threshold = fits.find((f) => f.max_rmse != null)?.max_rmse;
  const plot = selected ? residualPlotModel(selected) : null;
  const floor = fits[0]?.min_open_interest;
  const atBound = fits.filter((f) => f.beta_at_bound === true).length;
  return (
    <section
      aria-label="SABR fit per expiry"
      data-testid="sabr-fit-panel"
      style={wrapStyle}
    >
      <p style={noteStyle}>
        Hagan (2002) SABR with beta fitted in [0, 1] alongside alpha, rho and nu, calibrated by
        Levenberg-Marquardt on the OTM implied vols within |ln(K/F)| ≤ 0.5
        {floor != null ? `, leaving out strikes with open interest below ${floor}` : ""}.
        A fit is poor when its RMSE exceeds{" "}
        {threshold != null ? `${(threshold * 100).toFixed(1)} vol points` : "the threshold"}.{" "}
        {fitted} of {fits.length} expiries fitted
        {atBound > 0 ? `, ${atBound} with beta at a bound (0 or 1), where the smile does not pin it down` : ""}
        {asOf ? ` · provider chain as of ${asOf}` : ""}. Model output, not a quote.
      </p>
      <div style={{ overflowX: "auto" }}>
        <table style={tableStyle}>
          <caption style={captionStyle}>SABR parameters and fit quality by expiry</caption>
          <thead>
            <tr>
              <th scope="col" style={thStyle}>
                Expiry
              </th>
              <th scope="col" style={thNumStyle}>
                DTE
              </th>
              <th scope="col" style={thNumStyle}>
                Strikes used
              </th>
              <th scope="col" style={thNumStyle}>
                Excluded (OI)
              </th>
              <th scope="col" style={thNumStyle}>
                Alpha
              </th>
              <th scope="col" style={thNumStyle}>
                Beta
              </th>
              <th scope="col" style={thNumStyle}>
                Rho
              </th>
              <th scope="col" style={thNumStyle}>
                Nu
              </th>
              <th scope="col" style={thNumStyle}>
                RMSE (vol pts)
              </th>
              <th scope="col" style={thNumStyle}>
                Max residual (vol pts)
              </th>
              <th scope="col" style={thStyle}>
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {fits.map((f) => {
              const rmse = f.rmse == null ? null : f.rmse * 100;
              const maxRes = maxResidualVolPts(f);
              const excluded = f.min_open_interest == null ? null : f.excluded_low_oi.length;
              return (
                <tr key={f.expiry}>
                  <td style={tdStyle}>{f.expiry}</td>
                  <td style={tdNumStyle}>{f.dte}</td>
                  <td style={tdNumStyle}>{f.n_points}</td>
                  <td style={tdNumStyle}>{excluded == null ? "—" : excluded}</td>
                  <td style={tdNumStyle}>{num(f.alpha, 4)}</td>
                  <td style={tdNumStyle} data-testid="sabr-beta">{betaCell(f)}</td>
                  <td style={tdNumStyle}>{num(f.rho, 3)}</td>
                  <td style={tdNumStyle}>{num(f.nu, 3)}</td>
                  <td style={tdNumStyle}>{num(rmse, 2)}</td>
                  <td style={tdNumStyle}>{num(maxRes, 2)}</td>
                  <td style={tdStyle}>{STATUS_TEXT[f.status] ?? "Status unknown"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {choices.length === 0 ? (
        <p style={noteStyle} data-testid="sabr-residual-none">
          No strike entered a fit or was excluded for this chain, so there are no residuals to plot.
        </p>
      ) : (
        <div style={plotWrapStyle} data-testid="sabr-residual-plot">
          {choices.length > 1 && selected && (
            <Segmented
              ariaLabel="Expiry for the residual plot"
              value={selected.expiry}
              onChange={(id) => setPicked(id)}
              options={choices.map((f) => ({ id: f.expiry, label: f.expiry }))}
            />
          )}
          {selected && plot && plot.values.some((v) => v != null) ? (
            <BarChart
              title="Residual by strike"
              subtitle={`${selected.expiry} · model minus provider IV, vol points · × = excluded for low open interest`}
              categories={plot.categories}
              series={[{ id: "residual", label: "Residual (vol pts)", values: plot.values, kind: "bar" }]}
              colorBySign
              valueFormat={{ decimals: 2 }}
              showValues="never"
              refLines={[{ value: 0 }]}
              height={200}
              asOf={asOf}
              exportName={`sabr-residuals-${selected.expiry}`}
              testId="sabr-residual-chart"
            />
          ) : (
            <p style={noteStyle}>
              Every strike for {selected?.expiry ?? "this expiry"} was excluded for low open interest,
              so there is no residual to plot.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

const wrapStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  padding: "8px 0",
};
const plotWrapStyle: CSSProperties = { display: "flex", flexDirection: "column", gap: 8 };
const noteStyle: CSSProperties = { margin: 0, fontSize: 12, color: "var(--text-mute)" };
const emptyStyle: CSSProperties = { padding: "8px 0", fontSize: 12 };
const tableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 12,
  fontVariantNumeric: "tabular-nums",
};
const captionStyle: CSSProperties = {
  textAlign: "left",
  fontSize: 12,
  color: "var(--text-mute)",
  paddingBottom: 4,
  captionSide: "top",
};
const thStyle: CSSProperties = {
  textAlign: "left",
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
  color: "var(--text-mute)",
  fontWeight: 500,
};
const thNumStyle: CSSProperties = { ...thStyle, textAlign: "right" };
const tdStyle: CSSProperties = {
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
  color: "var(--text-primary)",
};
const tdNumStyle: CSSProperties = { ...tdStyle, textAlign: "right" };
