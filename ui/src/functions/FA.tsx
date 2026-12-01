/**
 * FA — Financial Analysis.
 *
 * Tabs: Statements · Trends · Ratios · Scores · Valuation.
 *  - Statements: income, balance and cash-flow tables (dense grid) with a
 *    statement selector and a CSV export of the table on screen.
 *  - Trends: BarChart statement charts over the last 3 or 5 periods.
 *  - Ratios: the comparable ratio set, plus the DuPont ROE decomposition.
 *  - Scores: Altman Z, Piotroski F-score, Beneish M-score, each with its inputs.
 *  - Valuation: EV multiples, FCF yield and the Graham number against price.
 *
 * Every panel states its source and as-of date. A missing value is a gap, and
 * a provider or input that is missing is named, never filled with a default.
 */
import { Fragment, useMemo } from "react";
import {
  Card,
  CardBody,
  CardHeader,
  DataGrid,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  Tabs,
  downloadGridCsv,
  gridCsvFilename,
  type DataGridColumn,
  type DataGridSheetSource,
} from "@/design-system";
import { SymbolBar } from "@/shell/SymbolBar";
import { useFunction } from "@/lib/useFunction";
import { SectorKpiDisclosure } from "./SectorKpis";
import { defaultSymbolForFunction } from "@/lib/symbols";
import {
  formatCompactNumber,
  formatCurrency,
  formatMissing,
  formatPercent,
} from "@/lib/format";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  FRACTION_KEYS,
  MULTIPLE_KEYS,
  buildStatementCsv,
  readAnalytics,
  type FAAnalytics,
} from "./fa-model";
import { FATrends } from "./FA-trends";
import { DuPontPanel, FAScores } from "./FA-scores";
import { FAValuationPanel } from "./FA-valuation";

interface FAData {
  status?: "ok" | "empty" | "input_error" | "provider_unavailable" | "calc_error";
  reason?: string;
  nextAction?: string;
  next_actions?: string[];
  income_statement?: Record<string, unknown>[] | Record<string, unknown>;
  balance_sheet?: Record<string, unknown>[] | Record<string, unknown>;
  cash_flow?: Record<string, unknown>[] | Record<string, unknown>;
  ratios?: Record<string, unknown>;
  methodology?: string;
  field_dictionary?: Record<string, unknown>;
  currency?: string;
  filing_date?: string | null;
  period_end?: string | null;
  source?: string;
  asOf?: string | null;
  ratio_basis?: string;
  [key: string]: unknown;
}

const TABS = [
  { id: "statements", label: "Statements" },
  { id: "trends", label: "Trends" },
  { id: "ratios", label: "Ratios" },
  { id: "scores", label: "Scores" },
  { id: "valuation", label: "Valuation" },
] as const;

type TabId = (typeof TABS)[number]["id"];
const TAB_IDS = TABS.map((t) => t.id);

const STATEMENTS = [
  { id: "income", label: "Income", key: "income_statement", title: "Income statement" },
  { id: "balance", label: "Balance", key: "balance_sheet", title: "Balance sheet" },
  { id: "cash", label: "Cash flow", key: "cash_flow", title: "Cash flow statement" },
] as const;

type StatementId = (typeof STATEMENTS)[number]["id"];
const STATEMENT_IDS = STATEMENTS.map((s) => s.id);

// Hero ratio keys that drive the KPI ribbon. The fundamentals payload
// usually exposes a subset; we lookup variants per-key.
const HERO_RATIO_KEYS: { key: string; label: string; variants: string[] }[] = [
  { key: "revenue", label: "Revenue", variants: ["revenue", "total_revenue", "revenues"] },
  { key: "gross_margin", label: "Gross margin", variants: ["gross_margin", "gross_profit_margin"] },
  { key: "operating_margin", label: "Op. margin", variants: ["operating_margin", "op_margin"] },
  { key: "eps", label: "EPS", variants: ["eps", "earnings_per_share", "diluted_eps"] },
  { key: "pe", label: "P/E", variants: ["pe", "p_e", "price_to_earnings", "pe_ratio"] },
  { key: "pb", label: "P/B", variants: ["pb", "price_to_book", "p_b"] },
];

const SOURCE_LABELS: Record<string, string> = {
  sec_edgar: "SEC EDGAR (XBRL)",
  yfinance: "yfinance statements",
};

export function FAPane({ code, symbol }: FunctionPaneProps) {
  const [tab, setTab] = usePersistentOption<TabId>("showme.fa-tab", TAB_IDS, "statements");
  const [statement, setStatement] = usePersistentOption<StatementId>(
    "showme.fa-statement",
    STATEMENT_IDS,
    "income",
  );
  // 2026-05-11 hotfix: when the palette opens FA without a symbol, fall
  // back to the equity default (AAPL/SPY/etc. depending on the recent-symbol
  // stack) so the panel renders immediately instead of stalling on
  // "Pick a symbol". FA is SEC-EDGAR-driven and only makes sense on equity
  // tickers, so a symbol-less render produces no useful state.
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY"]);
  const { state, data, error, refetch } = useFunction<FAData>({
    code,
    symbol: effectiveSymbol,
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  // Hoisted so the error-state Retry button can disable during an in-flight
  // refetch without TS narrowing `state` to a non-overlapping literal.
  // NOTE: in practice the error UI (rendered only when `state === "error"`)
  // and the in-flight states (`"loading"`/`"refreshing"`) are mutually
  // exclusive body branches — a refetch from the error state flips
  // `useFunction` to "loading" (skeleton replaces the Retry button) or
  // "refreshing" (FAView replaces it), so this guard never visibly disables
  // a rendered Retry. It is kept as a defensive contract: were the branches
  // ever merged (error + stale-data + in-flight), Retry would self-disable.
  const isFetching: boolean = state === "loading" || state === "refreshing";
  const currency = (payload?.currency as string | undefined) ?? "USD";
  // filing_date is the SEC filed date (null when the source did not supply one);
  // period_end is the statement data date. Neither is substituted for the other.
  const filingDate =
    typeof payload?.filing_date === "string" ? payload.filing_date : undefined;
  const periodEnd =
    typeof payload?.period_end === "string" ? payload.period_end : undefined;

  const heroRatios = useMemo(
    () => deriveHeroRatios(payload?.ratios, payload?.currency ?? "USD"),
    [payload?.ratios, payload?.currency],
  );
  const analytics = useMemo(() => readAnalytics(payload), [payload]);
  const sourceLabel = sourceText(payload?.source);
  const asOf = analytics.latest_period_end ?? periodEnd ?? null;

  const body = !effectiveSymbol ? (
    <Empty title="Pick a symbol" body="FA needs a ticker." icon="⌖" />
  ) : state === "loading" || state === "idle" ? (
    <div className="u-grid-gap-8">
      <Skeleton height={18} width="30%" />
      <Skeleton height={14} />
      <Skeleton height={14} />
      <Skeleton height={14} width="80%" />
    </div>
  ) : state === "error" ? (
    <Empty
      title="Function error"
      body={error?.message ?? "—"}
      icon="!"
      action={
        <button
          type="button"
          onClick={refetch}
          className="btn"
          aria-label="Retry fetching fundamentals"
          disabled={isFetching}
        >
          Retry
        </button>
      }
    />
  ) : data?.status && data.status !== "ok" ? (
    <FunctionStateNotice
      status={data.status}
      reason={data.reason}
      nextAction={data.nextAction}
    />
  ) : payload?.status && payload.status !== "ok" ? (
    <FunctionStateNotice
      status={payload.status}
      reason={payload.reason}
      nextAction={payload.nextAction ?? payload.next_actions?.[0]}
    />
  ) : (
    <FAView
      data={payload}
      analytics={analytics}
      tab={tab}
      statement={statement}
      onStatement={setStatement}
      heroRatios={heroRatios}
      sourceLabel={sourceLabel}
      asOf={asOf}
      symbol={effectiveSymbol}
    />
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Fundamentals — ${symbol ?? ""}`}
          subtitle="Statements · Trends · Ratios · Scores · Valuation"
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {currency}
              </Pill>
              <Tabs
                variant="segmented"
                items={TABS.map((t) => ({ id: t.id, label: t.label }))}
                active={tab}
                onChange={(id) => setTab(id as TabId)}
              />
              <LoadStatePill state={state} />
            </FunctionControlGroup>
          }
        />
        <SymbolBar code={code} symbol={effectiveSymbol} />
        <PaneBody>
          {body}
          {effectiveSymbol ? <SectorKpiDisclosure symbol={effectiveSymbol} /> : null}
        </PaneBody>
        <PaneFooter>
          <span data-testid="function-status">
            {data?.status ?? payload?.status ?? state}
          </span>
          <span>elapsed · {data?.elapsed_ms?.toFixed(0) ?? "—"} ms</span>
          <span data-testid="function-source">
            sources · {data?.sources?.join(", ") || "—"}
          </span>
          {periodEnd ? <span>period end · {periodEnd}</span> : null}
          {filingDate ? <span>filing · {filingDate}</span> : null}
          {data?.warnings?.length ? <span>{data.warnings.length} warnings</span> : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

function sourceText(source: unknown): string | null {
  if (typeof source !== "string" || !source) return null;
  return SOURCE_LABELS[source] ?? source;
}

function FAView({
  data,
  analytics,
  tab,
  statement,
  onStatement,
  heroRatios,
  sourceLabel,
  asOf,
  symbol,
}: {
  data?: FAData;
  analytics: FAAnalytics;
  tab: TabId;
  statement: StatementId;
  onStatement: (id: StatementId) => void;
  heroRatios: HeroRatio[];
  sourceLabel: string | null;
  asOf: string | null;
  symbol: string;
}) {
  if (!data) return <Empty title="Payload unavailable" />;
  const currency = (data.currency as string | undefined) ?? "USD";
  const basis = typeof data.ratio_basis === "string" ? data.ratio_basis : undefined;

  if (tab === "trends") {
    return (
      <div data-testid="function-payload" className="u-grid-gap-12">
        <FATrends
          trends={analytics.trends}
          source={sourceLabel}
          asOf={asOf}
          basis={basis}
          currency={currency}
        />
        <Methodology data={data} />
      </div>
    );
  }
  if (tab === "ratios") {
    return (
      <div className="u-grid-gap-12">
        {heroRatios.length ? <RatioRibbon ratios={heroRatios} /> : null}
        <Ratios data={data.ratios} />
        <DuPontPanel dupont={analytics.dupont} source={sourceLabel} asOf={asOf} />
        <Methodology data={data} />
      </div>
    );
  }
  if (tab === "scores") {
    return (
      <div className="u-grid-gap-12">
        <FAScores scores={analytics.scores} source={sourceLabel} asOf={asOf} />
        <Methodology data={data} />
      </div>
    );
  }
  if (tab === "valuation") {
    return (
      <div className="u-grid-gap-12">
        <FAValuationPanel
          valuation={analytics.valuation}
          currency={currency}
          snapshot={analytics.market_snapshot}
        />
        <Methodology data={data} />
      </div>
    );
  }

  // Statements (default, including any unrecognised persisted value).
  const active = STATEMENTS.find((s) => s.id === statement) ?? STATEMENTS[0];
  const rows = toRows(data[active.key]);
  return (
    <div data-testid="function-payload" className="u-grid-gap-12">
      {heroRatios.length ? <RatioRibbon ratios={heroRatios} /> : null}
      <div className="fa-statement-toolbar">
        <Tabs
          variant="segmented"
          items={STATEMENTS.map((s) => ({ id: s.id, label: s.label }))}
          active={active.id}
          onChange={(id) => onStatement(id as StatementId)}
          ariaLabel="Statement"
        />
        <button
          type="button"
          className="btn"
          disabled={rows.length === 0}
          aria-label={`Export ${active.title} as CSV`}
          onClick={() => {
            downloadGridCsv(
              gridCsvFilename(`fa-${symbol}-${active.id}`),
              buildStatementCsv(rows, currency),
            );
          }}
        >
          Export CSV
        </button>
      </div>
      {rows.length ? (
        <FinancialGrid
          rows={rows}
          ariaLabel={active.title}
          sheetSource={{
            sourceCode: "FA",
            title: `${active.title} — ${symbol}`,
            asOf,
          }}
        />
      ) : (
        <Empty
          title="Section empty"
          body="This statement section has no returned rows for the current input."
        />
      )}
      <Methodology data={data} />
    </div>
  );
}

interface HeroRatio {
  label: string;
  value: string;
  raw: number | null;
  tone: "positive" | "negative" | "neutral";
}

function deriveHeroRatios(ratios: Record<string, unknown> | undefined, currency: string): HeroRatio[] {
  if (!ratios) return [];
  const out: HeroRatio[] = [];
  for (const spec of HERO_RATIO_KEYS) {
    const found = spec.variants
      .map((v) => ratios[v])
      .find((value) => value != null);
    if (found == null) continue;
    const raw = typeof found === "number" ? found : Number(found);
    const value = formatHeroValue(spec.key, found, currency);
    const tone: "positive" | "negative" | "neutral" =
      Number.isFinite(raw) && spec.key !== "pe" && spec.key !== "pb"
        ? raw > 0
          ? "positive"
          : raw < 0
            ? "negative"
            : "neutral"
        : "neutral";
    out.push({
      label: spec.label,
      value,
      raw: Number.isFinite(raw) ? raw : null,
      tone,
    });
  }
  return out;
}

function RatioRibbon({ ratios }: { ratios: HeroRatio[] }) {
  return (
    <div className="fa-ratio-ribbon">
      {ratios.map((r) => (
        <StatCard
          key={r.label}
          label={r.label}
          value={<span className="terminal-grid-numeric">{r.value}</span>}
          tone={r.tone}
        />
      ))}
    </div>
  );
}

function formatHeroValue(key: string, value: unknown, currency: string): string {
  if (value == null) return formatMissing;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (key === "revenue") {
    return formatCurrency(n, { compact: true, fractionDigits: 2, currency });
  }
  if (key === "gross_margin" || key === "operating_margin") {
    // payload stores as 0-1 ratio or already-percent; detect.
    const fromFraction = Math.abs(n) <= 1;
    return formatPercent(n, { fromFraction, digits: 1 });
  }
  if (key === "eps") {
    return formatCurrency(n, { fractionDigits: 2, currency });
  }
  if (key === "pe" || key === "pb") {
    return `${n.toFixed(2)}x`;
  }
  return formatCompactNumber(n);
}

function toRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).map(([metric, row]) => ({
      metric,
      ...(row && typeof row === "object" ? (row as Record<string, unknown>) : { value: row }),
    }));
  }
  return [];
}

function FinancialGrid({
  rows,
  ariaLabel,
  sheetSource,
}: {
  rows: Record<string, unknown>[];
  ariaLabel: string;
  sheetSource?: DataGridSheetSource;
}) {
  const cols = useMemo(() => buildColumns(rows), [rows]);
  return (
    <DataGrid
      columns={cols}
      rows={rows}
      density="compact"
      ariaLabel={ariaLabel}
      sheetSource={sheetSource}
    />
  );
}

/** Title-case a raw snake/camel key: `total_revenue` → `Total Revenue`. */
function humanizeLabel(key: string): string {
  return key
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function buildColumns(
  rows: Record<string, unknown>[],
): DataGridColumn<Record<string, unknown>>[] {
  if (!rows.length) return [];
  const sample = rows[0];
  const keys = Object.keys(sample);
  return keys.map((k) => {
    const numeric = typeof sample[k] === "number";
    return {
      key: k,
      header: humanizeLabel(k),
      numeric,
      render: (r) => <StatementCell value={r[k]} numeric={numeric} />,
    };
  });
}

/**
 * Statement-grid cell. Numeric negatives render in `--negative` color and
 * parentheses `(123.4M)` — terminal convention so a loss reads at a glance.
 * Non-numeric labels get a `title` attr so long line-items aren't lost to
 * ellipsis truncation.
 */
function StatementCell({ value, numeric }: { value: unknown; numeric: boolean }) {
  if (!numeric) {
    const text = value == null ? formatMissing : String(value);
    return (
      <span className="u-text-secondary" title={text}>
        {humanizeLabel(text)}
      </span>
    );
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return <span className="fa-cell-numeric">{formatMissing}</span>;
  }
  const negative = value < 0;
  const magnitude = formatCompactNumber(Math.abs(value));
  const rendered = negative ? `(${magnitude})` : magnitude;
  return (
    <span
      className={`fa-cell-numeric${negative ? " fa-cell--negative" : ""}`}
      title={rendered}
    >
      {rendered}
    </span>
  );
}

// Backend ratios (equity/fa.py via fa_analytics.compute_ratios) are raw
// fractions: margins and returns are x/y ratios, not percents, and
// leverage/liquidity are multiples.
function formatRatioValue(key: string, value: unknown): string {
  if (value == null) return formatMissing;
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
  if (FRACTION_KEYS.has(key) || key === "free_cash_flow_margin") {
    return formatPercent(value, { fromFraction: true, digits: 1 });
  }
  if (MULTIPLE_KEYS.has(key)) return `${value.toFixed(2)}x`;
  return formatCompactNumber(value);
}

function Ratios({ data }: { data?: Record<string, unknown> }) {
  if (!data || Object.keys(data).length === 0) {
    return (
      <Empty
        title="Ratios unavailable"
        body="Ratio fields are missing for the current input."
      />
    );
  }
  return (
    <Card>
      <CardHeader
        trailing={
          <Pill tone="accent" variant="soft" withDot={false}>
            {Object.keys(data).length} ratios
          </Pill>
        }
      >
        Comparable ratios
      </CardHeader>
      <CardBody>
        <div data-testid="function-payload" className="fa-ratio-grid">
          {Object.entries(data).map(([k, v]) => (
            <RatioCell key={k} label={k} value={v} />
          ))}
        </div>
      </CardBody>
    </Card>
  );
}

function RatioCell({ label, value }: { label: string; value: unknown }) {
  const n = typeof value === "number" ? value : Number(value);
  const tone = Number.isFinite(n)
    ? n > 0
      ? "fa-ratio-cell__value--positive"
      : n < 0
        ? "fa-ratio-cell__value--negative"
        : ""
    : "";
  const display = formatRatioValue(label, value);
  return (
    <div className="fa-ratio-cell">
      <span className="fa-ratio-cell__label" title={humanizeLabel(label)}>
        {humanizeLabel(label)}
      </span>
      <span className={`fa-ratio-cell__value terminal-grid-numeric ${tone}`}>
        {display}
      </span>
    </div>
  );
}

function Methodology({ data }: { data: FAData }) {
  const entries = Object.entries(data.field_dictionary ?? {}).filter(
    ([, value]) => value != null && String(value).trim().length > 0,
  );
  if (!data.methodology && entries.length === 0) return null;
  return (
    <Card density="compact">
      <CardHeader>Methodology</CardHeader>
      <CardBody>
        <div className="u-grid-gap-10 u-text-12">
          {data.methodology ? (
            <p className="anr-card-meaning">{data.methodology}</p>
          ) : null}
          {entries.length ? (
            <dl className="fa-methodology-dl">
              {entries.map(([key, value]) => (
                <Fragment key={key}>
                  <dt className="u-text-primary">
                    {key.replace(/_/g, " ")}
                  </dt>
                  <dd className="fa-methodology-dd">
                    {String(value)}
                  </dd>
                </Fragment>
              ))}
            </dl>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}

function FunctionStateNotice({
  status,
  reason,
  nextAction,
}: {
  status: string;
  reason?: string;
  nextAction?: string;
}) {
  return (
    <div className="u-grid-gap-8">
      <Empty
        title={status.replace(/_/g, " ")}
        body={reason ?? "The backend marked this function result as not ready."}
        icon="!"
      />
      {reason ? (
        <span data-testid="function-reason" className="u-text-secondary">
          {reason}
        </span>
      ) : null}
      {nextAction ? (
        <span data-testid="function-next-action" className="u-text-mute">
          {nextAction}
        </span>
      ) : null}
    </div>
  );
}
