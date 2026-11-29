/**
 * ALTV — Alternatives Analyser.
 *
 * Four tabs: Startup (VC method, Berkus, scorecard, First Chicago and
 * risk-factor summation, with a consensus range), Private funds (IRR, TVPI,
 * DPI, RVPI from dated LP flows and NAV), Hedge fund fees (gross against net of
 * management and performance fees with a high-water mark) and Real estate (NOI,
 * cap rate, DCF, loan and cash-on-cash).
 *
 * All inputs are the user's own, shown as labelled placeholder assumptions. No
 * market value is fetched. Results recalculate as the user types, so there is
 * no Refresh button, and a missing input is named by the backend instead of
 * being filled with a guess.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  DataGrid,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  StatCard,
  Tabs,
} from "@/design-system";
import { BarChart, TimeSeriesChart, downloadCsv, formatPct } from "@/viz";
import { formatNumber } from "@/lib/format";
import { useFunction } from "@/lib/useFunction";
import type { FunctionPaneProps } from "./registry-types";
import { InputErrors, FieldControl, FormSection, RowsEditor } from "./deal-form-ui";
import {
  buildPayload,
  fieldValue,
  initialValues,
  tableRows,
  withField,
  withRows,
  formKey,
  payloadKey,
  type FormSpec,
  type FormValues,
  type Row,
} from "./deal-form";
import {
  ALTV_SPECS,
  BERKUS_FACTORS,
  RISK_FACTORS,
  SCORECARD_FACTORS,
  type AltvAnalysis,
} from "./ALTV-model";

type AltvTab = AltvAnalysis;

const TABS: { id: AltvTab; label: string }[] = [
  { id: "startup", label: "Startup" },
  { id: "private_funds", label: "Private funds" },
  { id: "hedge_fund", label: "Hedge fund fees" },
  { id: "real_estate", label: "Real estate" },
];

const METHOD_LABEL: Record<string, string> = {
  vc_method: "VC method",
  berkus: "Berkus",
  scorecard: "Scorecard",
  first_chicago: "First Chicago",
  risk_factor_summation: "Risk-factor summation",
};

interface Section {
  title: string;
  hint?: string;
  fields?: string[];
  tables?: string[];
}

const SECTIONS: Record<AltvAnalysis, Section[]> = {
  startup: [
    {
      title: "VC method",
      fields: ["vc_exit_value", "vc_years", "vc_target", "vc_investment", "vc_retention"],
    },
    {
      title: "Berkus",
      hint: "Each factor scored 0 to 1 against the maximum per factor.",
      fields: ["bk_max", ...BERKUS_FACTORS.map((f) => `bk_${f.id}`)],
    },
    {
      title: "Scorecard",
      hint: "Weights should sum to 1. A rating of 1 matches the benchmark.",
      fields: [
        "sc_benchmark",
        ...SCORECARD_FACTORS.map((f) => `sw_${f.id}`),
        ...SCORECARD_FACTORS.map((f) => `sr_${f.id}`),
      ],
    },
    {
      title: "First Chicago",
      fields: ["fc_target", "fc_investment"],
      tables: ["scenarios"],
    },
    {
      title: "Risk-factor summation",
      hint: "Each factor rated from -2 (much worse) to +2 (much better).",
      fields: ["rf_base", "rf_step", ...RISK_FACTORS.map((f) => `rf_${f}`)],
    },
    {
      title: "Required exit",
      hint: "Optional: the exit multiple needed to earn the required return.",
      fields: ["req_metric", "req_target", "req_years"],
    },
  ],
  private_funds: [
    { title: "LP cash flows", tables: ["cash_flows"] },
    { title: "Current NAV", fields: ["nav_date", "nav_value"] },
  ],
  hedge_fund: [
    { title: "Track record", fields: ["monthly_returns"] },
    { title: "Fees", fields: ["management_fee", "performance_fee", "risk_free_rate"] },
  ],
  real_estate: [
    {
      title: "Acquisition and operations",
      fields: ["purchase_price", "vacancy_pct", "hold_years", "noi_growth"],
    },
    {
      title: "Exit and discounting",
      fields: ["exit_cap_rate", "discount_rate", "sale_cost_pct"],
    },
    {
      title: "Financing",
      fields: ["ltv", "loan_rate", "amortisation_years", "closing_cost_pct"],
    },
    { title: "Income and expenses", tables: ["rent_lines", "expense_lines"] },
  ],
};

function initialForm(): FormValues {
  return Object.assign(
    {},
    ...(Object.keys(ALTV_SPECS) as AltvAnalysis[]).map((a) =>
      initialValues(a, ALTV_SPECS[a]),
    ),
  );
}

function useDebounced(value: string, ms: number): string {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
}

const usd = (v: number | null) => (v == null ? "—" : `$${formatNumber(v, 0)}`);
const usdM = (v: number | null) => (v == null ? "—" : `$${formatNumber(v, 2)}m`);
const pct = (v: number | null, signed = false) =>
  v == null ? "—" : formatPct(v, 1, signed);
const mult = (v: number | null) => (v == null ? "—" : `${v.toFixed(2)}x`);

const SOURCE = "your inputs (modelled)";

interface Envelope {
  status?: string;
  analysis?: string;
  reason?: string;
  as_of?: string;
  result?: Record<string, unknown>;
}

function Stat({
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

function StatRow({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
        gap: 8,
        minWidth: 0,
      }}
    >
      {children}
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div role="status" style={{ fontSize: 12, color: "var(--warn)" }}>
      {children}
    </div>
  );
}

/* ----------------------------------------------------------- Startup */

interface MethodRow {
  method: string;
  pre_money: number | null;
  status: string;
  reason: string | null;
}

function StartupView({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const methods: MethodRow[] = arr(result.methods).map((m) => ({
    method: String(m.method ?? ""),
    pre_money: num(m.pre_money),
    status: String(m.status ?? ""),
    reason: typeof m.reason === "string" ? m.reason : null,
  }));
  const consensus = obj(result.consensus_pre_money);
  const required = obj(result.required_exit);
  const used = methods.filter((m) => m.status === "ok" && m.pre_money != null);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Consensus median"
          value={usdM(num(consensus.median))}
          caption={`pre-money, ${String(consensus.methods_used ?? 0)} methods`}
        />
        <Stat label="Consensus low" value={usdM(num(consensus.low))} caption="pre-money" />
        <Stat
          label="Consensus high"
          value={usdM(num(consensus.high))}
          caption="pre-money"
        />
        <Stat
          label="Required exit value"
          value={usdM(num(required.required_exit_value))}
          caption={
            num(required.required_exit_multiple_x) == null
              ? "enter the exit revenue"
              : `${mult(num(required.required_exit_multiple_x))} exit revenue`
          }
        />
      </StatRow>
      {used.length > 0 && (
        <BarChart
          title="Pre-money by method"
          subtitle="Methods that returned a value; a method without inputs is not drawn"
          categories={methods.map((m) => METHOD_LABEL[m.method] ?? m.method)}
          series={[
            {
              id: "pre",
              label: "Pre-money $m",
              values: methods.map((m) => (m.status === "ok" ? m.pre_money : null)),
            },
          ]}
          height={200}
          source={SOURCE}
          asOf={asOf}
          exportName="altv-startup-methods"
        />
      )}
      <DataGrid<MethodRow>
        columns={[
          {
            key: "method",
            header: "Method",
            render: (r) => METHOD_LABEL[r.method] ?? r.method,
          },
          {
            key: "pre_money",
            header: "Pre-money $m",
            align: "right",
            numeric: true,
            render: (r) => (r.pre_money == null ? "—" : formatNumber(r.pre_money, 2)),
          },
          {
            key: "status",
            header: "Status",
            render: (r) => (r.status === "ok" ? "used" : r.status.replace(/_/g, " ")),
          },
          { key: "reason", header: "Reason", render: (r) => r.reason ?? "" },
        ]}
        rows={methods}
        rowKey={(r) => r.method}
        density="compact"
        ariaLabel="Startup valuation methods"
      />
    </div>
  );
}

/* ------------------------------------------------------- Private funds */

function FundsView({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const ladder = arr(result.ladder);
  const points = ladder
    .map((r) => ({ t: Date.parse(String(r.date)), v: num(r.cumulative_net) }))
    .filter((p) => Number.isFinite(p.t));
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="IRR"
          value={pct(num(result.irr))}
          caption="dated flows, ACT/365"
          tone={
            num(result.irr) != null && (num(result.irr) as number) < 0
              ? "negative"
              : "positive"
          }
        />
        <Stat
          label="TVPI"
          value={mult(num(result.tvpi_x))}
          caption="(distributions + NAV) / paid-in"
        />
        <Stat
          label="DPI"
          value={mult(num(result.dpi_x))}
          caption="distributions / paid-in"
        />
        <Stat label="RVPI" value={mult(num(result.rvpi_x))} caption="NAV / paid-in" />
      </StatRow>
      <StatRow>
        <Stat label="Paid-in" value={usdM(num(result.paid_in))} />
        <Stat label="Distributions" value={usdM(num(result.distributions))} />
        <Stat
          label="NAV"
          value={usdM(num(result.nav))}
          caption={result.nav_date ? `as of ${String(result.nav_date)}` : "not supplied"}
        />
      </StatRow>
      {points.length > 0 && (
        <TimeSeriesChart
          title="Cumulative net cash flow"
          subtitle="Contributions and distributions, with NAV as a terminal value"
          series={[
            {
              id: "cum",
              label: "Cumulative net",
              points: points.map((p) => ({ t: p.t, v: p.v })),
            },
          ]}
          height={240}
          source={SOURCE}
          asOf={asOf}
          exportName="altv-fund-ladder"
        />
      )}
      <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
        {String(result.rule ?? "")}
      </p>
    </div>
  );
}

/* ----------------------------------------------------------- Hedge */

interface StatsRow {
  metric: string;
  gross: number | null;
  net: number | null;
  drag: number | null;
  kind: "pct" | "num";
}

function HedgeView({
  result,
  gross,
  asOf,
}: {
  result: Record<string, unknown>;
  gross: number[];
  asOf: string | null;
}) {
  const g = obj(result.gross);
  const n = obj(result.net);
  const drag = obj(result.fee_drag);
  const net = (Array.isArray(result.net_returns) ? result.net_returns : []) as number[];
  const rows: StatsRow[] = [
    {
      metric: "CAGR",
      gross: num(g.cagr),
      net: num(n.cagr),
      drag: num(drag.cagr),
      kind: "pct",
    },
    {
      metric: "Volatility",
      gross: num(g.volatility),
      net: num(n.volatility),
      drag: num(drag.volatility),
      kind: "pct",
    },
    {
      metric: "Sharpe ratio",
      gross: num(g.sharpe),
      net: num(n.sharpe),
      drag: num(drag.sharpe),
      kind: "num",
    },
    {
      metric: "Max drawdown",
      gross: num(g.max_drawdown),
      net: num(n.max_drawdown),
      drag: num(drag.max_drawdown),
      kind: "pct",
    },
  ];
  const cats = net.map((_, i) => `M${i + 1}`);
  const grossSeries = gross.slice(0, net.length);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      {result.short_history === true && (
        <Notice>Fewer than 12 monthly returns: the statistics are indicative only.</Notice>
      )}
      <StatRow>
        <Stat
          label="Net CAGR"
          value={pct(num(n.cagr))}
          caption={`gross ${pct(num(g.cagr))}`}
        />
        <Stat
          label="Fee drag"
          value={pct(num(drag.cagr))}
          caption="CAGR points lost to fees"
        />
        <Stat
          label="Performance fees"
          value={pct(num(result.total_performance_fees))}
          caption="total, % of starting NAV"
        />
        <Stat
          label="Ending NAV net"
          value={mult(num(result.ending_nav_net))}
          caption={`gross ${mult(num(result.ending_nav_gross))}`}
        />
      </StatRow>
      {cats.length > 0 && grossSeries.length === net.length && (
        <BarChart
          title="Monthly returns, gross and net"
          subtitle="Net of the management fee and the performance fee above the high-water mark"
          categories={cats}
          series={[
            { id: "gross", label: "Gross", values: grossSeries },
            { id: "net", label: "Net", values: net },
          ]}
          valueFormat={{ multiplier: 100, suffix: "%", decimals: 2 }}
          height={220}
          source={SOURCE}
          asOf={asOf}
          exportName="altv-hedge-returns"
        />
      )}
      <DataGrid<StatsRow>
        columns={[
          { key: "metric", header: "Statistic" },
          {
            key: "gross",
            header: "Gross",
            align: "right",
            numeric: true,
            render: (r) =>
              r.kind === "pct"
                ? pct(r.gross)
                : num(r.gross) == null
                  ? "—"
                  : formatNumber(r.gross, 2),
          },
          {
            key: "net",
            header: "Net",
            align: "right",
            numeric: true,
            render: (r) =>
              r.kind === "pct"
                ? pct(r.net)
                : num(r.net) == null
                  ? "—"
                  : formatNumber(r.net, 2),
          },
          {
            key: "drag",
            header: "Fee drag",
            align: "right",
            numeric: true,
            render: (r) =>
              r.kind === "pct"
                ? pct(r.drag)
                : num(r.drag) == null
                  ? "—"
                  : formatNumber(r.drag, 2),
          },
        ]}
        rows={rows}
        rowKey={(r) => r.metric}
        density="compact"
        ariaLabel="Gross and net statistics"
      />
    </div>
  );
}

/* ------------------------------------------------------ Real estate */

function RealEstateView({
  result,
  asOf,
}: {
  result: Record<string, unknown>;
  asOf: string | null;
}) {
  const schedule = arr(result.schedule);
  const coc = Array.isArray(result.cash_on_cash_by_year)
    ? (result.cash_on_cash_by_year as (number | null)[])
    : [];
  const warnings = Array.isArray(result.warnings) ? (result.warnings as string[]) : [];
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      {warnings.length > 0 && <Notice>{warnings.join(" · ")}</Notice>}
      <StatRow>
        <Stat
          label="NOI, year one"
          value={usd(num(result.noi))}
          caption={`effective rent ${usd(num(result.effective_rent))}`}
        />
        <Stat label="Going-in cap rate" value={pct(num(result.going_in_cap_rate))} />
        <Stat
          label="DCF value"
          value={usd(num(result.dcf_value))}
          caption="present value of NOI and reversion"
        />
        <Stat
          label="DCF against price"
          value={pct(num(result.dcf_value_vs_price_pct), true)}
          tone={
            num(result.dcf_value_vs_price_pct) != null &&
            (num(result.dcf_value_vs_price_pct) as number) < 0
              ? "negative"
              : "positive"
          }
        />
      </StatRow>
      <StatRow>
        <Stat
          label="Loan"
          value={usd(num(result.loan_amount))}
          caption={`debt service ${usd(num(result.annual_debt_service))} a year`}
        />
        <Stat label="Equity invested" value={usd(num(result.equity_invested))} />
        <Stat
          label="Minimum DSCR"
          value={mult(num(result.dscr_min_x))}
          caption="NOI over debt service"
        />
        <Stat label="Cash-on-cash, year one" value={pct(coc.length > 0 ? coc[0] : null)} />
      </StatRow>
      {schedule.length > 0 && (
        <BarChart
          title="Cash flow after debt service"
          categories={schedule.map((s) => `Y${String(s.year)}`)}
          series={[
            {
              id: "cf",
              label: "Cash flow after debt",
              values: schedule.map((s) => num(s.cash_flow_after_debt)),
            },
          ]}
          colorBySign
          height={200}
          source={SOURCE}
          asOf={asOf}
          exportName="altv-real-estate-cashflow"
        />
      )}
      <DataGrid<Record<string, unknown>>
        columns={[
          { key: "year", header: "Year", align: "right", numeric: true },
          {
            key: "noi",
            header: "NOI",
            align: "right",
            numeric: true,
            render: (r) => usd(num(r.noi)),
          },
          {
            key: "debt_service",
            header: "Debt service",
            align: "right",
            numeric: true,
            render: (r) => usd(num(r.debt_service)),
          },
          {
            key: "cash_flow_after_debt",
            header: "Cash flow",
            align: "right",
            numeric: true,
            render: (r) => usd(num(r.cash_flow_after_debt)),
          },
          {
            key: "dscr_x",
            header: "DSCR",
            align: "right",
            numeric: true,
            render: (r) => mult(num(r.dscr_x)),
          },
          {
            key: "loan_balance",
            header: "Loan balance",
            align: "right",
            numeric: true,
            render: (r) => usd(num(r.loan_balance)),
          },
        ]}
        rows={schedule}
        rowKey={(r) => String(r.year)}
        density="compact"
        ariaLabel="Real estate schedule"
      />
    </div>
  );
}

/* --------------------------------------------------------------- CSV */

function csvFor(
  analysis: AltvAnalysis,
  result: Record<string, unknown>,
  gross: number[],
): { filename: string; header: string[]; rows: (string | number | null)[][] } | null {
  if (analysis === "startup") {
    return {
      filename: "altv-startup",
      header: ["Method", "Pre-money $m", "Status", "Reason"],
      rows: arr(result.methods).map((m) => [
        String(m.method ?? ""),
        num(m.pre_money),
        String(m.status ?? ""),
        typeof m.reason === "string" ? m.reason : null,
      ]),
    };
  }
  if (analysis === "private_funds") {
    return {
      filename: "altv-fund-ladder",
      header: ["Date", "Amount", "Cumulative net"],
      rows: arr(result.ladder).map((r) => [
        String(r.date ?? ""),
        num(r.amount),
        num(r.cumulative_net),
      ]),
    };
  }
  if (analysis === "hedge_fund") {
    const net = (Array.isArray(result.net_returns) ? result.net_returns : []) as number[];
    return {
      filename: "altv-hedge-returns",
      header: ["Month", "Gross return", "Net return"],
      rows: net.map((v, i) => [`M${i + 1}`, gross[i] ?? null, v]),
    };
  }
  return {
    filename: "altv-real-estate-schedule",
    header: ["Year", "NOI", "Debt service", "Cash flow after debt", "DSCR", "Loan balance"],
    rows: arr(result.schedule).map((r) => [
      num(r.year),
      num(r.noi),
      num(r.debt_service),
      num(r.cash_flow_after_debt),
      num(r.dscr_x),
      num(r.loan_balance),
    ]),
  };
}

/* -------------------------------------------------------------- Pane */

export function ALTVPane({ code }: FunctionPaneProps) {
  const [tab, setTab] = useState<AltvTab>("startup");
  const [values, setValues] = useState<FormValues>(initialForm);

  const spec: FormSpec = ALTV_SPECS[tab];
  const built = useMemo(() => {
    const { payload, errors } = buildPayload(tab, spec, values);
    return {
      errors,
      params: { analysis: tab, payload: JSON.stringify(payload) } as Record<
        string,
        unknown
      >,
      payload,
    };
  }, [tab, spec, values]);

  const paramsKey = payloadKey(built.params);
  const debouncedKey = useDebounced(paramsKey, 300);
  const debouncedParams = useMemo(
    () => JSON.parse(debouncedKey) as Record<string, unknown>,
    [debouncedKey],
  );
  const enabled = built.errors.length === 0;

  const { state, data, error, refetch } = useFunction<Envelope>({
    code,
    params: debouncedParams,
    enabled,
    autoRefreshMs: false,
  });

  const env = data?.data;
  const stale = !!env?.analysis && env.analysis !== tab;
  const result = obj(env?.result);
  const asOf = env?.as_of ?? null;
  const gross = Array.isArray(built.payload.monthly_returns)
    ? (built.payload.monthly_returns as number[])
    : [];
  const csv = env && env.status === "ok" ? csvFor(tab, result, gross) : null;

  const sections = SECTIONS[tab];
  const fieldById = new Map(spec.fields.map((f) => [f.id, f] as const));
  const tableById = new Map(spec.tables.map((t) => [t.id, t] as const));

  const setField = (id: string, v: string) =>
    setValues((prev) => withField(prev, tab, id, v));
  const setRows = (id: string, rows: Row[]) =>
    setValues((prev) => withRows(prev, tab, id, rows));

  const body = (): ReactNode => {
    if (!enabled || !env || stale) return null;
    if (env.status === "input_error")
      return <Notice>{env.reason ?? "An input is missing or invalid."}</Notice>;
    switch (tab) {
      case "startup":
        return <StartupView result={result} asOf={asOf} />;
      case "private_funds":
        return <FundsView result={result} asOf={asOf} />;
      case "hedge_fund":
        return <HedgeView result={result} gross={gross} asOf={asOf} />;
      default:
        return <RealEstateView result={result} asOf={asOf} />;
    }
  };

  const onExport = () => {
    if (!csv) return;
    downloadCsv(csv.filename, csv.header, csv.rows, { source: SOURCE, asOf });
  };

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Alternatives Analyser"
          subtitle="Startup, private fund, hedge fund and real estate analysis on your inputs. Defaults are placeholders, not market data."
          trailing={
            <button
              type="button"
              className="btn btn--ghost"
              onClick={onExport}
              disabled={!csv}
              title="Download the table as CSV"
              aria-label="Download the table as CSV"
            >
              CSV
            </button>
          }
        />
        <PaneBody>
          <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
            <Tabs
              items={TABS}
              active={tab}
              onChange={(id) => setTab(id as AltvTab)}
              ariaLabel="Alternatives analyses"
            />
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 320px), 1fr))",
                gap: 16,
                alignItems: "start",
                minWidth: 0,
              }}
            >
              <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
                {sections.map((section) => (
                  <FormSection
                    key={section.title}
                    title={section.title}
                    hint={section.hint}
                  >
                    {section.fields && section.fields.length > 0 && (
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns:
                            "repeat(auto-fill, minmax(min(100%, 200px), 1fr))",
                          gap: 8,
                        }}
                      >
                        {section.fields.map((id) => {
                          const f = fieldById.get(id);
                          if (!f) return null;
                          return (
                            <FieldControl
                              key={formKey(tab, id)}
                              spec={f}
                              value={fieldValue(tab, values, id)}
                              onChange={(next) => setField(id, next)}
                            />
                          );
                        })}
                      </div>
                    )}
                    {section.tables?.map((id) => {
                      const t = tableById.get(id);
                      if (!t) return null;
                      return (
                        <RowsEditor
                          key={formKey(tab, id)}
                          spec={t}
                          rows={tableRows(tab, values, id)}
                          onChange={(next) => setRows(id, next)}
                        />
                      );
                    })}
                  </FormSection>
                ))}
                <InputErrors errors={built.errors} />
              </div>
              <div style={{ minWidth: 0 }}>
                {enabled ? (
                  <PaneState
                    state={state === "idle" || stale ? "loading" : state}
                    error={error}
                    empty={false}
                    onRetry={refetch}
                    retryLabel="Retry"
                  >
                    {body()}
                  </PaneState>
                ) : (
                  <Notice>Fill in the highlighted inputs to run this analysis.</Notice>
                )}
              </div>
            </div>
          </div>
        </PaneBody>
        <PaneFooter>{`Source: ${SOURCE} · as of ${asOf ?? "—"} · no market data is fetched`}</PaneFooter>
      </Pane>
    </div>
  );
}
