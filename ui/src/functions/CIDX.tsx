/**
 * CIDX - Custom Index.
 *
 * A base-100 index from a symbol list, weighted by one of ten methods and
 * rebalanced on a calendar schedule. Three sections: Level (index against the
 * benchmark on the same dates), Constituents (latest weights, with CSV export and
 * the rebalance log) and Metrics. Unavailable inputs are named in an explicit
 * state, never replaced by another method. Every panel states its source and
 * as-of date.
 */
import {
  useMemo,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  DataGrid,
  Pane,
  PaneBody,
  PaneEmpty,
  PaneError,
  PaneFooter,
  PaneHeader,
  PaneLoading,
  StatCard,
  Tabs,
} from "@/design-system";
import type { DataGridColumn } from "@/design-system";
import { downloadCsv, TimeSeriesChart, type TsSeries } from "@/viz";
import { formatMissing, formatNumberFixed, formatPercent, formatPrice } from "@/lib/format";
import { useFunction } from "@/lib/useFunction";
import { LoadStatePill, FunctionControlGroup } from "./function-controls";
import { SavedIndexPanel } from "./CIDX.saved";
import type { CidxFormState } from "./CIDX.saved-model";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  CIDX_BENCHMARKS,
  CIDX_CAPS,
  CIDX_METHODS,
  CIDX_METHOD_LABELS,
  CIDX_REBALANCES,
  CIDX_REBALANCE_LABELS,
  CONSTITUENT_CSV_HEADER,
  constituentCsvRows,
  finiteOrNull,
  hasLevel,
  toTsPoints,
  type CidxConstituent,
  type CidxMethod,
  type CidxRebalance,
  type CidxRebalanceRow,
  type CidxReport,
} from "./CIDX-model";

const TAB_IDS = ["level", "constituents", "metrics", "saved"] as const;
type TabId = (typeof TAB_IDS)[number];
const TABS: { id: TabId; label: string }[] = [
  { id: "level", label: "Level" },
  { id: "constituents", label: "Constituents" },
  { id: "metrics", label: "Metrics" },
  { id: "saved", label: "Saved" },
];

const DEFAULT_SYMBOLS = "AAPL, MSFT, JNJ, XOM";
const SOURCE_LINE = "yfinance daily closes and reference snapshot";
const PCT = { fromFraction: true, digits: 2 } as const;
const PCT_SIGNED = { fromFraction: true, signed: true, digits: 2 } as const;

function pct(v: number | null | undefined, signed = false): string {
  return formatPercent(v ?? null, signed ? PCT_SIGNED : PCT);
}

function money(v: number | null | undefined): string {
  const n = finiteOrNull(v);
  if (n === null) return formatMissing;
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(n);
}

const CONSTITUENT_COLUMNS: DataGridColumn<CidxConstituent>[] = [
  { key: "symbol", header: "Symbol" },
  {
    key: "weight",
    header: "Weight",
    align: "right",
    numeric: true,
    render: (r) => pct(r.weight),
  },
  {
    key: "price",
    header: "Price",
    align: "right",
    numeric: true,
    render: (r) => formatPrice(r.price),
  },
  {
    key: "shares",
    header: "Shares (index units)",
    align: "right",
    numeric: true,
    render: (r) => formatNumberFixed(r.shares, 2),
  },
  {
    key: "market_cap",
    header: "Market cap",
    align: "right",
    numeric: true,
    render: (r) => money(r.market_cap),
  },
];

const REBALANCE_COLUMNS: DataGridColumn<CidxRebalanceRow>[] = [
  { key: "date", header: "Date" },
  {
    key: "constituents",
    header: "Names",
    align: "right",
    numeric: true,
    render: (r) => (r.status === "waiting_for_history" ? "—" : String(r.constituents)),
  },
  {
    key: "note",
    header: "Note",
    sortable: false,
    render: (r) =>
      r.fallback ??
      r.reason ??
      (r.status === "waiting_for_history" ? "Waiting for history" : ""),
  },
];

function StateBody({
  state,
  report,
  onRetry,
  error,
}: {
  state: string;
  report: CidxReport | undefined;
  onRetry: () => void;
  error: Error | undefined;
}) {
  if (state === "idle" || state === "loading") return <PaneLoading rows={8} />;
  if (state === "error") {
    return (
      <PaneError message={error?.message ?? "CIDX request failed."} onRetry={onRetry} />
    );
  }
  if (!report) {
    return <PaneEmpty title="No index data" body="CIDX returned no payload." />;
  }
  if (report.status === "input_error") {
    return (
      <PaneEmpty
        title="Check the inputs"
        body={report.reason ?? "The inputs were not accepted."}
      />
    );
  }
  if (report.status === "provider_unavailable") {
    return (
      <PaneEmpty
        title="Prices unavailable"
        body={report.reason ?? "yfinance returned no closes for the constituents."}
      />
    );
  }
  if (report.status === "method_unavailable") {
    return (
      <PaneEmpty
        title="Method not available for these inputs"
        body={`${report.reason ?? "The weights could not be computed."} No other method was substituted.`}
      />
    );
  }
  if (report.status === "insufficient_history") {
    return (
      <PaneEmpty
        title="Not enough history"
        body={report.reason ?? "Too few common closing dates."}
      />
    );
  }
  return null;
}

export function CIDXPane({ code }: FunctionPaneProps) {
  const [method, setMethod] = usePersistentOption<CidxMethod>(
    "cidx.method",
    CIDX_METHODS,
    "equal",
  );
  const [rebalance, setRebalance] = usePersistentOption<CidxRebalance>(
    "cidx.rebalance",
    CIDX_REBALANCES,
    "quarterly",
  );
  const [benchmark, setBenchmark] = usePersistentOption<(typeof CIDX_BENCHMARKS)[number]>(
    "cidx.benchmark",
    CIDX_BENCHMARKS,
    "SPY",
  );
  const [cap, setCap] = usePersistentOption<(typeof CIDX_CAPS)[number]>(
    "cidx.cap",
    CIDX_CAPS,
    "0.1",
  );
  const [tab, setTab] = usePersistentOption<TabId>("cidx.tab", TAB_IDS, "level");

  // Free text is committed on Enter or blur so that typing does not refetch per keystroke.
  const [symbolsDraft, setSymbolsDraft] = useState(DEFAULT_SYMBOLS);
  const [symbols, setSymbols] = useState(DEFAULT_SYMBOLS);
  const [fundDraft, setFundDraft] = useState("");
  const [fundamentals, setFundamentals] = useState("");

  const commitSymbols = () => setSymbols(symbolsDraft);
  const onSymbolKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") commitSymbols();
  };
  const commitFundamentals = () => setFundamentals(fundDraft);

  const params = useMemo(
    () => ({
      symbols,
      method,
      rebalance,
      benchmark,
      years: 3,
      cap: Number(cap),
      fundamentals: method === "fundamental" ? fundamentals : "",
    }),
    [symbols, method, rebalance, benchmark, cap, fundamentals],
  );

  const { state, data, error, refetch } = useFunction<CidxReport>({ code: "CIDX", params });
  const report = data?.data as CidxReport | undefined;
  const asOf = report?.as_of ?? null;
  const sourceLine = `${SOURCE_LINE}${asOf ? ` · as of ${asOf}` : ""}`;
  const showLevel = hasLevel(report);

  const formState: CidxFormState = {
    symbols,
    method,
    rebalance,
    benchmark,
    cap,
    fundamentals,
  };
  // Loading a saved index sets the same controls the user would set by hand.
  const onLoadSaved = (f: CidxFormState) => {
    setMethod(f.method);
    setRebalance(f.rebalance);
    const bench = CIDX_BENCHMARKS.find((b) => b === f.benchmark);
    if (bench) setBenchmark(bench);
    const capOption = CIDX_CAPS.find((c) => Number(c) === Number(f.cap));
    if (capOption) setCap(capOption);
    setSymbolsDraft(f.symbols);
    setSymbols(f.symbols);
    setFundDraft(f.fundamentals);
    setFundamentals(f.fundamentals);
    setTab("level");
  };

  const series: TsSeries[] = useMemo(() => {
    if (!report || !showLevel) return [];
    const out: TsSeries[] = [
      {
        id: "index",
        label: "Custom index",
        points: toTsPoints(report.level),
        kind: "line",
        width: 2,
      },
    ];
    if (report.benchmark_level && report.benchmark_level.length > 0) {
      out.push({
        id: "benchmark",
        label: report.benchmark ?? benchmark,
        points: toTsPoints(report.benchmark_level),
        kind: "line",
        dashed: true,
      });
    }
    return out;
  }, [report, showLevel, benchmark]);

  const m = report?.metrics;
  const gaps = report?.gaps.dropped_count
    ? `${report.gaps.dropped_count} date(s) dropped where a constituent had no close. Not filled.`
    : null;

  const exportConstituents = () => {
    if (!report) return;
    downloadCsv(
      `cidx-${report.method ?? "index"}-constituents`,
      CONSTITUENT_CSV_HEADER,
      constituentCsvRows(report.constituents),
      { source: SOURCE_LINE, asOf: report.as_of, note: report.method_label ?? null },
    );
  };

  let tabBody: ReactNode = null;
  const stateBody = (
    <StateBody state={state} report={report} onRetry={refetch} error={error} />
  );
  if (tab === "saved") {
    tabBody = <SavedIndexPanel form={formState} onLoad={onLoadSaved} />;
  } else if (!showLevel) {
    tabBody = stateBody;
  } else if (tab === "level") {
    tabBody = (
      <div className="u-grid-gap-8">
        <TimeSeriesChart
          testId="cidx-level-chart"
          series={series}
          title={`${report?.method_label ?? "Index"} vs ${report?.benchmark ?? benchmark}`}
          subtitle={
            report?.index_start && report.index_end
              ? `${report.index_start} → ${report.index_end}, base 100`
              : "Base 100"
          }
          height={340}
          source={sourceLine}
          asOf={asOf}
          exportName="cidx-level"
          note={gaps ?? undefined}
          valueFormat={{ decimals: 1 }}
          hidePresets
          hideValueModes
        />
      </div>
    );
  } else if (tab === "constituents") {
    tabBody = (
      <div className="u-grid-gap-8">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
          }}
        >
          <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
            Latest rebalance weights · {report?.constituents.length ?? 0} names
          </span>
          <button
            type="button"
            onClick={exportConstituents}
            disabled={!report || report.constituents.length === 0}
            style={{ fontSize: 12 }}
          >
            Download constituents CSV
          </button>
        </div>
        <DataGrid
          ariaLabel="Index constituents"
          columns={CONSTITUENT_COLUMNS}
          rows={report?.constituents ?? []}
          rowKey={(r) => r.symbol}
          empty="No constituents."
        />
        <DataGrid
          ariaLabel="Rebalance log"
          columns={REBALANCE_COLUMNS}
          rows={report?.rebalances ?? []}
          rowKey={(r, i) => `${r.date}-${i}`}
          empty="No rebalances."
        />
      </div>
    );
  } else {
    tabBody = (
      <div
        className="u-grid-gap-8"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
          gap: 8,
        }}
      >
        <StatCard label="Total return" value={pct(m?.total_return ?? null, true)} />
        <StatCard label="CAGR" value={pct(m?.cagr ?? null, true)} />
        <StatCard
          label="Volatility"
          value={pct(m?.volatility ?? null)}
          caption="Annualised, daily returns"
        />
        <StatCard
          label="Max drawdown"
          value={pct(m?.max_drawdown ?? null, true)}
          tone="negative"
        />
        <StatCard
          label={`Excess CAGR vs ${report?.benchmark ?? benchmark}`}
          value={pct(m?.excess_cagr ?? null, true)}
          caption={
            m?.benchmark_total_return != null
              ? `Benchmark total ${pct(m.benchmark_total_return, true)}`
              : "Benchmark unavailable"
          }
        />
        <StatCard label="Tracking error" value={pct(m?.tracking_error ?? null)} />
        <StatCard
          label="Beta"
          value={m?.beta == null ? formatMissing : formatNumberFixed(m.beta, 2)}
        />
        <StatCard
          label="Correlation"
          value={
            m?.correlation == null ? formatMissing : formatNumberFixed(m.correlation, 2)
          }
        />
      </div>
    );
  }

  const warnings = report?.warnings ?? [];

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Custom index"
          subtitle={
            report?.method_label
              ? `${report.method_label} · rebalance ${CIDX_REBALANCE_LABELS[rebalance].toLowerCase()}`
              : "Symbol-list index"
          }
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={report?.status} />
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <span>Weighting</span>
                <select
                  aria-label="Weighting method"
                  value={method}
                  onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                    setMethod(e.target.value as CidxMethod)
                  }
                >
                  {CIDX_METHODS.map((id) => (
                    <option key={id} value={id}>
                      {CIDX_METHOD_LABELS[id]}
                    </option>
                  ))}
                </select>
              </label>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <span>Rebalance</span>
                <select
                  aria-label="Rebalance schedule"
                  value={rebalance}
                  onChange={(e) => setRebalance(e.target.value as CidxRebalance)}
                >
                  {CIDX_REBALANCES.map((id) => (
                    <option key={id} value={id}>
                      {CIDX_REBALANCE_LABELS[id]}
                    </option>
                  ))}
                </select>
              </label>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <span>Benchmark</span>
                <select
                  aria-label="Benchmark ticker"
                  value={benchmark}
                  onChange={(e) =>
                    setBenchmark(e.target.value as (typeof CIDX_BENCHMARKS)[number])
                  }
                >
                  {CIDX_BENCHMARKS.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
              {method === "capped_market_cap" ? (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  <span>Cap</span>
                  <select
                    aria-label="Single-name cap"
                    value={cap}
                    onChange={(e) => setCap(e.target.value as (typeof CIDX_CAPS)[number])}
                  >
                    {CIDX_CAPS.map((c) => (
                      <option key={c} value={c}>
                        {formatPercent(Number(c), { fromFraction: true, digits: 0 })}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <span>Symbols</span>
                <input
                  aria-label="Index symbols"
                  type="text"
                  value={symbolsDraft}
                  onChange={(e) => setSymbolsDraft(e.target.value)}
                  onBlur={commitSymbols}
                  onKeyDown={onSymbolKey}
                  style={{ minWidth: 200 }}
                />
              </label>
              {method === "fundamental" ? (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  <span>Values (JSON)</span>
                  <input
                    aria-label="Fundamental values"
                    type="text"
                    placeholder='{"AAPL": 1000, "MSFT": 800}'
                    value={fundDraft}
                    onChange={(e) => setFundDraft(e.target.value)}
                    onBlur={commitFundamentals}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitFundamentals();
                    }}
                    style={{ minWidth: 240 }}
                  />
                </label>
              ) : null}
            </FunctionControlGroup>
          }
        />
        <div style={{ padding: "0 12px" }}>
          <Tabs
            items={TABS}
            active={tab}
            onChange={(id) => setTab(id as TabId)}
            ariaLabel="CIDX sections"
          />
        </div>
        <PaneBody>
          <div role="tabpanel">{tabBody}</div>
          {warnings.length > 0 ? (
            <ul style={{ fontSize: 12, color: "var(--text-mute)", marginTop: 8 }}>
              {warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}
        </PaneBody>
        <PaneFooter>
          <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
            {sourceLine}. Market-cap and float weights use the current snapshot at each
            rebalance. Price returns only.
          </span>
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default CIDXPane;
