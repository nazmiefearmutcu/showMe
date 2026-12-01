/**
 * PMEX — Public Market Equivalent report.
 *
 * Kaplan-Schoar PME and direct alpha of the local tax-lot ledger's dated
 * contributions and distributions, against a benchmark index. The pane is a
 * layout over the PMEX payload: every figure carries its as-of date, a missing
 * value is shown as a dash (never zero), and the timing and price-only
 * conventions are printed with the result.
 */
import { useMemo } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
} from "@/design-system";
import { formatNumberFixed } from "@/lib/format";
import { useDebouncedValue } from "@/lib/useDebouncedValue";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill } from "../function-controls";
import { usePersistentString } from "../function-control-state";
import type { FunctionPaneProps } from "../registry-types";
import {
  asRecord,
  asRows,
  DataQualityBadge,
  emptyCopy,
  fmtMoney,
  fmtPct,
  MetricStrip,
  num,
  PaneGate,
  PortfolioEmpty,
  SectionHead,
  str,
  toneClass,
  WarningStrip,
  type Row,
} from "./shared";

interface PmePayload {
  status?: string;
  reason?: string;
  as_of?: string;
  index_as_of?: string;
  benchmark?: string;
  pme?: number | null;
  direct_alpha?: number | null;
  contributions?: number | null;
  distributions?: number | null;
  nav_end?: number | null;
  flows?: Row;
  cash_flows?: Row[];
  holdings?: Record<string, Row>;
  method?: string;
  warnings?: string[];
  [key: string]: unknown;
}

const DEFAULT_BENCHMARK = "SPY";
const BENCHMARK_DEBOUNCE_MS = 400;

/** Statuses that carry no PME figure: the pane shows the reason as an empty state. */
const NO_RESULT_STATUSES = new Set([
  "empty_ledger",
  "no_contributions",
  "provider_unavailable",
  "unpriced_holdings",
  "insufficient_cash_flows",
]);

const FLOW_COLUMNS: DataGridColumn<Row>[] = [
  {
    key: "date",
    header: "Date",
    width: 116,
    render: (row) => (
      <span className="portfolio-analytics-num">{str(row.date) ?? "—"}</span>
    ),
  },
  {
    key: "kind",
    header: "Kind",
    width: 116,
    render: (row) => str(row.kind) ?? "—",
  },
  {
    key: "symbol",
    header: "Symbol",
    width: 96,
    render: (row) => (
      <span className="portfolio-analytics-num">{str(row.symbol) ?? "—"}</span>
    ),
  },
  {
    key: "account",
    header: "Account",
    width: 110,
    render: (row) => str(row.account) ?? "—",
  },
  {
    key: "amount",
    header: "Investor cash flow",
    width: 160,
    align: "right",
    numeric: true,
    render: (row) => {
      const amount = num(row.amount);
      return (
        <span className={`portfolio-analytics-num ${toneClass(amount) ?? ""}`}>
          {fmtMoney(amount)}
        </span>
      );
    },
  },
];

export function PmeReportPane({ code }: FunctionPaneProps) {
  const [benchmarkInput, setBenchmarkInput] = usePersistentString(
    "showme.pmex.benchmark",
    DEFAULT_BENCHMARK,
  );
  // The request follows the settled symbol, not each keystroke (no "S" or "SP" sent to yfinance).
  const typedBenchmark = benchmarkInput.trim().toUpperCase() || DEFAULT_BENCHMARK;
  const benchmark = useDebouncedValue(typedBenchmark, BENCHMARK_DEBOUNCE_MS);
  const params = useMemo(() => ({ benchmark }), [benchmark]);
  const { state, data, error, refetch } = useFunction<PmePayload>({ code, params });
  const payload = data?.data;
  const status = str(payload?.status) ?? data?.status ?? "ok";
  const warnings = data?.warnings ?? payload?.warnings ?? [];
  const asOf = str(payload?.as_of);
  const flowRows = useMemo(() => asRows(payload?.cash_flows), [payload]);
  const flowCounts = asRecord(payload?.flows);
  const pme = num(payload?.pme);
  const alpha = num(payload?.direct_alpha);
  const holdingCount = payload?.holdings ? Object.keys(payload.holdings).length : 0;

  const badge = (
    <DataQualityBadge
      payload={payload as Row | undefined}
      metadata={data?.metadata}
      sources={data?.sources}
    />
  );

  const hasResult = pme != null || alpha != null;
  const isEmpty = !payload || (!hasResult && NO_RESULT_STATUSES.has(status));
  const empty = emptyCopy(payload as Row | undefined);

  const body = (
    <PaneGate state={state} error={error} refetch={refetch}>
      {isEmpty ? (
        <PortfolioEmpty badge={badge} title={empty.title} body={empty.body} />
      ) : (
        <div className="portfolio-analytics-view">
          {badge}
          <section className="portfolio-analytics-summary">
            <div className="portfolio-analytics-summary__hero">
              <span className="portfolio-analytics-label">
                PME vs {str(payload?.benchmark) ?? benchmark}
              </span>
              <strong>{pme == null ? "—" : formatNumberFixed(pme, 2)}</strong>
              <span>
                {pme == null
                  ? "PME is unavailable for this ledger and benchmark."
                  : pme >= 1
                    ? "Flows out-earned the index"
                    : "Flows lagged the index"}
                {asOf ? ` · as of ${asOf}` : ""}
              </span>
            </div>
            <MetricStrip
              metrics={[
                {
                  key: "alpha",
                  label: "Direct alpha (ann.)",
                  value: fmtPct(alpha, { fromFraction: true, signed: true }),
                  tone: toneClass(alpha),
                },
                {
                  key: "contrib",
                  label: "Contributions",
                  value: fmtMoney(payload?.contributions),
                },
                {
                  key: "distrib",
                  label: "Distributions",
                  value: fmtMoney(payload?.distributions),
                },
                {
                  key: "nav",
                  label: "Open book (NAV)",
                  value: fmtMoney(payload?.nav_end),
                },
              ]}
            />
          </section>

          <WarningStrip warnings={warnings} />

          <div className="portfolio-analytics-grid">
            <div className="u-flex-col u-gap-5">
              <section className="portfolio-table-panel">
                <SectionHead
                  title="Dated cash flows"
                  meta={`${flowRows.length} listed · ${holdingCount} open holding(s) · benchmark ${str(payload?.benchmark) ?? benchmark}`}
                />
                <DataGrid
                  columns={FLOW_COLUMNS}
                  rows={flowRows}
                  rowKey={(row, index) =>
                    `${str(row.date) ?? "d"}-${str(row.symbol) ?? "s"}-${index}`
                  }
                  density="compact"
                  ariaLabel="PMEX dated cash flows"
                  empty={
                    <span className="portfolio-analytics-muted">
                      No cash flows in the ledger.
                    </span>
                  }
                />
              </section>
            </div>
            <aside className="portfolio-analytics-rail">
              <section className="portfolio-method-panel">
                <h3>Method and conventions</h3>
                <p>
                  {payload?.method ??
                    "PME is computed from the ledger's dated flows against the benchmark."}
                </p>
                <p className="portfolio-analytics-muted">
                  Flows listed: {flowCounts ? String(flowCounts.total ?? "—") : "—"}
                  {" · "}unvalued: {flowCounts ? String(flowCounts.unvalued ?? "—") : "—"}
                  {payload?.index_as_of ? ` · benchmark close ${payload.index_as_of}` : ""}
                </p>
              </section>
            </aside>
          </div>
        </div>
      )}
    </PaneGate>
  );

  return (
    <div className="portfolio-analytics-host">
      <Pane>
        <PaneHeader
          code={code.toUpperCase()}
          title="Public Market Equivalent"
          subtitle="Kaplan-Schoar PME and direct alpha of ledger cash flows against a benchmark index"
          trailing={
            <FunctionControlGroup>
              <label className="portfolio-control-field" htmlFor={`pmex-${code}-benchmark`}>
                <span>Benchmark</span>
                <input
                  id={`pmex-${code}-benchmark`}
                  value={benchmarkInput}
                  onChange={(event) => setBenchmarkInput(event.target.value.toUpperCase())}
                  spellCheck={false}
                  title="Benchmark index the ledger flows are compared with (yfinance daily closes)"
                />
              </label>
              <LoadStatePill state={state} status={status} />
            </FunctionControlGroup>
          }
        />
        <PaneBody className="portfolio-analytics-body">{body}</PaneBody>
        <PaneFooter>
          <span>as of · {asOf ?? "—"}</span>
          <span>elapsed · {data?.elapsed_ms?.toFixed(0) ?? "—"} ms</span>
          <span>sources · {data?.sources?.join(", ") || "—"}</span>
          {warnings.length ? <span>{warnings.length} warn</span> : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default PmeReportPane;
