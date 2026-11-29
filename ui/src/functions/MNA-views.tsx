/**
 * MNA-views — result panels for the M&A Toolkit. Each view takes the backend
 * `result` object for one analysis and renders stat cards, a table and, where a
 * curve or a range exists, a chart from the viz kit. Missing values render as
 * "—" or "not computed"; nothing is drawn as zero.
 */
import type { CSSProperties, ReactNode } from "react";
import { DataGrid, type DataGridColumn, StatCard } from "@/design-system";
import { BarChart, Heatmap, downloadCsv, formatPct } from "@/viz";
import { formatNumber } from "@/lib/format";
import { arr, NOT_COMPUTED, num, obj, PROCESS_LABELS, text } from "./MNA-model";

export type Cell = number | string | null;

export interface KvRow {
  item: string;
  value: Cell;
  /** How a numeric value is printed; text values print as given. */
  kind: "money" | "pct" | "x" | "num" | "eps" | "text";
  note?: string;
}

export function fmtMoney(v: number | null): string {
  return v == null ? "—" : formatNumber(v, 1);
}

export function fmtPctValue(v: number | null, decimals = 1): string {
  return v == null ? "—" : formatPct(v, decimals, false);
}

export function fmtPctSigned(v: number | null, decimals = 1): string {
  return v == null ? "—" : formatPct(v, decimals, true);
}

export function fmtX(v: number | null): string {
  return v == null ? "—" : `${v.toFixed(2)}x`;
}

export function fmtEps(v: number | null): string {
  return v == null ? "—" : v.toFixed(3);
}

export function displayCell(row: KvRow): string {
  if (row.value == null) return "—";
  if (typeof row.value === "string") return row.value;
  switch (row.kind) {
    case "pct":
      return fmtPctValue(row.value);
    case "x":
      return fmtX(row.value);
    case "eps":
      return fmtEps(row.value);
    case "num":
      return formatNumber(row.value, 2);
    case "text":
      return String(row.value);
    default:
      return fmtMoney(row.value);
  }
}

/** Save a table as CSV with the source and as-of in its provenance lines. */
export function exportTable(
  filename: string,
  header: string[],
  rows: Cell[][],
  asOf: string | null,
  source: string,
): void {
  downloadCsv(filename, header, rows, { source, asOf: asOf ?? null });
}

const statRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 8,
  minWidth: 0,
};

export function StatRow({ children }: { children: ReactNode }) {
  return <div style={statRowStyle}>{children}</div>;
}

export function Stat({
  label,
  value,
  caption,
  tone,
}: {
  label: string;
  value: string;
  caption?: string;
  tone?: "neutral" | "positive" | "negative";
}) {
  return (
    <StatCard label={label} value={value} caption={caption} tone={tone ?? "neutral"} />
  );
}

const kvColumns: DataGridColumn<KvRow>[] = [
  { key: "item", header: "Item", sortable: false },
  {
    key: "value",
    header: "Value",
    align: "right",
    numeric: true,
    render: (r) => displayCell(r),
    sortValue: (r) => (typeof r.value === "number" ? r.value : null),
  },
  { key: "note", header: "Note", sortable: false, render: (r) => r.note ?? "" },
];

/** Two-column key/value table with right-aligned tabular numbers. */
export function KvTable({ rows, label }: { rows: KvRow[]; label: string }) {
  return (
    <DataGrid<KvRow>
      columns={kvColumns}
      rows={rows}
      rowKey={(r, i) => `${r.item}-${i}`}
      density="compact"
      ariaLabel={label}
    />
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return (
    <div role="status" style={{ fontSize: 12, color: "var(--warn)" }}>
      {children}
    </div>
  );
}

export const SOURCE_USER = "your inputs (modelled)";

/* ------------------------------------------------------------------ LBO */

export function LboResult({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const returns = obj(result.returns);
  const exit = obj(result.exit);
  const schedule = arr(result.schedule);
  const sources = obj(result.sources);
  const uses = obj(result.uses);
  const sens = obj(result.sensitivity);
  const warnings = Array.isArray(result.warnings) ? (result.warnings as string[]) : [];
  const irrGrid = Array.isArray(sens.irr) ? (sens.irr as (number | null)[][]) : [];

  const su: KvRow[] = [
    ...Object.entries(sources).map(([k, v]) => ({
      item: `Source: ${k.replace(/_/g, " ")}`,
      value: num(v),
      kind: "money" as const,
    })),
    ...Object.entries(uses).map(([k, v]) => ({
      item: `Use: ${k.replace(/_/g, " ")}`,
      value: num(v),
      kind: "money" as const,
    })),
  ];

  const tranches = Object.keys(obj(schedule[0]?.debt_balances));
  const categories = schedule.map((s) => `Y${String(s.year)}`);
  const debtSeries = tranches.map((name) => ({
    id: name,
    label: name,
    values: schedule.map((s) => num(obj(s.debt_balances)[name])),
  }));

  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      {warnings.length > 0 && <Notice>{warnings.join(" · ")}</Notice>}
      <StatRow>
        <Stat
          label="Sponsor equity"
          value={fmtMoney(num(result.sponsor_equity))}
          caption="$m at close"
        />
        <Stat
          label="Exit equity"
          value={fmtMoney(num(exit.exit_equity_value))}
          caption="$m at exit"
        />
        <Stat
          label="MOIC"
          value={fmtX(num(returns.moic_x))}
          caption={`${String(returns.hold_years ?? "—")} year hold`}
        />
        <Stat
          label="IRR"
          value={fmtPctValue(num(returns.irr))}
          tone={
            num(returns.irr) != null && (num(returns.irr) as number) < 0
              ? "negative"
              : "positive"
          }
        />
      </StatRow>
      <KvTable rows={su} label="Sources and uses" />
      {categories.length > 0 && debtSeries.length > 0 && (
        <BarChart
          title="Debt by tranche"
          subtitle="Closing balances at each year end"
          categories={categories}
          series={debtSeries}
          mode="stacked"
          height={220}
          source={SOURCE_USER}
          asOf={asOf}
          exportName="mna-lbo-debt"
        />
      )}
      {irrGrid.length > 0 && (
        <Heatmap
          title="IRR sensitivity"
          subtitle="Rows: exit multiple. Columns: entry multiple. Steps of 0.5x around the inputs."
          rows={(sens.exit_multiples as number[]).map((x) => `${x.toFixed(1)}x exit`)}
          cols={(sens.entry_multiples as number[]).map((x) => `${x.toFixed(1)}x entry`)}
          values={irrGrid}
          valueFormat={{ multiplier: 100, suffix: "%", decimals: 1 }}
          height={200}
          source={SOURCE_USER}
          asOf={asOf ?? undefined}
          exportName="mna-lbo-irr"
        />
      )}
      <DataGrid<Record<string, unknown>>
        columns={[
          { key: "year", header: "Year", align: "right", numeric: true },
          {
            key: "ebitda",
            header: "EBITDA $m",
            align: "right",
            numeric: true,
            render: (r) => fmtMoney(num(r.ebitda)),
          },
          {
            key: "closing_debt",
            header: "Debt $m",
            align: "right",
            numeric: true,
            render: (r) => fmtMoney(num(r.closing_debt)),
          },
          {
            key: "closing_cash",
            header: "Cash $m",
            align: "right",
            numeric: true,
            render: (r) => fmtMoney(num(r.closing_cash)),
          },
          {
            key: "net_leverage_x",
            header: "Net leverage",
            align: "right",
            numeric: true,
            render: (r) => fmtX(num(r.net_leverage_x)),
          },
          {
            key: "interest_coverage_x",
            header: "Interest cover",
            align: "right",
            numeric: true,
            render: (r) => fmtX(num(r.interest_coverage_x)),
          },
        ]}
        rows={schedule}
        rowKey={(r) => String(r.year)}
        density="compact"
        ariaLabel="Debt schedule"
      />
    </div>
  );
}

/* ------------------------------------------------------- Accretion */

export function AccretionResult({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const shares = obj(result.shares);
  const consideration = obj(result.consideration);
  const pre = obj(result.pre_tax_effects);
  const projection = arr(result.projection);
  const acc = num(result.accretion_dilution_pct);
  const breakeven = num(result.breakeven_synergies_pre_tax);
  const rows: KvRow[] = [
    { item: "Offer price", value: num(result.offer_price), kind: "eps" },
    { item: "Equity value", value: num(result.equity_value), kind: "money" },
    { item: "Cash consideration", value: num(consideration.cash), kind: "money" },
    { item: "Stock consideration", value: num(consideration.stock), kind: "money" },
    { item: "New debt", value: num(consideration.new_debt), kind: "money" },
    {
      item: "Cash from balance sheet",
      value: num(consideration.cash_from_balance_sheet),
      kind: "money",
    },
    {
      item: "New acquirer shares",
      value: num(consideration.new_shares_issued),
      kind: "num",
      note: "m shares",
    },
    {
      item: "Pro forma shares",
      value: num(shares.pro_forma),
      kind: "num",
      note: "m shares",
    },
    {
      item: "Interest on new debt",
      value: num(pre.interest_on_new_debt),
      kind: "money",
      note: "pre-tax $m",
    },
    {
      item: "Foregone interest on cash",
      value: num(pre.foregone_interest_on_cash),
      kind: "money",
      note: "pre-tax $m",
    },
    {
      item: "Incremental D&A",
      value: num(pre.incremental_da),
      kind: "money",
      note: "pre-tax $m",
    },
    {
      item: "Synergies assumed",
      value: num(result.synergies_assumed_pre_tax),
      kind: "money",
      note: "pre-tax $m, phased",
    },
    { item: "Fees", value: num(result.fees), kind: "money" },
  ];
  const categories = projection.map((p) => `Y${String(p.year)}`);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Standalone EPS"
          value={fmtEps(num(result.standalone_eps))}
          caption="$ per share"
        />
        <Stat
          label="Pro forma EPS"
          value={fmtEps(num(result.pro_forma_eps))}
          caption="$ per share"
        />
        <Stat
          label="Accretion / dilution"
          value={fmtPctSigned(acc)}
          tone={acc == null ? "neutral" : acc >= 0 ? "positive" : "negative"}
          caption={
            result.accretive === true
              ? "accretive"
              : result.accretive === false
                ? "dilutive"
                : "—"
          }
        />
        <Stat
          label="Breakeven synergies"
          value={
            breakeven == null ? "—" : breakeven === 0 ? "none needed" : fmtMoney(breakeven)
          }
          caption={breakeven == null ? "not computed" : "pre-tax $m for EPS to break even"}
        />
      </StatRow>
      <KvTable rows={rows} label="Pro forma build-up" />
      {categories.length > 0 && (
        <BarChart
          title="Accretion by year"
          subtitle="Pro forma against standalone EPS, with the synergy ramp applied"
          categories={categories}
          series={[
            {
              id: "acc",
              label: "Accretion / dilution",
              values: projection.map((p) => num(p.accretion_dilution_pct)),
            },
          ]}
          valueFormat={{ multiplier: 100, suffix: "%", decimals: 1 }}
          height={200}
          source={SOURCE_USER}
          asOf={asOf}
          exportName="mna-accretion-projection"
        />
      )}
    </div>
  );
}

/* ----------------------------------------------------- Exchange ratio */

export function ExchangeResult({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const exchange = obj(result.exchange);
  const collar = obj(exchange.collar);
  const payoff = arr(exchange.payoff);
  const ownership = obj(result.ownership);
  const contribution = obj(result.contribution);
  const contingent = obj(result.contingent);
  const contributionRows = Object.entries(contribution).map(([metric, v]) => {
    const row = obj(v);
    return {
      metric: metric.replace(/_/g, " "),
      acquirer: num(row.acquirer_pct),
      target: num(row.target_pct),
    };
  });
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Exchange ratio"
          value={
            num(exchange.exchange_ratio_at_reference) == null
              ? "—"
              : `${(num(exchange.exchange_ratio_at_reference) as number).toFixed(4)}x`
          }
          caption="acquirer shares per target share, at reference"
        />
        <Stat
          label="Value per target share"
          value={fmtEps(num(exchange.value_per_target_share_at_reference))}
          caption="$ at the acquirer reference price"
        />
        <Stat
          label="Premium to unaffected"
          value={fmtPctSigned(num(exchange.premium_to_target_unaffected_pct))}
        />
        <Stat
          label="Collar band"
          value={
            num(collar.low_acquirer_price) == null
              ? "—"
              : `${fmtEps(num(collar.low_acquirer_price))} to ${fmtEps(num(collar.high_acquirer_price))}`
          }
          caption={
            num(collar.band_pct) == null
              ? "no collar"
              : `acquirer price, +/-${formatNumber((num(collar.band_pct) as number) * 100, 1)}%`
          }
        />
      </StatRow>
      {payoff.length > 0 && (
        <BarChart
          title="Payoff curve"
          subtitle="Value per target share across acquirer prices"
          categories={payoff.map((p) => fmtEps(num(p.acquirer_price)))}
          series={[
            {
              id: "value",
              label: "Value per target share",
              values: payoff.map((p) => num(p.value_per_target_share)),
            },
          ]}
          height={200}
          source={SOURCE_USER}
          asOf={asOf}
          exportName="mna-exchange-payoff"
        />
      )}
      {payoff.length > 0 && (
        <DataGrid<Record<string, unknown>>
          columns={[
            {
              key: "acquirer_price",
              header: "Acquirer price",
              align: "right",
              numeric: true,
              render: (r) => fmtEps(num(r.acquirer_price)),
            },
            {
              key: "exchange_ratio_effective",
              header: "Effective ratio",
              align: "right",
              numeric: true,
              render: (r) =>
                num(r.exchange_ratio_effective) == null
                  ? "—"
                  : (num(r.exchange_ratio_effective) as number).toFixed(4),
            },
            {
              key: "value_per_target_share",
              header: "Value per target share",
              align: "right",
              numeric: true,
              render: (r) => fmtEps(num(r.value_per_target_share)),
            },
          ]}
          rows={payoff}
          rowKey={(r) => String(r.acquirer_price)}
          density="compact"
          ariaLabel="Exchange ratio payoff"
        />
      )}
      {Object.keys(ownership).length > 0 && (
        <KvTable
          label="Pro forma ownership"
          rows={[
            {
              item: "New acquirer shares issued",
              value: num(ownership.new_shares_issued),
              kind: "num",
              note: "m",
            },
            {
              item: "Pro forma shares",
              value: num(ownership.pro_forma_shares),
              kind: "num",
              note: "m",
            },
            {
              item: "Acquirer holders",
              value: num(ownership.acquirer_holders_pct),
              kind: "pct",
            },
            {
              item: "Target holders",
              value: num(ownership.target_holders_pct),
              kind: "pct",
            },
          ]}
        />
      )}
      {contributionRows.length > 0 && (
        <DataGrid<{ metric: string; acquirer: number | null; target: number | null }>
          columns={[
            { key: "metric", header: "Metric" },
            {
              key: "acquirer",
              header: "Acquirer",
              align: "right",
              numeric: true,
              render: (r) => fmtPctValue(r.acquirer),
            },
            {
              key: "target",
              header: "Target",
              align: "right",
              numeric: true,
              render: (r) => fmtPctValue(r.target),
            },
          ]}
          rows={contributionRows}
          rowKey={(r) => r.metric}
          density="compact"
          ariaLabel="Contribution analysis"
        />
      )}
      {Array.isArray(contingent.tiers) && (
        <KvTable
          label="Contingent consideration"
          rows={[
            ...arr(contingent.tiers).map((t) => ({
              item: text(t.name),
              value: num(t.pv),
              kind: "num" as const,
              note: "PV $/share",
            })),
            {
              item: "Total present value",
              value: num(contingent.total_pv),
              kind: "num",
              note: "$/share",
            },
          ]}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------ Synergies */

export function SynergyResult({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const byYear = arr(result.by_year);
  const items = [...arr(result.cost_items), ...arr(result.revenue_items)];
  const ratio = num(result.npv_to_premium_ratio);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="NPV of synergies"
          value={fmtMoney(num(result.npv_total))}
          caption="$m, after tax and integration cost"
        />
        <Stat
          label="Explicit period"
          value={fmtMoney(num(result.npv_explicit))}
          caption="$m present value"
        />
        <Stat
          label="Terminal value"
          value={fmtMoney(num(result.terminal_value_pv))}
          caption="$m present value"
        />
        <Stat
          label="NPV to premium"
          value={ratio == null ? "—" : fmtX(ratio)}
          caption={
            num(result.premium_paid) == null
              ? "enter a premium paid"
              : `premium paid ${fmtMoney(num(result.premium_paid))} $m`
          }
        />
      </StatRow>
      {byYear.length > 0 && (
        <BarChart
          title="Synergies by year"
          subtitle="Pre-tax synergies against integration cost, $m"
          categories={byYear.map((r) => `Y${String(r.year)}`)}
          series={[
            {
              id: "syn",
              label: "Pre-tax synergies",
              values: byYear.map((r) => num(r.pre_tax_synergies)),
            },
            {
              id: "integ",
              label: "Integration costs",
              values: byYear.map((r) => num(r.integration_costs)),
            },
          ]}
          height={200}
          source={SOURCE_USER}
          asOf={asOf}
          exportName="mna-synergies-by-year"
        />
      )}
      {items.length > 0 ? (
        <DataGrid<Record<string, unknown>>
          columns={[
            { key: "name", header: "Item" },
            { key: "kind", header: "Type" },
            {
              key: "run_rate",
              header: "Run-rate $m",
              align: "right",
              numeric: true,
              render: (r) => fmtMoney(num(r.run_rate)),
            },
            {
              key: "probability",
              header: "Probability",
              align: "right",
              numeric: true,
              render: (r) => fmtPctValue(num(r.probability), 0),
            },
          ]}
          rows={items}
          rowKey={(r, i) => `${String(r.name)}-${i}`}
          density="compact"
          ariaLabel="Synergy items"
        />
      ) : (
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
          No synergy items entered.
        </p>
      )}
    </div>
  );
}

/* ----------------------------------------------------- Premium */

export function PremiumResult({ result }: { result: Record<string, unknown> }) {
  const premiums = obj(result.premiums);
  const refs = obj(result.reference_prices);
  const bench = obj(result.benchmark);
  const process = obj(result.process);
  const refRows: KvRow[] = [
    {
      item: "One day before",
      value: num(refs.one_day_prior),
      kind: "eps",
      note: fmtPctSigned(num(premiums.one_day_prior)),
    },
    {
      item: "Four-week average",
      value: num(refs.four_week_average),
      kind: "eps",
      note: fmtPctSigned(num(premiums.four_week_average)),
    },
    {
      item: "52-week high",
      value: num(refs.week52_high),
      kind: "eps",
      note: fmtPctSigned(num(premiums.week52_high)),
    },
  ];
  const items = arr(process.items);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Offer price"
          value={fmtEps(num(result.offer_price))}
          caption="$ per share"
        />
        <Stat label="vs one day" value={fmtPctSigned(num(premiums.one_day_prior))} />
        <Stat
          label="vs 4-week average"
          value={fmtPctSigned(num(premiums.four_week_average))}
        />
        <Stat label="vs 52-week high" value={fmtPctSigned(num(premiums.week52_high))} />
      </StatRow>
      <KvTable label="Reference prices" rows={refRows} />
      {Object.keys(bench).length > 0 ? (
        <KvTable
          label="Precedent premium quartiles"
          rows={[
            { item: "25th percentile", value: num(bench.p25), kind: "pct" },
            { item: "Median", value: num(bench.median), kind: "pct" },
            { item: "75th percentile", value: num(bench.p75), kind: "pct" },
            {
              item: "Deals in sample",
              value: num(bench.count),
              kind: "num",
              note: "count",
            },
          ]}
        />
      ) : (
        <Notice>
          Add precedent premiums to compare this offer with the benchmark quartiles.
        </Notice>
      )}
      {items.length > 0 && (
        <>
          <StatRow>
            <Stat
              label="Process score"
              value={
                num(process.score) == null
                  ? "not computed"
                  : fmtPctValue(num(process.score), 0)
              }
              caption={`${String(process.passes ?? 0)} yes, ${String(process.fails ?? 0)} no, ${String(process.unknown ?? 0)} unknown`}
            />
          </StatRow>
          <DataGrid<Record<string, unknown>>
            columns={[
              {
                key: "item",
                header: "Checklist item",
                render: (r) => PROCESS_LABELS[String(r.item)] ?? String(r.item),
              },
              {
                key: "answer",
                header: "Answer",
                render: (r) => String(r.answer ?? "unknown"),
              },
              {
                key: "evidence",
                header: "Evidence",
                render: (r) => (r.evidence ? String(r.evidence) : "not stated"),
              },
            ]}
            rows={items}
            rowKey={(r) => String(r.item)}
            density="compact"
            ariaLabel="Process checklist"
          />
          <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
            {String(process.rule ?? "")}
          </p>
        </>
      )}
    </div>
  );
}

/* --------------------------------------------------- Football field */

export function FootballResult({
  result,
  asOf,
  source = SOURCE_USER,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
  source?: string;
}) {
  const rows = arr(result.rows);
  const summary = obj(result.summary);
  const current = num(result.current_price);
  const categories = rows.map((r) => text(r.method));
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Range low"
          value={fmtEps(num(summary.low))}
          caption="$ per share, across methods used"
        />
        <Stat
          label="Range high"
          value={fmtEps(num(summary.high))}
          caption="$ per share, across methods used"
        />
        <Stat label="Median midpoint" value={fmtEps(num(summary.median_mid))} />
        <Stat
          label="Current price"
          value={fmtEps(current)}
          caption={`${String(result.methods_used ?? 0)} of ${String(result.methods_total ?? 0)} methods used`}
        />
      </StatRow>
      {rows.length > 0 && (
        <BarChart
          orientation="horizontal"
          mode="stacked"
          title="Football field"
          subtitle="Per-share ranges by method; the base segment is hidden, the coloured bar is low to high"
          categories={categories}
          series={[
            {
              id: "base",
              label: "Base (hidden)",
              values: rows.map((r) => num(r.low)),
              color: "transparent",
            },
            {
              id: "range",
              label: "Low to high",
              values: rows.map((r) =>
                num(r.low) != null && num(r.high) != null
                  ? (num(r.high) as number) - (num(r.low) as number)
                  : null,
              ),
            },
          ]}
          refLines={
            current == null
              ? undefined
              : [{ value: current, label: "Current", color: "var(--warn)" }]
          }
          showValues="never"
          height={240}
          source={source}
          asOf={asOf}
          exportName="mna-football-field"
        />
      )}
      <DataGrid<Record<string, unknown>>
        columns={[
          { key: "method", header: "Method", render: (r) => text(r.method) },
          {
            key: "low",
            header: "Low",
            align: "right",
            numeric: true,
            render: (r) => fmtEps(num(r.low)),
          },
          {
            key: "high",
            header: "High",
            align: "right",
            numeric: true,
            render: (r) => fmtEps(num(r.high)),
          },
          {
            key: "mid",
            header: "Midpoint",
            align: "right",
            numeric: true,
            render: (r) => fmtEps(num(r.mid)),
          },
          {
            key: "status",
            header: "Status",
            render: (r) => (r.status === "ok" ? "used" : text(r.reason ?? NOT_COMPUTED)),
          },
        ]}
        rows={rows}
        rowKey={(r, i) => `${String(r.method)}-${i}`}
        density="compact"
        ariaLabel="Football field ranges"
      />
    </div>
  );
}

/* ----------------------------------------------------- Simulation */

export function SimulationResult({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const pct = obj(result.per_share_percentiles);
  const keys = Object.keys(pct).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const values = keys.map((k) => num(pct[k]));
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Median value"
          value={fmtEps(num(pct.p50))}
          caption="$ per share (simulated)"
        />
        <Stat
          label="Mean value"
          value={fmtEps(num(result.per_share_mean))}
          caption="$ per share (simulated)"
        />
        <Stat
          label="Value above zero"
          value={fmtPctValue(num(result.probability_value_positive), 0)}
          caption="share of simulated paths"
        />
      </StatRow>
      <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
        {String(result.labelled ?? "Monte Carlo simulation; not a forecast.")} Seed{" "}
        {String(result.seed ?? "—")}, {String(result.samples ?? "—")} samples.
      </p>
      {keys.length > 0 && (
        <BarChart
          title="Simulated value per share"
          subtitle="Percentiles of the simulated distribution"
          categories={keys.map((k) => k.toUpperCase())}
          series={[{ id: "pct", label: "$ per share", values }]}
          height={200}
          source={SOURCE_USER}
          asOf={asOf}
          exportName="mna-simulation-percentiles"
        />
      )}
    </div>
  );
}

/* ----------------------------------------------------- Regression */

interface RegressionCoef {
  term: string;
  estimate: number | null;
  std_error: number | null;
  t_stat: number | null;
}

export function RegressionResult({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const status = String(result.status ?? "");
  const target = String(result.target ?? "premium");
  const used = num(result.rows_used);
  const excluded = num(result.rows_excluded);
  const required = num(result.required_rows);
  const counts = `${used ?? 0} usable deal rows${
    excluded ? `, ${excluded} excluded (a term missing)` : ""
  }${required != null ? `; ${required} needed` : ""}.`;
  if (status !== "ok") {
    return (
      <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
        <Notice>
          {`Not enough data for a fit. ${text(result.reason ?? NOT_COMPUTED)}`}
        </Notice>
        <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
          {counts} Source: your deal rows. As of {asOf ?? "—"}.
        </p>
      </div>
    );
  }
  const coefs = arr(result.coefficients) as unknown as RegressionCoef[];
  const columns: DataGridColumn<RegressionCoef>[] = [
    { key: "term", header: "Term", render: (c) => c.term },
    {
      key: "estimate",
      header: "Coefficient",
      align: "right",
      numeric: true,
      render: (c) => (c.estimate == null ? NOT_COMPUTED : c.estimate.toFixed(4)),
    },
    {
      key: "std_error",
      header: "Std error",
      align: "right",
      numeric: true,
      render: (c) => (c.std_error == null ? NOT_COMPUTED : c.std_error.toFixed(4)),
    },
    {
      key: "t_stat",
      header: "t statistic",
      align: "right",
      numeric: true,
      render: (c) => (c.t_stat == null ? NOT_COMPUTED : c.t_stat.toFixed(2)),
    },
  ];
  const r2 = num(result.r_squared);
  const regressors = Array.isArray(result.regressors)
    ? (result.regressors as unknown[]).map(String).join(", ")
    : "—";
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="R squared"
          value={r2 == null ? NOT_COMPUTED : r2.toFixed(3)}
          caption={`fit of ${target === "premium" ? "premium" : "multiple"}`}
        />
        <Stat label="Deal rows used" value={String(used ?? 0)} caption={`${excluded ?? 0} excluded`} />
        <Stat
          label="Residual df"
          value={num(result.residual_df) == null ? NOT_COMPUTED : String(result.residual_df)}
        />
      </StatRow>
      <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
        {String(result.method ?? "OLS with intercept")}. Regressors: {regressors}.
        Source: your deal rows. As of {asOf ?? "—"}.
      </p>
      <DataGrid<RegressionCoef>
        columns={columns}
        rows={coefs}
        rowKey={(c, i) => `${c.term}-${i}`}
        density="compact"
        ariaLabel="Regression coefficients"
      />
    </div>
  );
}

/* ----------------------------------------------------- Deal scanner */

export function ScanResult({
  data,
  asOf,
}: {
  data: Record<string, unknown>;
  asOf: string | null;
}) {
  const rows = arr(data.rows);
  const counts = obj(data.count_by_form);
  const countKeys = Object.keys(counts);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Filings returned"
          value={formatNumber(rows.length)}
          caption={
            data.total_hits == null
              ? "total hits not stated"
              : `${String(data.total_hits)} total hits`
          }
        />
        <Stat
          label="Item 1.01 / 2.01 markers"
          value={formatNumber(num(data.item_1_01_or_2_01_hits) ?? 0)}
          caption="in the snippet"
        />
        <Stat
          label="Premium median"
          value={NOT_COMPUTED}
          caption={text(data.premium_median_status)}
        />
      </StatRow>
      {countKeys.length > 0 && (
        <BarChart
          title="Filings by form"
          categories={countKeys}
          series={[
            { id: "count", label: "Filings", values: countKeys.map((k) => num(counts[k])) },
          ]}
          height={160}
          showValues="always"
          source="SEC EDGAR full-text search"
          asOf={asOf}
          exportName="mna-scan-forms"
        />
      )}
      <DataGrid<Record<string, unknown>>
        columns={[
          { key: "company", header: "Company", render: (r) => text(r.company) },
          { key: "form", header: "Form" },
          { key: "filing_date", header: "Filed" },
          {
            key: "items_in_snippet",
            header: "Items",
            render: (r) =>
              Array.isArray(r.items_in_snippet) && r.items_in_snippet.length > 0
                ? (r.items_in_snippet as string[]).join(", ")
                : "none in snippet",
          },
          {
            key: "target",
            header: "Target, acquirer, price",
            render: () => "not in snippet",
          },
          {
            key: "url",
            header: "Filing",
            render: (r) =>
              typeof r.url === "string" && r.url ? (
                <a href={r.url} target="_blank" rel="noreferrer">
                  Open
                </a>
              ) : (
                "—"
              ),
          },
        ]}
        rows={rows}
        rowKey={(r, i) => `${String(r.accession ?? "")}-${i}`}
        density="compact"
        ariaLabel="Merger filings"
      />
    </div>
  );
}
