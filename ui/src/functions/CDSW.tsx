/**
 * CDSW — CDS Pricer (single-name credit default swap, protection buyer's view).
 *
 * Prices a CDS on the Treasury discount curve shared with SWPM. The headline
 * numbers are the upfront value (in points and currency), the par spread, the
 * risky PV01, the flat hazard rate and the survival to maturity. Tabs group the
 * survival curve, the discount curve and the method.
 *
 * Data honesty: the market spread and the recovery rate are never filled in. Both
 * start empty and are sent only after the user enters them; until then the
 * backend returns input_required and no price is shown. The hazard term structure
 * is flat, because only one spread is supplied, and the curve is a Treasury proxy.
 * The footer says both, with the as-of date.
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
import { TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentNumber, usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  epochAfterAsOf,
  fmtBps,
  fmtMoney,
  fmtNum,
  fmtPercent,
  RatesNotice,
  RatesNumField,
  ratesInputRowStyle,
  ratesKpiGridStyle,
  ratesMonoStyle,
  ratesMuteStyle,
  signTone,
} from "./rates-shared";

/* ── payload types ─────────────────────────────────────────────────── */

interface SurvivalRow {
  t_years?: number;
  date?: string | null;
  survival_pct?: number;
}

interface CurveRow {
  tenor?: string;
  tenor_years?: number;
  par_yield_pct?: number | null;
  zero_rate_pct?: number | null;
  discount_factor?: number;
  as_of?: string | null;
}

interface CdswData {
  status?: string;
  reason?: string;
  missing_inputs?: string[];
  next_actions?: string[];
  as_of?: string | null;
  curve_basis?: string;
  notional?: number;
  spread_bps?: number;
  recovery_pct?: number;
  coupon_bps?: number;
  maturity_years?: number;
  upfront_value?: number;
  upfront_points?: number;
  risky_pv01?: number;
  premium_leg_pv?: number;
  protection_leg_pv?: number;
  breakeven_spread_bps?: number | null;
  hazard_rate?: number;
  survival_probability?: number;
  premium_payments?: number;
  hazard_term_structure?: string;
  survival_curve?: SurvivalRow[];
  curve?: CurveRow[];
}

/* ── controls ──────────────────────────────────────────────────────── */

type Tab = "pricing" | "survival" | "curve";

const TAB_ITEMS: { id: Tab; label: string }[] = [
  { id: "pricing", label: "Pricing" },
  { id: "survival", label: "Survival" },
  { id: "curve", label: "Curve" },
];
const COUPON_OPTIONS = [
  { value: "100", label: "100 BP" },
  { value: "500", label: "500 BP" },
];

export function CDSWPane({ code }: FunctionPaneProps) {
  // Market inputs: never prefilled. A value is sent only once the user has set it.
  const [spreadBps, setSpreadBps] = usePersistentNumber("showme.cdsw.spread", 0);
  const [spreadSet, setSpreadSet] = usePersistentOption<"0" | "1">(
    "showme.cdsw.spread.set",
    ["0", "1"],
    "0",
  );
  const [recoveryPct, setRecoveryPct] = usePersistentNumber("showme.cdsw.recovery", 40);
  const [recoverySet, setRecoverySet] = usePersistentOption<"0" | "1">(
    "showme.cdsw.recovery.set",
    ["0", "1"],
    "0",
  );
  const [couponBps, setCouponBps] = usePersistentOption<string>(
    "showme.cdsw.coupon",
    ["100", "500"],
    "100",
  );
  const [maturity, setMaturity] = usePersistentNumber("showme.cdsw.maturity", 5);
  const [notional, setNotional] = usePersistentNumber("showme.cdsw.notional", 10_000_000);
  const [tab, setTab] = usePersistentOption<Tab>(
    "showme.cdsw.tab",
    ["pricing", "survival", "curve"],
    "pricing",
  );

  const sentSpread = spreadSet === "1" ? spreadBps : null;
  const sentRecovery = recoverySet === "1" ? recoveryPct : null;

  const { state, data, error, refetch } = useFunction<CdswData>({
    code,
    params: {
      coupon_bps: Number(couponBps),
      maturity_years: maturity,
      notional,
      ...(sentSpread != null ? { spread_bps: sentSpread } : {}),
      ...(sentRecovery != null ? { recovery_pct: sentRecovery } : {}),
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

  const survivalSeries = useMemo<TsSeries[]>(
    () => [
      {
        id: "survival",
        label: "Survival probability",
        kind: "line",
        color: "var(--accent)",
        points: (payload?.survival_curve ?? []).flatMap((r) => {
          const t = epochAfterAsOf(asOf, r.t_years ?? NaN);
          return t != null && r.survival_pct != null ? [{ t, v: r.survival_pct }] : [];
        }),
      },
    ],
    [payload, asOf],
  );

  const survivalRows = payload?.survival_curve ?? [];
  const survivalColumns = useMemo<DataGridColumn<SurvivalRow>[]>(
    () => [
      {
        key: "t_years",
        header: "Years",
        width: 84,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtNum(r.t_years, 2)}</span>,
      },
      {
        key: "date",
        header: "Date",
        width: 120,
        sortable: true,
        render: (r) => <span style={ratesMuteStyle}>{r.date ?? "—"}</span>,
      },
      {
        key: "survival_pct",
        header: "Survival",
        width: 120,
        numeric: true,
        sortable: true,
        render: (r) => <span style={ratesMonoStyle}>{fmtPercent(r.survival_pct, 4)}</span>,
      },
    ],
    [],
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
    ],
    [],
  );

  const curveSeries = useMemo<TsSeries[]>(
    () => [
      {
        id: "zero",
        label: "Zero rate",
        kind: "line",
        color: "var(--accent)",
        points: curveRows.flatMap((r) => {
          const t = epochAfterAsOf(asOf, r.tenor_years ?? NaN);
          return t != null && r.zero_rate_pct != null ? [{ t, v: r.zero_rate_pct }] : [];
        }),
      },
    ],
    [curveRows, asOf],
  );

  const body = (
    <PaneState
      state={state}
      error={error}
      empty={isUnavailable || isInvalid}
      emptyTitle={isUnavailable ? "Discount curve unavailable" : "CDS inputs are invalid"}
      emptyBody={payload?.reason ?? "The backend returned no CDS price."}
      onRetry={refetch}
    >
      <div className="u-grid-gap-14">
        {isInputRequired ? (
          <RatesNotice>
            <strong>Market spread and recovery are required.</strong> No CDS is priced
            without them. Enter the flat spread in basis points and the recovery rate in
            percent above.
          </RatesNotice>
        ) : null}
        <section style={ratesKpiGridStyle} aria-label="CDS valuation">
          <StatCard
            label="Upfront"
            value={
              payload?.upfront_points != null
                ? `${fmtNum(payload.upfront_points, 4)} pts`
                : "—"
            }
            caption="to protection buyer, % of notional"
            tone={signTone(payload?.upfront_value)}
          />
          <StatCard
            label="Value to buyer"
            value={fmtMoney(payload?.upfront_value, true)}
            caption="positive = buyer receives"
            tone={signTone(payload?.upfront_value)}
          />
          <StatCard
            label="Par spread"
            value={fmtBps(payload?.breakeven_spread_bps)}
            caption="model, at zero value"
            tone="neutral"
          />
          <StatCard
            label="Risky PV01"
            value={fmtMoney(payload?.risky_pv01)}
            caption="per 1bp of coupon"
            tone="neutral"
          />
          <StatCard
            label="Hazard rate"
            value={payload?.hazard_rate != null ? fmtPercent(payload.hazard_rate, 4) : "—"}
            caption="flat, per year"
            tone="neutral"
          />
        </section>

        <Tabs
          items={TAB_ITEMS}
          active={tab}
          onChange={(id) => setTab(id as Tab)}
          variant="underline"
          ariaLabel="CDS views"
        />

        {tab === "pricing" ? (
          <div className="u-grid-gap-14">
            <section aria-label="CDS legs" style={ratesKpiGridStyle}>
              <StatCard
                label="Premium leg PV"
                value={fmtMoney(payload?.premium_leg_pv)}
                caption="contract coupon"
                tone="neutral"
              />
              <StatCard
                label="Protection leg PV"
                value={fmtMoney(payload?.protection_leg_pv)}
                caption="(1 - recovery) on default"
                tone="neutral"
              />
              <StatCard
                label="Survival to maturity"
                value={
                  payload?.survival_probability != null
                    ? fmtPercent(payload.survival_probability, 2)
                    : "—"
                }
                caption={
                  payload?.hazard_term_structure === "flat" ? "flat hazard" : "model"
                }
                tone="neutral"
              />
            </section>
            <p className="u-text-mute" style={ratesMuteStyle}>
              Quarterly premiums with accrual on default. The protection leg is discounted
              at each quarter midpoint. Hazard is calibrated so the model par spread equals
              the market spread you enter.
            </p>
          </div>
        ) : null}

        {tab === "survival" ? (
          <div className="u-grid-gap-14">
            <TimeSeriesChart
              series={survivalSeries}
              valueFormat={{ suffix: "%", decimals: 2 }}
              height={220}
              title="Survival probability"
              source="Flat hazard calibrated to the market spread"
              asOf={asOf}
              note={basisLine}
              exportName="cdsw-survival"
              emptyText="Enter a market spread and recovery to see the survival curve."
              testId="cdsw-survival-chart"
            />
            <DataGrid
              columns={survivalColumns}
              rows={survivalRows}
              rowKey={(r, i) => `${r.t_years ?? i}-${i}`}
              density="compact"
              ariaLabel="Survival curve table"
              defaultSortKey="t_years"
              defaultSortDir="ascending"
            />
          </div>
        ) : null}

        {tab === "curve" ? (
          <div className="u-grid-gap-14">
            <TimeSeriesChart
              series={curveSeries}
              valueFormat={{ suffix: "%", decimals: 2 }}
              height={220}
              title="Discount curve (zero rate)"
              source="FRED DGS* constant-maturity Treasury yields"
              asOf={asOf}
              note={basisLine}
              exportName="cdsw-curve"
              emptyText="The discount curve has no observed tenors to chart."
              testId="cdsw-curve-chart"
            />
            <DataGrid
              columns={curveColumns}
              rows={curveRows}
              rowKey={(r, i) => `${r.tenor ?? "t"}-${i}`}
              density="compact"
              ariaLabel="Discount curve table"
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
          title="CDS Pricer"
          subtitle={`protection buyer · ${maturity}Y · ${asOf ? `curve as of ${asOf}` : "curve as-of pending"}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                flat hazard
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
                      ? "needs spread"
                      : status === "ok"
                        ? "priced"
                        : "pending"}
              </Pill>
              <LoadStatePill state={state} status={status ?? "idle"} />
            </FunctionControlGroup>
          }
        />
        <div role="group" aria-label="CDS terms" style={ratesInputRowStyle}>
          <RatesNumField
            label="Market spread (bp)"
            value={sentSpread}
            step={1}
            min={0}
            max={20000}
            width={140}
            ariaLabel="Market CDS spread in basis points"
            onChange={(v) => {
              setSpreadBps(v);
              setSpreadSet("1");
            }}
            onInvalid={() => setSpreadSet("0")}
          />
          <RatesNumField
            label="Recovery (%)"
            value={sentRecovery}
            step={0.5}
            min={0}
            max={99.9}
            width={116}
            ariaLabel="Recovery rate percent"
            onChange={(v) => {
              setRecoveryPct(v);
              setRecoverySet("1");
            }}
            onInvalid={() => setRecoverySet("0")}
          />
          <SegmentedControl<string>
            label="Coupon"
            value={couponBps}
            options={COUPON_OPTIONS}
            onChange={(v) => setCouponBps(String(v))}
          />
          <RatesNumField
            label="Maturity (y)"
            value={maturity}
            step={0.25}
            min={0.25}
            max={30}
            width={92}
            ariaLabel="CDS maturity in years"
            onChange={setMaturity}
          />
          <RatesNumField
            label="Notional"
            value={notional}
            step={100000}
            min={1}
            width={132}
            ariaLabel="CDS notional"
            onChange={setNotional}
          />
        </div>
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "—"} />
          <StatusDivider />
          <StatusSection label="as of" value={asOf ?? "—"} />
          <StatusDivider />
          <StatusSection label="hazard" value={payload?.hazard_term_structure ?? "—"} />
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
