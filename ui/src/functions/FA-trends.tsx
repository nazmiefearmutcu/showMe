/**
 * FA trends — statement charts over the reported annual (or quarterly) periods.
 *
 * Every chart is the viz kit BarChart. Missing values are gaps, never zeros;
 * a series with no reported point in the window is named under the chart
 * instead of drawn as an empty series. The window toggle switches between the
 * last 3 and last 5 periods.
 */
import { useMemo, useState } from "react";
import { BarChart, Segmented, type BarSeries, type ValueFormat } from "@/viz";
import { Empty } from "@/design-system";
import { hasAnyValue, metricLabel, trendWindow, type FATrendRows } from "./fa-model";

interface ChartSpec {
  id: string;
  title: string;
  bars: string[];
  lines: string[];
  valueFormat?: ValueFormat;
  note?: string;
}

const PERCENT: ValueFormat = { multiplier: 100, suffix: "%", decimals: 1 };

export const TREND_CHARTS: ChartSpec[] = [
  {
    id: "revenue-income",
    title: "Revenue and net income",
    bars: ["revenue", "net_income"],
    lines: [],
  },
  {
    id: "margins",
    title: "Margin trend",
    bars: [],
    lines: ["gross_margin", "operating_margin", "net_margin"],
    valueFormat: PERCENT,
    note: "Margins use the period's own flows over its revenue.",
  },
  {
    id: "balance",
    title: "Balance sheet",
    bars: ["total_assets", "total_liabilities", "total_equity"],
    lines: [],
  },
  {
    id: "cash-flow",
    title: "Cash flow mix and free cash flow",
    bars: ["cfo", "cfi", "cff"],
    lines: ["free_cash_flow"],
    note: "Free cash flow is operating cash flow less capital expenditure (magnitude).",
  },
  {
    id: "returns",
    title: "Returns on equity and assets",
    bars: [],
    lines: ["return_on_equity", "return_on_assets"],
    valueFormat: PERCENT,
    note: "Returns use the period's net income over period-end balances.",
  },
];

export interface FATrendsProps {
  trends?: FATrendRows;
  source: string | null;
  asOf: string | null;
  basis?: string;
  currency: string;
}

const WINDOWS = [
  { id: "3", label: "3 years" },
  { id: "5", label: "5 years" },
] as const;

export function FATrends({ trends, source, asOf, basis, currency }: FATrendsProps) {
  const [years, setYears] = useState<"3" | "5">("5");
  const windowed = useMemo(
    () => (trends ? trendWindow(trends, Number(years)) : undefined),
    [trends, years],
  );

  if (!windowed || windowed.periods.length === 0) {
    return (
      <Empty
        title="No trend periods"
        body="The statement source returned no reported periods to chart."
      />
    );
  }

  return (
    <div className="fa-trends" data-testid="fa-trends">
      <div className="fa-trends__toolbar">
        <Segmented
          ariaLabel="Trend window"
          value={years}
          options={WINDOWS.map((w) => ({ id: w.id, label: w.label }))}
          onChange={(v) => setYears(v)}
        />
        <span className="u-text-secondary">
          {windowed.periods[0]} to {windowed.periods[windowed.periods.length - 1]} ·{" "}
          {currency}
          {basis ? ` · ${basis}` : ""}
        </span>
      </div>
      <div className="fa-trends__grid">
        {TREND_CHARTS.map((spec) => (
          <TrendChart
            key={spec.id}
            spec={spec}
            trends={windowed}
            source={source}
            asOf={asOf}
          />
        ))}
      </div>
    </div>
  );
}

function TrendChart({
  spec,
  trends,
  source,
  asOf,
}: {
  spec: ChartSpec;
  trends: FATrendRows;
  source: string | null;
  asOf: string | null;
}) {
  const series: BarSeries[] = [
    ...spec.bars.map((key) => ({
      id: key,
      label: metricLabel(key),
      values: trends.rows[key] ?? [],
      kind: "bar" as const,
    })),
    ...spec.lines.map((key) => ({
      id: key,
      label: metricLabel(key),
      values: trends.rows[key] ?? [],
      kind: "line" as const,
    })),
  ];
  const keys = [...spec.bars, ...spec.lines];
  const unreported = keys.filter((key) => !hasAnyValue(trends.rows[key]));
  const notes = [
    spec.note,
    unreported.length
      ? `Not reported in this window: ${unreported.map(metricLabel).join(", ")}.`
      : null,
  ].filter(Boolean);

  return (
    <BarChart
      testId={`fa-trend-${spec.id}`}
      title={spec.title}
      categories={trends.periods}
      series={series}
      mode="grouped"
      valueFormat={spec.valueFormat}
      showValues="never"
      height={240}
      source={source}
      asOf={asOf}
      note={notes.length ? notes.join(" ") : undefined}
      exportName={`fa-${spec.id}`}
      emptyText="No reported values in this window."
    />
  );
}
