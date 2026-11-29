/**
 * SWPM — Swap Manager (plain-vanilla interest-rate swap pricer).
 *
 * Values a fixed-for-floating swap on the FRED Treasury par-yield curve. The
 * headline numbers are the swap value to the chosen side, the par rate, the
 * fixed and floating leg PVs and DV01. Three tabs group the detail: the leg PV
 * chart with DV01 by leg, the fixed and floating cash-flow schedules, and the
 * curve (zero and par) with its table.
 *
 * Data honesty: the curve is a Treasury proxy, never a dealer OIS curve, and
 * the footer says so with the as-of date. The fixed rate is sent only once the
 * user enters it, so the swap value and fixed leg are never shown from a
 * prefilled number. Missing values are em-dashes. A provider outage or an
 * invalid input shows the backend's reason, not a model value.
 */
import { useMemo } from "react";
import {
  DataGrid,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  StatCard,
  StatusDivider,
  StatusSection,
  Tabs,
  type DataGridColumn,
} from "@/design-system";
import { BarChart, TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentNumber, usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  epochAfterAsOf,
  fmtMoney,
  fmtNum,
  fmtPercent,
  RatesNotice,
  RatesNumField,
  ratesInputRowStyle,
  ratesKpiGridStyle,
  ratesMonoStyle,
  ratesMuteStyle,
  ratesTabBarStyle,
  signTone,
} from "./rates-shared";

/* ── payload types ─────────────────────────────────────────────────── */

interface ScheduleRow {
  period?: number;
  end_years?: number;
  pay_date?: string | null;
  accrual?: number;
  discount_factor?: number;
  fixed_rate_pct?: number | null;
  fixed_cashflow?: number | null;
  fixed_pv?: number | null;
  rate_pct?: number | null;
  rate_source?: string;
  float_cashflow?: number | null;
  float_pv?: number | null;
}

interface CurveRow {
  tenor?: string;
  tenor_years?: number;
  par_yield_pct?: number | null;
  zero_rate_pct?: number | null;
  discount_factor?: number;
  as_of?: string | null;
}

interface SwpmData {
  status?: string;
  reason?: string;
  missing_inputs?: string[];
  next_actions?: string[];
  as_of?: string | null;
  curve_basis?: string;
  direction?: string;
  pay_or_receive?: string;
  tenor_years?: number;
  swap_value?: number | null;
  par_swap_rate?: number | null;
  fixed_leg_pv?: number | null;
  floating_leg_pv?: number | null;
  first_floating_fixing?: {
    source?: string;
    value_pct?: number | null;
    as_of?: string | null;
  };
  dv01?: {
    position?: number | null;
    fixed_leg?: number | null;
    floating_leg?: number | null;
    unit?: string;
  };
  fixed_schedule?: ScheduleRow[];
  floating_schedule?: ScheduleRow[];
  curve?: CurveRow[];
}

/* ── controls ──────────────────────────────────────────────────────── */

type Side = "payer" | "receiver";
type Tab = "valuation" | "cash" | "curve";
type Schedule = "fixed" | "floating";

const SIDE_OPTIONS = [
  { value: "payer" as const, label: "PAYER" },
  { value: "receiver" as const, label: "RECEIVER" },
];
const TAB_ITEMS: { id: Tab; label: string }[] = [
  { id: "valuation", label: "Valuation" },
  { id: "cash", label: "Cash flows" },
  { id: "curve", label: "Curve" },
];
const SCHEDULE_OPTIONS = [
  { value: "fixed" as const, label: "FIXED LEG" },
  { value: "floating" as const, label: "FLOATING LEG" },
];
const FIXED_FREQ_OPTIONS = [
  { value: "1", label: "ANNUAL" },
  { value: "2", label: "SEMI" },
];
const FLOAT_FREQ_OPTIONS = [
  { value: "1", label: "ANNUAL" },
  { value: "2", label: "SEMI" },
  { value: "4", label: "QTR" },
  { value: "12", label: "MONTHLY" },
];
const SOFR_OPTIONS = [
  { value: "on" as const, label: "SOFR ON" },
  { value: "off" as const, label: "SOFR OFF" },
];

export function SWPMPane({ code }: FunctionPaneProps) {
  const [side, setSide] = usePersistentOption<Side>(
    "showme.swpm.side",
    ["payer", "receiver"],
    "payer",
  );
  const [tenorYears, setTenorYears] = usePersistentNumber("showme.swpm.tenor", 5);
  const [notionalValue, setNotionalValue] = usePersistentNumber(
    "showme.swpm.notional",
    10_000_000,
  );
  const [fixedValue, setFixedValue] = usePersistentNumber("showme.swpm.fixed", 0);
  const [fixedSet, setFixedSet] = usePersistentOption<"0" | "1">(
    "showme.swpm.fixed.set",
    ["0", "1"],
    "0",
  );
  const [fixedFreq, setFixedFreq] = usePersistentOption<string>(
    "showme.swpm.fixed.freq",
    ["1", "2"],
    "2",
  );
  const [floatFreq, setFloatFreq] = usePersistentOption<string>(
    "showme.swpm.float.freq",
    ["1", "2", "4", "12"],
    "4",
  );
  const [sofr, setSofr] = usePersistentOption<"on" | "off">(
    "showme.swpm.sofr",
    ["on", "off"],
    "on",
  );
  const [tab, setTab] = usePersistentOption<Tab>(
    "showme.swpm.tab",
    ["valuation", "cash", "curve"],
    "valuation",
  );
  const [scheduleLeg, setScheduleLeg] = usePersistentOption<Schedule>(
    "showme.swpm.schedule",
    ["fixed", "floating"],
    "fixed",
  );

  // The fixed rate is sent only after the user enters it; until then the
  // backend returns input_required with the par rate and the floating leg.
  const sentFixed = fixedSet === "1" && Number.isFinite(fixedValue) ? fixedValue : null;

  const { state, data, error, refetch } = useFunction<SwpmData>({
    code,
    params: {
      tenor_years: tenorYears,
      notional: notionalValue,
      direction: side,
      fixed_frequency: Number(fixedFreq),
      float_frequency: Number(floatFreq),
      use_sofr: sofr === "on",
      ...(sentFixed != null ? { fixed_rate_pct: sentFixed } : {}),
    },
  });
  const payload = data?.data;
  const status = payload?.status;
  const isUnavailable = status === "provider_unavailable";
  const isInvalid = status === "input_error";
  const isInputRequired = status === "input_required";
  const asOf = payload?.as_of ?? null;
  const basisLine =
    payload?.curve_basis ?? "Treasury par-yield proxy (not a dealer OIS curve)";

  const legRows = useMemo(() => {
    const rows =
      scheduleLeg === "fixed"
        ? (payload?.fixed_schedule ?? [])
        : (payload?.floating_schedule ?? []);
    return rows;
  }, [payload, scheduleLeg]);

  const scheduleColumns = useMemo<DataGridColumn<ScheduleRow>[]>(
    () => [
      {
        key: "period",
        header: "#",
        width: 48,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{r.period ?? "—"}</span>,
      },
      {
        key: "pay_date",
        header: "Pay date",
        width: 108,
        sortable: true,
        render: (r) => <span style={ratesMuteStyle}>{r.pay_date ?? "—"}</span>,
      },
      {
        key: "end_years",
        header: "Years",
        width: 72,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtNum(r.end_years, 2)}</span>,
      },
      {
        key: "accrual",
        header: "Accrual",
        width: 84,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtNum(r.accrual, 4)}</span>,
      },
      {
        key: "rate",
        header: "Rate",
        width: 96,
        numeric: true,
        sortable: true,
        render: (r) => (
          <span style={ratesMonoStyle}>
            {scheduleLeg === "fixed"
              ? fmtPercent(r.fixed_rate_pct, 4)
              : fmtPercent(r.rate_pct, 4)}
          </span>
        ),
      },
      {
        key: "cashflow",
        header: "Cash flow",
        width: 120,
        numeric: true,
        sortable: true,
        render: (r) => (
          <span style={ratesMonoStyle}>
            {fmtMoney(scheduleLeg === "fixed" ? r.fixed_cashflow : r.float_cashflow)}
          </span>
        ),
      },
      {
        key: "discount_factor",
        header: "DF",
        width: 84,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtNum(r.discount_factor, 6)}</span>,
      },
      {
        key: "pv",
        header: "PV",
        width: 120,
        numeric: true,
        sortable: true,
        render: (r) => (
          <span style={ratesMonoStyle}>
            {fmtMoney(scheduleLeg === "fixed" ? r.fixed_pv : r.float_pv)}
          </span>
        ),
      },
      {
        key: "rate_source",
        header: "Rate source",
        width: 132,
        render: (r) => (
          <span style={ratesMuteStyle}>
            {scheduleLeg === "floating"
              ? r.rate_source === "sofr_fixing"
                ? "SOFR fixing"
                : "curve forward"
              : "contract rate"}
          </span>
        ),
      },
    ],
    [scheduleLeg],
  );

  const curveRows = useMemo(() => payload?.curve ?? [], [payload]);
  const curveColumns = useMemo<DataGridColumn<CurveRow>[]>(
    () => [
      {
        key: "tenor",
        header: "Tenor",
        width: 72,
        render: (r) => <span style={ratesMonoStyle}>{r.tenor ?? "—"}</span>,
      },
      {
        key: "par_yield_pct",
        header: "Par yield",
        width: 108,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtPercent(r.par_yield_pct, 4)}</span>,
      },
      {
        key: "zero_rate_pct",
        header: "Zero rate",
        width: 108,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtPercent(r.zero_rate_pct, 4)}</span>,
      },
      {
        key: "discount_factor",
        header: "DF",
        width: 96,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtNum(r.discount_factor, 6)}</span>,
      },
      {
        key: "as_of",
        header: "Observed",
        width: 108,
        render: (r) => <span style={ratesMuteStyle}>{r.as_of ?? "—"}</span>,
      },
    ],
    [],
  );

  const curveSeries = useMemo<TsSeries[]>(() => {
    const zero: TsSeries = {
      id: "zero",
      label: "Zero rate",
      kind: "line",
      color: "var(--accent)",
      points: curveRows.flatMap((r) => {
        const t = epochAfterAsOf(asOf, r.tenor_years ?? NaN);
        return t != null && r.zero_rate_pct != null ? [{ t, v: r.zero_rate_pct }] : [];
      }),
    };
    const par: TsSeries = {
      id: "par",
      label: "Par yield",
      kind: "scatter",
      color: "var(--text-mute)",
      points: curveRows.flatMap((r) => {
        const t = epochAfterAsOf(asOf, r.tenor_years ?? NaN);
        return t != null && r.par_yield_pct != null ? [{ t, v: r.par_yield_pct }] : [];
      }),
    };
    return [zero, par];
  }, [curveRows, asOf]);

  const legBars = useMemo(
    () => ({
      categories: ["Fixed leg", "Floating leg"],
      series: [
        {
          id: "pv",
          label: "PV",
          values: [payload?.fixed_leg_pv ?? null, payload?.floating_leg_pv ?? null],
        },
      ],
    }),
    [payload?.fixed_leg_pv, payload?.floating_leg_pv],
  );

  const legTableRows = useMemo(
    () => [
      {
        leg: "Fixed leg",
        pv: payload?.fixed_leg_pv ?? null,
        dv01: payload?.dv01?.fixed_leg ?? null,
      },
      {
        leg: "Floating leg",
        pv: payload?.floating_leg_pv ?? null,
        dv01: payload?.dv01?.floating_leg ?? null,
      },
      {
        leg: "Position",
        pv: payload?.swap_value ?? null,
        dv01: payload?.dv01?.position ?? null,
      },
    ],
    [payload],
  );

  const legColumns = useMemo<DataGridColumn<(typeof legTableRows)[number]>[]>(
    () => [
      {
        key: "leg",
        header: "Leg",
        width: 140,
        render: (r) => <span style={ratesMonoStyle}>{r.leg}</span>,
      },
      {
        key: "pv",
        header: "PV",
        width: 160,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtMoney(r.pv, true)}</span>,
      },
      {
        key: "dv01",
        header: "DV01 per +1bp",
        width: 160,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtMoney(r.dv01, true)}</span>,
      },
    ],
    [],
  );

  const body = (
    <PaneState
      state={state}
      error={error}
      empty={isUnavailable || isInvalid}
      emptyTitle={isUnavailable ? "Treasury curve unavailable" : "Swap inputs are invalid"}
      emptyBody={payload?.reason ?? "The backend returned no curve for this swap."}
      onRetry={refetch}
    >
      <div className="u-grid-gap-14">
        {isInputRequired ? (
          <RatesNotice>
            <strong>Fixed rate not entered.</strong> The par rate and the floating leg are
            shown from the curve. The swap value and fixed leg need a fixed rate (percent),
            entered above.
          </RatesNotice>
        ) : null}
        <section style={ratesKpiGridStyle} aria-label="Swap valuation">
          <StatCard
            label="Swap value"
            value={fmtMoney(payload?.swap_value, true)}
            caption={payload?.pay_or_receive ?? "pay fixed / receive floating"}
            tone={signTone(payload?.swap_value)}
          />
          <StatCard
            label="Par rate"
            value={fmtPercent(payload?.par_swap_rate, 4)}
            caption="fixed rate at zero value"
            tone="neutral"
          />
          <StatCard
            label="Fixed leg PV"
            value={fmtMoney(payload?.fixed_leg_pv)}
            caption="needs fixed rate"
            tone="neutral"
          />
          <StatCard
            label="Floating leg PV"
            value={fmtMoney(payload?.floating_leg_pv)}
            caption="projected from curve"
            tone="neutral"
          />
          <StatCard
            label="DV01"
            value={fmtMoney(payload?.dv01?.position, true)}
            caption="position, per +1bp"
            tone={signTone(payload?.dv01?.position)}
          />
        </section>

        <Tabs
          items={TAB_ITEMS}
          active={tab}
          onChange={(id) => setTab(id as Tab)}
          variant="underline"
          ariaLabel="Swap views"
        />

        {tab === "valuation" ? (
          <div className="u-grid-gap-14">
            <BarChart
              categories={legBars.categories}
              series={legBars.series}
              valueFormat={{ decimals: 0 }}
              showValues="always"
              height={200}
              title="Leg present values"
              source="FRED Treasury par yields (DGS*)"
              asOf={asOf}
              note={basisLine}
              exportName="swpm-leg-pv"
              emptyText="Enter a fixed rate to see the fixed leg next to the floating leg."
              testId="swpm-leg-chart"
            />
            <DataGrid
              columns={legColumns}
              rows={legTableRows}
              rowKey={(r) => r.leg}
              density="compact"
              ariaLabel="Leg present values and DV01"
            />
          </div>
        ) : null}

        {tab === "cash" ? (
          <div className="u-grid-gap-14">
            <div style={ratesTabBarStyle}>
              <SegmentedControl<Schedule>
                label="Schedule"
                value={scheduleLeg}
                options={SCHEDULE_OPTIONS}
                onChange={(v) => setScheduleLeg(v)}
              />
            </div>
            <DataGrid
              columns={scheduleColumns}
              rows={legRows}
              rowKey={(r, i) => `${r.period ?? i}-${i}`}
              density="compact"
              ariaLabel={
                scheduleLeg === "fixed" ? "Fixed leg cash flows" : "Floating leg cash flows"
              }
              defaultSortKey="period"
              defaultSortDir="ascending"
              keyboardNavigable
            />
          </div>
        ) : null}

        {tab === "curve" ? (
          <div className="u-grid-gap-14">
            <TimeSeriesChart
              series={curveSeries}
              valueFormat={{ suffix: "%", decimals: 2 }}
              height={240}
              title="Treasury curve"
              source="FRED DGS* constant-maturity Treasury yields"
              asOf={asOf}
              note={basisLine}
              exportName="swpm-curve"
              emptyText="The curve has no observed tenors to chart."
              testId="swpm-curve-chart"
            />
            <DataGrid
              columns={curveColumns}
              rows={curveRows}
              rowKey={(r, i) => `${r.tenor ?? "t"}-${i}`}
              density="compact"
              ariaLabel="Treasury curve table"
              defaultSortKey="tenor"
              defaultSortDir="ascending"
            />
          </div>
        ) : null}
      </div>
    </PaneState>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Swap Manager"
          subtitle={`${side.toUpperCase()} · ${tenorYears}Y · ${asOf ? `curve as of ${asOf}` : "curve as-of pending"}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                Treasury proxy
              </Pill>
              <Pill
                tone={
                  isUnavailable || isInvalid || isInputRequired
                    ? "warn"
                    : status === "ok"
                      ? "positive"
                      : "muted"
                }
                variant="soft"
                withDot={status === "ok"}
              >
                {isUnavailable
                  ? "unavailable"
                  : isInvalid
                    ? "invalid"
                    : isInputRequired
                      ? "needs fixed rate"
                      : status === "ok"
                        ? "FRED live"
                        : "pending"}
              </Pill>
              <LoadStatePill state={state} status={status ?? "idle"} />
            </FunctionControlGroup>
          }
        />
        <div role="group" aria-label="Swap terms" style={ratesInputRowStyle}>
          <RatesNumField
            label="Notional"
            value={notionalValue}
            step={100000}
            min={1}
            width={132}
            ariaLabel="Swap notional"
            onChange={setNotionalValue}
          />
          <RatesNumField
            label="Tenor (y)"
            value={tenorYears}
            step={0.25}
            min={0.25}
            max={30}
            width={92}
            ariaLabel="Swap tenor in years"
            onChange={setTenorYears}
          />
          <RatesNumField
            label="Fixed rate %"
            value={sentFixed}
            step={0.01}
            min={-50}
            max={50}
            width={116}
            ariaLabel="Fixed rate percent"
            hint="Leave empty to see the par rate only."
            onChange={(v) => {
              setFixedValue(v);
              setFixedSet("1");
            }}
            onInvalid={() => setFixedSet("0")}
          />
          <SegmentedControl<Side>
            label="Side"
            value={side}
            options={SIDE_OPTIONS}
            onChange={(v) => setSide(v)}
          />
          <SegmentedControl<string>
            label="Fixed"
            value={fixedFreq}
            options={FIXED_FREQ_OPTIONS}
            onChange={(v) => setFixedFreq(String(v))}
          />
          <SegmentedControl<string>
            label="Float"
            value={floatFreq}
            options={FLOAT_FREQ_OPTIONS}
            onChange={(v) => setFloatFreq(String(v))}
          />
          <SegmentedControl<"on" | "off">
            label="SOFR"
            value={sofr}
            options={SOFR_OPTIONS}
            onChange={(v) => setSofr(v)}
          />
        </div>
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "—"} />
          <StatusDivider />
          <StatusSection label="as of" value={asOf ?? "—"} />
          <StatusDivider />
          <StatusSection
            label="sofr fixing"
            value={
              payload?.first_floating_fixing?.value_pct != null
                ? `${fmtNum(payload.first_floating_fixing.value_pct, 2)}%`
                : "curve"
            }
          />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}
