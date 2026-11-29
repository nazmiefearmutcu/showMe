/**
 * Per-expiry SABR calibration summary for the IVOL pane.
 *
 * Shows what the backend fitted: status, parameters, RMSE and the largest
 * residual per expiry. A failed or under-determined fit is shown as a gap with
 * its reason, never as zeros. Values come from the provider chain only.
 */
import type { CSSProperties } from "react";
import type { SabrFit } from "./surface-grid";

const STATUS_TEXT: Record<string, string> = {
  ok: "Fitted",
  insufficient_points: "Not fitted: fewer than 4 usable strikes in the moneyness band",
  fit_failed: "Not fitted: the optimiser did not converge to a valid smile",
};

const num = (v: number | null, digits: number): string =>
  v == null ? "—" : v.toFixed(digits);

/** Largest absolute residual in vol points (x100), or null when no residuals. */
export function maxResidualVolPts(fit: SabrFit): number | null {
  if (fit.residuals.length === 0) return null;
  const worst = Math.max(...fit.residuals.map((r) => Math.abs(r.residual)));
  return worst * 100;
}

export interface SabrFitPanelProps {
  fits: SabrFit[];
  asOf: string | null;
}

export function SabrFitPanel({ fits, asOf }: SabrFitPanelProps) {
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
  return (
    <section
      aria-label="SABR fit per expiry"
      data-testid="sabr-fit-panel"
      style={wrapStyle}
    >
      <p style={noteStyle}>
        Hagan (2002) SABR, beta fixed at {fits[0]?.beta ?? 0.5}, calibrated by
        Levenberg-Marquardt on the OTM implied vols within |ln(K/F)| ≤ 0.5. {fitted} of{" "}
        {fits.length} expiries fitted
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
                Strikes
              </th>
              <th scope="col" style={thNumStyle}>
                Alpha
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
              return (
                <tr key={f.expiry}>
                  <td style={tdStyle}>{f.expiry}</td>
                  <td style={tdNumStyle}>{f.dte}</td>
                  <td style={tdNumStyle}>{f.n_points}</td>
                  <td style={tdNumStyle}>{num(f.alpha, 4)}</td>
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
    </section>
  );
}

const wrapStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  padding: "8px 0",
};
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
