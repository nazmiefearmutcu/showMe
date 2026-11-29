/**
 * SURFCMP: VaR grid for PVAR. Confidence by horizon for one method at a time
 * (parametric, historical or Cornish-Fisher), from the backend's real grid. Cells the
 * history cannot support arrive as null and stay gaps. The exceedance back-test lists
 * the realised breaches against the count expected at each confidence.
 */
import { useState } from "react";
import { Heatmap, Segmented, formatPct } from "@/viz";
import type { SegmentedOption } from "@/viz";

interface VarGridRow {
  method?: unknown;
  confidence?: unknown;
  horizon_days?: unknown;
  var_pct?: unknown;
}

interface Backtest {
  confidence?: unknown;
  status?: unknown;
  tested_days?: unknown;
  exceedances?: unknown;
  expected_exceedances?: unknown;
}

export interface VarGridPayload {
  [key: string]: unknown;
  var_grid?: unknown;
  grid_methods?: unknown;
  grid_confidences?: unknown;
  grid_horizons?: unknown;
  backtests?: unknown;
  sample_warning?: unknown;
  as_of?: unknown;
  observations?: unknown;
}

type GridMethod = "parametric" | "historical" | "cornish_fisher";

const METHOD_OPTIONS: SegmentedOption<GridMethod>[] = [
  { id: "parametric", label: "Parametric" },
  { id: "historical", label: "Historical" },
  { id: "cornish_fisher", label: "Cornish-Fisher" },
];

const SOURCE = "yfinance daily returns (live history)";

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numberList(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((v): v is number => typeof v === "number")
    : [];
}

function gridRows(value: unknown): VarGridRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is VarGridRow => typeof row === "object" && row !== null);
}

function horizonLabel(days: number): string {
  return days === 1 ? "1d" : `${days}d`;
}

export function VarGridPanel({ payload }: { payload: VarGridPayload | undefined }) {
  const [method, setMethod] = useState<GridMethod>("historical");
  if (!payload) return null;
  const rows = gridRows(payload.var_grid);
  const confidences = numberList(payload.grid_confidences);
  const horizons = numberList(payload.grid_horizons);
  if (rows.length === 0 || confidences.length === 0 || horizons.length === 0) return null;

  const asOf = typeof payload.as_of === "string" ? payload.as_of : undefined;
  const warning =
    typeof payload.sample_warning === "string" ? payload.sample_warning : null;

  const values = confidences.map((confidence) =>
    horizons.map((horizon) => {
      const hit = rows.find(
        (row) =>
          row.method === method &&
          finiteOrNull(row.confidence) === confidence &&
          finiteOrNull(row.horizon_days) === horizon,
      );
      return finiteOrNull(hit?.var_pct);
    }),
  );

  const backtests = Array.isArray(payload.backtests)
    ? (payload.backtests as Backtest[])
    : [];

  return (
    <section className="portfolio-var-grid" aria-label="VaR grid">
      <div className="u-flex u-gap-8">
        <Segmented<GridMethod>
          options={METHOD_OPTIONS}
          value={method}
          onChange={setMethod}
          ariaLabel="VaR method"
        />
      </div>
      {warning ? (
        <p
          role="status"
          className="portfolio-analytics-muted"
          data-testid="var-sample-warning"
        >
          {warning}
        </p>
      ) : null}
      <Heatmap
        title="VaR by confidence and horizon"
        subtitle="Loss as a share of portfolio notional. Blank cells need more history than the sample has."
        rows={confidences.map((c) => formatPct(c, 0, false))}
        cols={horizons.map(horizonLabel)}
        values={values}
        scale="sequential"
        valueFormat={{ multiplier: 100, suffix: "%", decimals: 2 }}
        height={200}
        source={SOURCE}
        asOf={asOf}
        exportName="pvar-var-grid"
      />
      {backtests.length > 0 ? (
        <div className="portfolio-var-backtest">
          <h4>One-day exceedance back-test</h4>
          <ul>
            {backtests.map((bt, index) => {
              const confidence = finiteOrNull(bt.confidence);
              const label = confidence == null ? "n/a" : formatPct(confidence, 0, false);
              if (bt.status !== "ok") {
                return <li key={index}>{label}: not enough history for a rolling test</li>;
              }
              const exceed = finiteOrNull(bt.exceedances);
              const expected = finiteOrNull(bt.expected_exceedances);
              const tested = finiteOrNull(bt.tested_days);
              return (
                <li key={index}>
                  {label}: {exceed ?? "n/a"} breaches in {tested ?? "n/a"} days (expected{" "}
                  {expected == null ? "n/a" : expected.toFixed(1)})
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
