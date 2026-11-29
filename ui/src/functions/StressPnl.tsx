/**
 * SURFCMP: scenario P&L chart for STRS compare results. One bar per scenario, sorted
 * worst first (as the backend sends it), sign-coloured. Scenarios whose P&L the engine
 * could not compute are gaps (null), never zero.
 */
import { BarChart } from "@/viz";

export interface StressComparison {
  key?: unknown;
  name?: unknown;
  total_pnl?: unknown;
  total_return_pct?: unknown;
  unpriced_positions?: unknown;
}

export interface StressPnlPayload {
  [key: string]: unknown;
  comparisons?: unknown;
  as_of?: unknown;
}

const SOURCE = "Hand-set scenario shocks applied to current positions";

function comparisonRows(value: unknown): StressComparison[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is StressComparison => typeof row === "object" && row !== null,
  );
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function StressPnlPanel({ payload }: { payload: StressPnlPayload | undefined }) {
  if (!payload) return null;
  const rows = comparisonRows(payload.comparisons);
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
            : "Dollar change in portfolio value per scenario, worst first"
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
    </section>
  );
}
