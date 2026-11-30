/**
 * SURFCMP: scenario P&L chart for STRS compare results. One bar per scenario, sorted
 * worst first (as the backend sends it), sign-coloured. Scenarios whose P&L the engine
 * could not compute are gaps (null), never zero.
 *
 * The shock table beside the chart states the hand-set shock each scenario applies per
 * asset class, its horizon and its period or rationale, so the assumption is visible.
 */
import { BarChart } from "@/viz";
import "./StressPnl.css";

export interface StressComparison {
  key?: unknown;
  name?: unknown;
  total_pnl?: unknown;
  total_return_pct?: unknown;
  unpriced_positions?: unknown;
  horizon_days?: unknown;
  source?: unknown;
  shocks?: unknown;
}

export interface StressPnlPayload {
  [key: string]: unknown;
  comparisons?: unknown;
  as_of?: unknown;
}

const SOURCE = "Hand-set scenario shocks applied to current positions";
const EM_DASH = "—";

/** Asset-class buckets shown in the shock table, in display order. */
const SHOCK_BUCKETS: Array<{ key: string; label: string }> = [
  { key: "EQUITY", label: "Equity" },
  { key: "ETF", label: "ETF" },
  { key: "FUND", label: "Fund" },
  { key: "BOND", label: "Bond" },
  { key: "CRYPTO", label: "Crypto" },
  { key: "COMMODITY", label: "Commodity" },
  { key: "FX", label: "FX" },
  { key: "DERIVATIVE", label: "Derivative" },
];

function comparisonRows(value: unknown): StressComparison[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is StressComparison => typeof row === "object" && row !== null,
  );
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Signed percent for a hand-set shock, or an em dash when the bucket has no row. */
export function formatShock(value: number | null): string {
  if (value === null) return EM_DASH;
  // One decimal place: a hand-set 12.5% must not read as 13%, and a tiny negative must not
  // read as "-0%".
  const pct = Math.round(value * 1000) / 10;
  if (pct === 0) return "0%";
  const text = Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
  return `${pct > 0 ? "+" : ""}${text}%`;
}

function shockValue(shocks: unknown, bucket: string): number | null {
  if (!shocks || typeof shocks !== "object") return null;
  const table = (shocks as { asset_class?: unknown }).asset_class;
  if (!table || typeof table !== "object") return null;
  return finiteOrNull((table as Record<string, unknown>)[bucket]);
}

/**
 * The hand-set shocks each scenario applies, beside the P&L chart. Every value is the
 * decimal the engine uses; a bucket a scenario does not define reads as a dash.
 */
export function StressShockTable({ rows }: { rows: StressComparison[] }) {
  return (
    <div className="stress-shock-table-wrap">
      <table className="stress-shock-table" data-testid="stress-shock-table">
        <caption className="u-sr-only">Hand-set shocks by scenario and asset class</caption>
        <thead>
          <tr>
            <th scope="col">Scenario</th>
            <th scope="col" className="num">Horizon</th>
            {SHOCK_BUCKETS.map((bucket) => (
              <th scope="col" className="num" key={bucket.key}>
                {bucket.label}
              </th>
            ))}
            <th scope="col">Basis</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const horizon = finiteOrNull(row.horizon_days);
            return (
              <tr key={`${String(row.key ?? "scenario")}-${index}`}>
                <th scope="row">{String(row.name ?? row.key ?? "scenario")}</th>
                <td className="num">{horizon === null ? EM_DASH : `${horizon}d`}</td>
                {SHOCK_BUCKETS.map((bucket) => (
                  <td className="num" key={bucket.key}>
                    {formatShock(shockValue(row.shocks, bucket.key))}
                  </td>
                ))}
                <td className="stress-shock-source">
                  {typeof row.source === "string" && row.source.length > 0
                    ? row.source
                    : "Source not stated"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Scenarios worst first (most negative total P&L). A scenario whose P&L the engine could
 * not compute is a gap and is listed last; the sort never turns a gap into zero.
 */
export function orderScenarioRows(rows: StressComparison[]): StressComparison[] {
  return [...rows].sort((a, b) => {
    const va = finiteOrNull(a.total_pnl);
    const vb = finiteOrNull(b.total_pnl);
    if (va === null && vb === null) return 0;
    if (va === null) return 1;
    if (vb === null) return -1;
    return va - vb;
  });
}

export function StressPnlPanel({ payload }: { payload: StressPnlPayload | undefined }) {
  if (!payload) return null;
  const rows = orderScenarioRows(comparisonRows(payload.comparisons));
  if (rows.length === 0) return null;
  const asOf = typeof payload.as_of === "string" ? payload.as_of : undefined;
  const unpriced = Math.max(
    0,
    ...rows.map((row) => finiteOrNull(row.unpriced_positions) ?? 0),
  );

  return (
    <section className="portfolio-stress-pnl" aria-label="Scenario P&L">
      <BarChart
        title="Scenario P&L"
        subtitle={
          unpriced > 0
            ? `${unpriced} position(s) had no price and are not shocked; their P&L is left out`
            : "Change in portfolio value per scenario (base currency), worst first"
        }
        categories={rows.map((row) => String(row.name ?? row.key ?? "scenario"))}
        series={[
          {
            id: "pnl",
            label: "Total P&L",
            values: rows.map((row) => finiteOrNull(row.total_pnl)),
          },
        ]}
        colorBySign
        height={Math.max(160, rows.length * 26 + 60)}
        source={SOURCE}
        asOf={asOf}
        exportName="stress-scenario-pnl"
      />
      <StressShockTable rows={rows} />
    </section>
  );
}
