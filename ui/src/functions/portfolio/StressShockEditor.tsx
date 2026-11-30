/**
 * STRS custom shock vector editor (surface-stress-pnl).
 *
 * The user types one shock per factor row: an asset class, a GICS-style sector or a
 * symbol, with a percent move. The pane sends the vector as fractions (percent / 100)
 * to the STRS engine custom action. A blank percent is not sent (it is never read as
 * 0%). A malformed row is named in the alert and the STRS pane does not run the custom
 * vector until every row is valid (see PortfolioAnalytics: shockBlocked). Nothing here
 * invents a shock.
 */
import { useId } from "react";

export type ShockKind = "asset_class" | "sector" | "symbol";

export interface ShockRow {
  id: string;
  kind: ShockKind;
  key: string;
  percent: string;
}

export interface StressShockDraft {
  name: string;
  horizonDays: string;
  rows: ShockRow[];
}

export interface StressShockPayload {
  asset_class_shocks: Record<string, number>;
  sector_shocks: Record<string, number>;
  symbol_shocks: Record<string, number>;
  name?: string;
  horizon_days?: number;
}

export interface StressShockBuild {
  payload: StressShockPayload;
  issues: string[];
  sentRows: number;
}

export const ASSET_CLASS_KEYS = [
  "EQUITY",
  "ETF",
  "FUND",
  "BOND",
  "REIT",
  "CRYPTO",
  "COMMODITY",
  "FX",
  "DERIVATIVE",
] as const;

export const SECTOR_KEYS = [
  "Energy",
  "Materials",
  "Industrials",
  "Consumer Discretionary",
  "Consumer Staples",
  "Health Care",
  "Financials",
  "Information Technology",
  "Communication Services",
  "Utilities",
  "Real Estate",
] as const;

export const HORIZON_MIN = 1;
export const HORIZON_MAX = 60;
const PERCENT_MIN = -100;
const PERCENT_MAX = 1000;

const KIND_LABEL: Record<ShockKind, string> = {
  asset_class: "Asset class",
  sector: "Sector",
  symbol: "Symbol",
};

let rowCounter = 0;
export function newShockRow(
  kind: ShockKind = "asset_class",
  key = "",
  percent = "",
): ShockRow {
  rowCounter += 1;
  return { id: `shock-${rowCounter}`, kind, key, percent };
}

export function emptyShockDraft(): StressShockDraft {
  return { name: "", horizonDays: "", rows: [newShockRow()] };
}

/** Parses a typed percent. Blank and non-numeric text return null (never 0). */
export function parseShockPercent(text: string): number | null {
  const trimmed = text.trim().replace(",", ".");
  if (!trimmed) return null;
  if (!/^[-+]?\d*\.?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/**
 * Builds the shock vector. Rows with a blank percent are skipped (the user has not set
 * them); rows with a bad percent, a missing key, an out-of-range value or a duplicate
 * key are reported in `issues` and not sent.
 */
export function buildStressShockPayload(draft: StressShockDraft): StressShockBuild {
  const issues: string[] = [];
  const payload: StressShockPayload = {
    asset_class_shocks: {},
    sector_shocks: {},
    symbol_shocks: {},
  };
  let sentRows = 0;
  draft.rows.forEach((row, index) => {
    if (row.percent.trim() === "") return;
    const label = `Row ${index + 1}`;
    let key = row.kind === "sector" ? row.key.trim() : row.key.trim().toUpperCase();
    if (!key) {
      issues.push(`${label}: choose a ${KIND_LABEL[row.kind].toLowerCase()} name.`);
      return;
    }
    if (row.kind === "sector") {
      // The engine matches sectors by these exact GICS-style names. Any other spelling
      // would never apply, so it is named here instead of being sent.
      const canonical = SECTOR_KEYS.find((name) => name.toLowerCase() === key.toLowerCase());
      if (!canonical) {
        issues.push(`${label}: "${key}" is not a sector name. Pick one from the list.`);
        return;
      }
      key = canonical;
    }
    const percent = parseShockPercent(row.percent);
    if (percent === null) {
      issues.push(`${label}: "${row.percent.trim()}" is not a number.`);
      return;
    }
    if (percent < PERCENT_MIN || percent > PERCENT_MAX) {
      issues.push(`${label}: ${percent}% is outside ${PERCENT_MIN}% to ${PERCENT_MAX}%.`);
      return;
    }
    const bucket =
      row.kind === "asset_class"
        ? payload.asset_class_shocks
        : row.kind === "sector"
          ? payload.sector_shocks
          : payload.symbol_shocks;
    if (Object.prototype.hasOwnProperty.call(bucket, key)) {
      issues.push(`${label}: ${key} is already set in an earlier row. Remove one of them to run.`);
      return;
    }
    bucket[key] = percent / 100;
    sentRows += 1;
  });

  const name = draft.name.trim();
  if (name) payload.name = name;
  const horizonText = draft.horizonDays.trim();
  if (horizonText) {
    const horizon = Number(horizonText);
    if (Number.isInteger(horizon) && horizon >= HORIZON_MIN && horizon <= HORIZON_MAX) {
      payload.horizon_days = horizon;
    } else {
      issues.push(
        `Horizon must be a whole number of days from ${HORIZON_MIN} to ${HORIZON_MAX}.`,
      );
    }
  }
  return { payload, issues, sentRows };
}

/** The action=custom params for the STRS pane: fractions, with only the set fields. */
export function strsCustomParams(draft: StressShockDraft): Record<string, unknown> {
  const { payload } = buildStressShockPayload(draft);
  const out: Record<string, unknown> = {
    asset_class_shocks: payload.asset_class_shocks,
    sector_shocks: payload.sector_shocks,
    symbol_shocks: payload.symbol_shocks,
  };
  if (payload.name) out.name = payload.name;
  if (payload.horizon_days !== undefined) out.horizon_days = payload.horizon_days;
  return out;
}

interface EditorProps {
  draft: StressShockDraft;
  onChange: (next: StressShockDraft) => void;
}

export function StressShockEditor({ draft, onChange }: EditorProps) {
  const baseId = useId();
  const { issues, sentRows } = buildStressShockPayload(draft);

  const updateRow = (id: string, patch: Partial<ShockRow>) =>
    onChange({
      ...draft,
      rows: draft.rows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    });
  const addRow = () => onChange({ ...draft, rows: [...draft.rows, newShockRow()] });
  const removeRow = (id: string) => {
    const remaining = draft.rows.filter((row) => row.id !== id);
    onChange({ ...draft, rows: remaining.length ? remaining : [newShockRow()] });
  };

  return (
    <fieldset className="stress-shock-editor" aria-describedby={`${baseId}-help`}>
      <legend>Shock vector</legend>
      <p id={`${baseId}-help`} className="stress-shock-editor__help">
        Percent move per factor. Blank rows are not sent. {sentRows} shock(s) will be
        applied.
      </p>
      <table className="stress-shock-editor__table">
        <thead>
          <tr>
            <th scope="col">Type</th>
            <th scope="col">Factor</th>
            <th scope="col" className="stress-shock-editor__num">
              Shock %
            </th>
            <th scope="col">
              <span className="visually-hidden">Remove</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {draft.rows.map((row, index) => {
            const listId = `${baseId}-${row.kind}`;
            return (
              <tr key={row.id}>
                <td>
                  <select
                    aria-label={`Row ${index + 1} type`}
                    value={row.kind}
                    onChange={(event) =>
                      updateRow(row.id, { kind: event.target.value as ShockKind, key: "" })
                    }
                  >
                    {(Object.keys(KIND_LABEL) as ShockKind[]).map((kind) => (
                      <option key={kind} value={kind}>
                        {KIND_LABEL[kind]}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input
                    aria-label={`Row ${index + 1} ${KIND_LABEL[row.kind].toLowerCase()}`}
                    list={row.kind === "symbol" ? undefined : listId}
                    placeholder={row.kind === "symbol" ? "AAPL" : ""}
                    value={row.key}
                    onChange={(event) => updateRow(row.id, { key: event.target.value })}
                  />
                  {row.kind === "asset_class" ? (
                    <datalist id={listId}>
                      {ASSET_CLASS_KEYS.map((key) => (
                        <option key={key} value={key} />
                      ))}
                    </datalist>
                  ) : row.kind === "sector" ? (
                    <datalist id={listId}>
                      {SECTOR_KEYS.map((key) => (
                        <option key={key} value={key} />
                      ))}
                    </datalist>
                  ) : null}
                </td>
                <td className="stress-shock-editor__num">
                  <input
                    aria-label={`Row ${index + 1} shock percent`}
                    inputMode="decimal"
                    className="stress-shock-editor__percent"
                    placeholder="-20"
                    value={row.percent}
                    onChange={(event) => updateRow(row.id, { percent: event.target.value })}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className="stress-shock-editor__remove"
                    aria-label={`Remove row ${index + 1}`}
                    onClick={() => removeRow(row.id)}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="stress-shock-editor__foot">
        <button type="button" onClick={addRow}>
          Add shock
        </button>
        <label className="stress-shock-editor__field">
          Horizon (days)
          <input
            inputMode="numeric"
            aria-label="Horizon in days"
            placeholder="30"
            value={draft.horizonDays}
            onChange={(event) => onChange({ ...draft, horizonDays: event.target.value })}
          />
        </label>
        <label className="stress-shock-editor__field">
          Name
          <input
            aria-label="Scenario name"
            placeholder="custom"
            value={draft.name}
            onChange={(event) => onChange({ ...draft, name: event.target.value })}
          />
        </label>
      </div>
      {issues.length ? (
        <ul className="stress-shock-editor__issues" role="alert">
          {issues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      ) : null}
    </fieldset>
  );
}

/**
 * Echo of the scenario the engine executed (name, horizon, P&L, unshocked count). Only a
 * custom run carries `scenario` and `horizon_days`; a compare run shows nothing here.
 */
export function StressExecutedEcho({ payload }: { payload: unknown }) {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as {
    scenario?: unknown;
    horizon_days?: unknown;
    total_pnl?: unknown;
    unpriced_positions?: unknown;
  };
  if (typeof p.scenario !== "string" || typeof p.horizon_days !== "number") return null;
  const pnl =
    typeof p.total_pnl === "number" && Number.isFinite(p.total_pnl) ? p.total_pnl : null;
  const unpriced = typeof p.unpriced_positions === "number" ? p.unpriced_positions : 0;
  return (
    <p className="stress-shock-echo" data-testid="strs-executed-echo">
      {`Executed: ${p.scenario}, ${p.horizon_days}-day horizon, P&L ${
        pnl === null
          ? "unavailable"
          : pnl.toLocaleString(undefined, { maximumFractionDigits: 0 })
      }${unpriced > 0 ? `, ${unpriced} position(s) unshocked` : ""}.`}
    </p>
  );
}
