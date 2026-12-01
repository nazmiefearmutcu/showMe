/**
 * Covered-call panel for the OSA pane. The user enters the stock price, strike,
 * premium and days to expiry; the figures are arithmetic on those inputs. The
 * stock price defaults to the chain spot when the provider gave one, and the
 * premium is never filled from a model.
 */
import { useId, useState, type CSSProperties } from "react";
import { coveredCall, type CoveredCallInput } from "./OSA-covered-call-math";

export interface CoveredCallPanelProps {
  /** Underlying spot from the option chain, or null when none came back. */
  spot: number | null;
  /** Source and as-of text shown under the panel title. */
  sourceNote: string;
}

type Field = "stock" | "strike" | "premium" | "days";

function parseField(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

const pct = (v: number): string => `${v.toFixed(2)}%`;
const money = (v: number): string => v.toFixed(2);

export function CoveredCallPanel({ spot, sourceNote }: CoveredCallPanelProps) {
  const baseId = useId();
  const [draft, setDraft] = useState<Record<Field, string>>({
    stock: "",
    strike: "",
    premium: "",
    days: "30",
  });
  // The stock field follows the chain spot until the user types into it, so a spot
  // that arrives after mount (the chain loads asynchronously) still fills the field.
  const [stockTouched, setStockTouched] = useState(false);
  const shown: Record<Field, string> = {
    ...draft,
    stock: !stockTouched && spot != null ? spot.toFixed(2) : draft.stock,
  };

  const input: CoveredCallInput = {
    stock: parseField(shown.stock),
    strike: parseField(shown.strike),
    premium: parseField(shown.premium),
    days: parseField(shown.days),
  };
  const outcome = coveredCall(input);

  const labels: Record<Field, string> = {
    stock: "Stock price paid",
    strike: "Call strike",
    premium: "Premium per share",
    days: "Days to expiry",
  };

  return (
    <section
      aria-label="Covered call analysis"
      data-testid="osa-covered-call"
      style={wrapStyle}
    >
      <header style={headStyle}>
        <span style={titleStyle}>Covered call · stock long, one call short per share</span>
        <span style={noteStyle}>{sourceNote}</span>
      </header>
      <div style={fieldsStyle} role="group" aria-label="Covered call inputs">
        {(Object.keys(labels) as Field[]).map((f) => (
          <label key={f} style={fieldStyle} htmlFor={`${baseId}-${f}`}>
            <span style={fieldLabelStyle}>{labels[f]}</span>
            <input
              id={`${baseId}-${f}`}
              type="number"
              inputMode="decimal"
              step="any"
              min={0}
              value={shown[f]}
              onChange={(e) => {
                if (f === "stock") setStockTouched(true);
                const next = e.target.value;
                setDraft((d) => ({ ...d, [f]: next }));
              }}
              style={inputStyle}
            />
          </label>
        ))}
      </div>
      {outcome.result == null ? (
        <p data-testid="osa-covered-call-gap" style={gapStyle}>
          {outcome.reason}
        </p>
      ) : (
        <>
          <dl style={statsStyle} data-testid="osa-covered-call-stats">
            <div>
              <dt style={dtStyle}>Premium yield</dt>
              <dd style={ddStyle}>{pct(outcome.result.premiumYieldPct)}</dd>
            </div>
            <div>
              <dt style={dtStyle}>Annualised yield</dt>
              <dd style={ddStyle}>{pct(outcome.result.annualisedYieldPct)}</dd>
            </div>
            <div>
              <dt style={dtStyle}>Breakeven at expiry</dt>
              <dd style={ddStyle}>{money(outcome.result.breakeven)}</dd>
            </div>
            <div>
              <dt style={dtStyle}>Return if called away</dt>
              <dd style={ddStyle}>{pct(outcome.result.calledAwayReturnPct)}</dd>
            </div>
            <div>
              <dt style={dtStyle}>Annualised if called away</dt>
              <dd style={ddStyle}>{pct(outcome.result.annualisedCalledAwayReturnPct)}</dd>
            </div>
            <div>
              <dt style={dtStyle}>Downside cushion</dt>
              <dd style={ddStyle}>{pct(outcome.result.downsideCushionPct)}</dd>
            </div>
          </dl>
          <table style={tableStyle}>
            <caption style={captionStyle}>
              P&amp;L at expiry per share (premium included)
            </caption>
            <thead>
              <tr>
                <th scope="col" style={thStyle}>
                  Move
                </th>
                <th scope="col" style={thNumStyle}>
                  Stock at expiry
                </th>
                <th scope="col" style={thNumStyle}>
                  P&amp;L per share
                </th>
                <th scope="col" style={thNumStyle}>
                  Return
                </th>
              </tr>
            </thead>
            <tbody>
              {outcome.result.payoff.map((row) => (
                <tr key={row.price}>
                  <td style={tdNumStyle}>{`${(row.move * 100).toFixed(0)}%`}</td>
                  <td style={tdNumStyle}>{money(row.price)}</td>
                  <td style={tdNumStyle}>{money(row.pnlPerShare)}</td>
                  <td style={tdNumStyle}>{pct(row.returnPct)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

const wrapStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 10,
  padding: "12px 0",
};
const headStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
  alignItems: "baseline",
};
const titleStyle: CSSProperties = { fontWeight: 600, color: "var(--text-primary)" };
const noteStyle: CSSProperties = { fontSize: 12, color: "var(--text-mute)" };
const fieldsStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 12 };
const fieldStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: 12,
};
const fieldLabelStyle: CSSProperties = { color: "var(--text-mute)" };
const inputStyle: CSSProperties = {
  width: 120,
  padding: "4px 6px",
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};
const gapStyle: CSSProperties = { margin: 0, fontSize: 12, color: "var(--text-mute)" };
const statsStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))",
  gap: 10,
  margin: 0,
};
const dtStyle: CSSProperties = { fontSize: 11, color: "var(--text-mute)" };
const ddStyle: CSSProperties = {
  margin: 0,
  fontSize: 16,
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
  color: "var(--text-primary)",
};
const tableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 12,
  fontVariantNumeric: "tabular-nums",
};
const captionStyle: CSSProperties = {
  textAlign: "left",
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
};
const tdNumStyle: CSSProperties = { ...tdStyle, textAlign: "right" };
