/**
 * OVME — Option Valuation desk.
 *
 * One screen, one job: price a single option under the chosen model, or solve
 * the implied volatility that reproduces a market quote and read the Greeks at
 * that volatility. Models: Black-Scholes-Merton, Black-76 (options on futures
 * and forwards), Bachelier (normal volatility) and an American binomial tree
 * with its early-exercise boundary. FX options use the Garman-Kohlhagen form
 * with a foreign notional.
 *
 * Data honesty: every number is model output or a typed input. A missing
 * value is an em-dash, an unsolved implied volatility shows no price or Greek,
 * and the header names the model. Nothing is prefilled as if it were a quote.
 * Charts are the showMe viz kit (BarChart with line series).
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { BarChart, type BarMarker, type BarSeries } from "@/viz";
import {
  DataGrid,
  Field,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  StatCard,
  StatusDivider,
  StatusSection,
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  type DataGridColumn,
  type GridCsvColumn,
} from "@/design-system";
import { formatNumber, formatNumberFixed } from "@/lib/format";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentNumber, usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

/* ── payload types ─────────────────────────────────────────────────── */

interface SensitivityPoint {
  spot?: number;
  price?: number;
  intrinsic?: number;
  time_value?: number;
  delta?: number;
}

interface VolPoint {
  vol_pct?: number;
  vol?: number;
  price?: number;
}

interface BoundaryPoint {
  time_to_expiry?: number;
  spot?: number | null;
}

interface ImpliedResult {
  vol?: number | null;
  converged?: boolean;
  iterations?: number;
  method?: string | null;
  reason?: string | null;
  lower_bound?: number | null;
  upper_bound?: number | null;
  market_price?: number;
}

interface ModelOutputs {
  boundary?: BoundaryPoint[];
  boundary_note?: string;
  tree_steps?: number;
  european_closed_form?: number | null;
  european_tree?: number | null;
  tree_convergence_error?: number | null;
  early_exercise_premium?: number | null;
  fx?: {
    quote?: string;
    premium_per_foreign_unit?: number | null;
    premium_pct_notional?: number | null;
    foreign_notional?: number | null;
    premium_domestic_total?: number | null;
  };
}

interface QuoteVols {
  bid?: { vol?: number | null; converged?: boolean; reason?: string | null };
  ask?: { vol?: number | null; converged?: boolean; reason?: string | null };
  spread_vol_points?: number;
}

interface OvmeData {
  status?: string;
  reason?: string;
  spot?: number;
  strike?: number;
  T?: number;
  years_to_expiry?: number;
  vol?: number | null;
  vol_source?: string;
  rate?: number;
  rate_source?: string;
  rate_as_of?: string | null;
  div_yield?: number;
  type?: string;
  model?: string;
  model_label?: string;
  mode?: string;
  underlying_label?: string;
  price?: number | null;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  vega?: number | null;
  rho?: number | null;
  d1?: number | null;
  d2?: number | null;
  curve?: SensitivityPoint[];
  sensitivity?: SensitivityPoint[];
  vol_curve?: VolPoint[];
  implied_vol?: ImpliedResult | null;
  quote_vols?: QuoteVols | null;
  model_outputs?: ModelOutputs;
  summary?: Record<string, unknown>;
}

/* ── persisted controls ────────────────────────────────────────────── */

const TYPE_OPTIONS = [
  { value: "CALL", label: "CALL" },
  { value: "PUT", label: "PUT" },
] as const;
type OptType = (typeof TYPE_OPTIONS)[number]["value"];

const MODEL_OPTIONS = [
  { value: "bsm", label: "BSM", title: "Black-Scholes-Merton: lognormal, European exercise" },
  { value: "black76", label: "B76", title: "Black-76: option on a forward or future" },
  { value: "bachelier", label: "BACH", title: "Bachelier: normal volatility in price units" },
  { value: "american", label: "AMER", title: "American binomial tree with an early-exercise boundary" },
] as const;
type ModelId = (typeof MODEL_OPTIONS)[number]["value"];

const MODE_OPTIONS = [
  { value: "price", label: "PRICE", title: "Price the option from a volatility" },
  { value: "iv", label: "IV", title: "Solve the implied volatility from a market price" },
] as const;
type ModeId = (typeof MODE_OPTIONS)[number]["value"];

const KIND_OPTIONS = [
  { value: "eq", label: "EQ", title: "Equity, index or commodity option" },
  { value: "fx", label: "FX", title: "Garman-Kohlhagen FX option with a foreign notional" },
] as const;
type KindId = (typeof KIND_OPTIONS)[number]["value"];

/* ── pane ──────────────────────────────────────────────────────────── */

export function OVMEPane({ code }: FunctionPaneProps) {
  const [model, setModel] = usePersistentOption<ModelId>(
    "showme.ovme.model",
    MODEL_OPTIONS.map((o) => o.value),
    "bsm",
  );
  const [mode, setMode] = usePersistentOption<ModeId>(
    "showme.ovme.mode",
    MODE_OPTIONS.map((o) => o.value),
    "price",
  );
  const [kind, setKind] = usePersistentOption<KindId>(
    "showme.ovme.kind",
    KIND_OPTIONS.map((o) => o.value),
    "eq",
  );
  const [type, setType] = usePersistentOption<OptType>(
    "showme.ovme.type",
    TYPE_OPTIONS.map((o) => o.value),
    "CALL",
  );
  const [spot, setSpot] = usePersistentNumber("showme.ovme.spot", 100);
  const [strike, setStrike] = usePersistentNumber("showme.ovme.strike", 100);
  const [years, setYears] = usePersistentNumber("showme.ovme.years", 0.25);
  const [volPct, setVolPct] = usePersistentNumber("showme.ovme.vol", 30);
  const [ratePct, setRatePct] = usePersistentNumber("showme.ovme.rate", 4.5);
  const [divPct, setDivPct] = usePersistentNumber("showme.ovme.div", 0);
  // The option itself is never priced from a prefilled number: spot, strike,
  // expiry and vol reach the sidecar only once the user has entered each one.
  const [spotSet, setSpotSet] = usePersistentOption<"0" | "1">("showme.ovme.spot.set", ["0", "1"], "0");
  const [strikeSet, setStrikeSet] = usePersistentOption<"0" | "1">("showme.ovme.strike.set", ["0", "1"], "0");
  const [yearsSet, setYearsSet] = usePersistentOption<"0" | "1">("showme.ovme.years.set", ["0", "1"], "0");
  const [volSet, setVolSet] = usePersistentOption<"0" | "1">("showme.ovme.vol.set", ["0", "1"], "0");
  const [forward, setForward] = useOptionalNumber("showme.ovme.forward");
  const [normalVol, setNormalVol] = useOptionalNumber("showme.ovme.normal");
  const [marketPrice, setMarketPrice] = useOptionalNumber("showme.ovme.market");
  const [bid, setBid] = useOptionalNumber("showme.ovme.bid");
  const [ask, setAsk] = useOptionalNumber("showme.ovme.ask");
  const [notional, setNotional] = useOptionalNumber("showme.ovme.notional");
  const [steps, setSteps] = usePersistentNumber("showme.ovme.steps", 200);

  const sentSpot = spotSet === "1" ? spot : null;
  const sentStrike = strikeSet === "1" ? strike : null;
  const sentYears = yearsSet === "1" ? years : null;
  const isFx = kind === "fx";
  const isIv = mode === "iv";
  const isBach = model === "bachelier";
  const isBlack76 = model === "black76";
  const isAmerican = model === "american";
  // Lognormal vol is a percent; the Bachelier vol is absolute, in price units.
  const sentVol = isIv ? null : isBach ? normalVol : volSet === "1" ? volPct / 100 : null;

  const { state, data, error, refetch } = useFunction<OvmeData>({
    code,
    params: {
      asset_class: "DERIVATIVE",
      model,
      mode: isIv ? "implied_vol" : "price",
      kind: isFx ? "fx" : null,
      strike: sentStrike,
      years_to_expiry: sentYears,
      spot: isBlack76 ? null : sentSpot,
      forward: isBlack76 ? forward : null,
      vol: sentVol,
      market_price: isIv ? marketPrice : null,
      bid: isIv ? bid : null,
      ask: isIv ? ask : null,
      rate: ratePct / 100,
      div_yield: isFx ? null : divPct / 100,
      r_domestic: isFx ? ratePct / 100 : null,
      r_foreign: isFx ? divPct / 100 : null,
      notional: isFx ? notional : null,
      steps: isAmerican ? steps : null,
      type,
    },
  });

  const payload = data?.data;
  const curve: SensitivityPoint[] = useMemo(
    () => (payload?.curve && payload.curve.length ? payload.curve : payload?.sensitivity ?? []),
    [payload],
  );
  const volCurve = useMemo<VolPoint[]>(() => payload?.vol_curve ?? [], [payload]);
  const isCall = type === "CALL";
  const underlyingLabel = payload?.underlying_label ?? (isBlack76 ? "forward" : "spot");
  // Moneyness and markers use only the spot and strike the user has entered;
  // an unset field is an em-dash, never a prefilled number.
  // Black-76 is struck against the forward the user typed, never the spot field.
  const levelPrice = isBlack76 ? forward : sentSpot;
  const moneyness =
    levelPrice != null && sentStrike != null && levelPrice > 0 && sentStrike > 0
      ? isCall
        ? sentStrike < levelPrice
          ? "ITM"
          : sentStrike > levelPrice
            ? "OTM"
            : "ATM"
        : sentStrike > levelPrice
          ? "ITM"
          : sentStrike < levelPrice
            ? "OTM"
            : "ATM"
      : "—";
  // Sample the 51-point curve down to an 11-row grid (every 0.05 of spot).
  const gridRows = useMemo(() => curve.filter((_, i) => i % 5 === 0), [curve]);
  const solved = payload?.implied_vol?.converged === true;
  const noSolution = isIv && payload?.status === "no_solution";
  const modelLabel = payload?.model_label ?? MODEL_OPTIONS.find((o) => o.value === model)?.title ?? model;

  const gridColumns = useMemo<DataGridColumn<SensitivityPoint>[]>(
    () => [
      {
        key: "spot",
        header: isBlack76 ? "Forward" : "Spot",
        width: 92,
        numeric: true,
        sortable: true,
        render: (r) => {
          const rowSpot = num(r.spot);
          const nearSpot = rowSpot != null && sentSpot != null && Math.abs(rowSpot - sentSpot) < 1e-9;
          return (
            <span
              style={{
                ...monoStrongStyle,
                ...(nearSpot
                  ? {
                      background: "var(--accent-soft)",
                      padding: "1px 4px",
                      borderRadius: "var(--radius-xs)",
                    }
                  : {}),
              }}
            >
              {fmtNum(rowSpot)}
            </span>
          );
        },
      },
      {
        key: "price",
        header: "Value",
        width: 104,
        numeric: true,
        sortable: true,
        render: (r) => <span style={monoStrongStyle}>{fmtNum(r.price, 3)}</span>,
      },
      {
        key: "intrinsic",
        header: "Intrinsic",
        width: 100,
        numeric: true,
        sortable: true,
        render: (r) => <span style={monoStyle}>{fmtNum(r.intrinsic, 3)}</span>,
      },
      {
        key: "time_value",
        header: "Time value",
        width: 110,
        numeric: true,
        sortable: true,
        render: (r) => <span style={monoStyle}>{fmtNum(r.time_value, 3)}</span>,
      },
      {
        key: "delta",
        header: "Delta",
        width: 92,
        numeric: true,
        sortable: true,
        render: (r) => <span style={monoStyle}>{fmtNum(r.delta, 4)}</span>,
      },
    ],
    [sentSpot, isBlack76],
  );

  const csvColumns = useMemo<GridCsvColumn<SensitivityPoint>[]>(
    () => [
      { key: "spot", header: "Spot", value: (r) => r.spot ?? "" },
      { key: "price", header: "Value", value: (r) => r.price ?? "" },
      { key: "intrinsic", header: "Intrinsic", value: (r) => r.intrinsic ?? "" },
      { key: "time_value", header: "Time value", value: (r) => r.time_value ?? "" },
      { key: "delta", header: "Delta", value: (r) => r.delta ?? "" },
    ],
    [],
  );

  const exportCsv = () => {
    downloadGridCsv(
      gridCsvFilename(`ovme-${model}-${type.toLowerCase()}`),
      buildGridCsv(csvColumns, gridRows),
    );
  };

  // Chart series. The value chart is over the underlying (spot or forward); the
  // vol chart is over the grid of volatilities at the same underlying.
  const valueChart = useMemo(() => buildValueSeries(curve), [curve]);
  const valueMarkers = useMemo<BarMarker[]>(() => {
    const out: BarMarker[] = [];
    const nearest = (target: number | null) => {
      if (target == null || valueChart.categories.length === 0) return null;
      let best = 0;
      for (let i = 1; i < valueChart.xs.length; i += 1) {
        if (Math.abs(valueChart.xs[i] - target) < Math.abs(valueChart.xs[best] - target)) best = i;
      }
      return valueChart.categories[best];
    };
    const spotMark = nearest(sentSpot);
    if (spotMark != null) out.push({ at: spotMark, label: isBlack76 ? "forward" : "spot" });
    const strikeMark = nearest(sentStrike);
    if (strikeMark != null) out.push({ at: strikeMark, label: "strike" });
    return out;
  }, [valueChart, sentSpot, sentStrike, isBlack76]);

  const volSeries = useMemo(() => buildVolSeries(volCurve, isBach), [volCurve, isBach]);

  const body = (
    <PaneState
      state={state}
      error={error}
      empty={payload?.status !== "ok" && !noSolution}
      emptyTitle={noSolution ? "No implied volatility" : "Model needs valid inputs"}
      emptyBody={
        payload?.reason ??
        firstString(payload?.summary, "error") ??
        "Spot and strike must be positive numbers for the selected model."
      }
      onRetry={refetch}
    >
      <div className="u-grid-gap-14">
        {/* input strip: only the fields the chosen model and mode use */}
        <section style={inputRowStyle} aria-label="Valuation inputs">
          {isBlack76 ? (
            <OptionalField
              label="Forward"
              value={forward}
              onChange={setForward}
              ariaLabel="Forward price"
              width={96}
              min={0.01}
            />
          ) : (
            <NumField
              label="Spot"
              value={sentSpot}
              min={0.01}
              step={1}
              width={96}
              ariaLabel="Underlying spot price"
              onChange={(v) => {
                setSpot(v);
                setSpotSet("1");
              }}
            />
          )}
          <NumField
            label="Strike"
            value={sentStrike}
            min={0.01}
            step={1}
            width={96}
            ariaLabel="Option strike price"
            onChange={(v) => {
              setStrike(v);
              setStrikeSet("1");
            }}
          />
          <NumField
            label="T (y)"
            value={sentYears}
            min={0.01}
            step={0.05}
            width={84}
            ariaLabel="Years to expiry"
            onChange={(v) => {
              setYears(v);
              setYearsSet("1");
            }}
          />
          {isIv ? (
            <>
              <OptionalField
                label="Mkt price"
                value={marketPrice}
                onChange={setMarketPrice}
                ariaLabel="Market price"
                width={96}
                min={0}
              />
              <OptionalField label="Bid" value={bid} onChange={setBid} ariaLabel="Bid price" width={84} min={0} />
              <OptionalField label="Ask" value={ask} onChange={setAsk} ariaLabel="Ask price" width={84} min={0} />
            </>
          ) : isBach ? (
            <OptionalField
              label="Normal σ"
              value={normalVol}
              onChange={setNormalVol}
              ariaLabel="Normal volatility in price units"
              width={96}
              min={0.0001}
            />
          ) : (
            <NumField
              label="Vol %"
              value={volSet === "1" ? volPct : null}
              min={0.01}
              step={1}
              width={84}
              ariaLabel="Implied volatility percent"
              onChange={(v) => {
                setVolPct(v);
                setVolSet("1");
              }}
            />
          )}
          <NumField
            label={isFx ? "Dom %" : "Rate %"}
            value={ratePct}
            step={0.25}
            width={84}
            ariaLabel="Risk-free rate percent"
            onChange={setRatePct}
          />
          <NumField
            label={isFx ? "For %" : "Div %"}
            value={divPct}
            min={0}
            step={0.25}
            width={84}
            ariaLabel={isFx ? "Foreign rate percent" : "Dividend yield percent"}
            onChange={setDivPct}
          />
          {isFx ? (
            <OptionalField
              label="Notional"
              value={notional}
              onChange={setNotional}
              ariaLabel="Foreign notional"
              width={112}
              min={0}
            />
          ) : null}
          {isAmerican ? (
            <NumField
              label="Steps"
              value={steps}
              min={10}
              step={10}
              width={76}
              ariaLabel="Binomial tree steps"
              onChange={setSteps}
            />
          ) : null}
        </section>

        {/* KPI strip: the four decision-relevant numbers */}
        <section style={kpiGridStyle} aria-label="Price and greeks">
          <StatCard
            label="Price"
            value={fmtNum(payload?.price, 3)}
            caption={isIv ? "from the market quote" : isFx ? "per 1 foreign unit" : "per share"}
            tone="neutral"
          />
          <StatCard
            label="Delta"
            value={fmtNum(payload?.delta, 4)}
            caption={isBlack76 ? "per +1 forward" : "per +1 spot"}
            tone={deltaTone(payload?.delta)}
          />
          <StatCard
            label="Gamma"
            value={fmtNum(payload?.gamma, 4)}
            caption="per +1 delta"
            tone="neutral"
          />
          <StatCard
            label="Theta"
            value={fmtNum(payload?.theta, 4)}
            caption="per day"
            tone={thetaTone(payload?.theta)}
          />
        </section>

        {isIv ? (
          <ImpliedPanel implied={payload?.implied_vol} quote={payload?.quote_vols} isBach={isBach} vol={payload?.vol} />
        ) : null}

        {/* value over the underlying, and value over volatility: viz-kit charts */}
        <div className="u-text-mute" style={noteTextStyle}>
          vega {fmtNum(payload?.vega, 4)} / vol pt · rho {fmtNum(payload?.rho, 4)} / rate pt
        </div>
        <ProvenanceNote payload={payload} warnings={data?.warnings ?? []} />
        <section style={chartPairStyle} aria-label="Option charts">
          <div>
            {valueChart.categories.length > 1 ? (
              <BarChart
                title={`Value vs ${underlyingLabel}`}
                subtitle={`${type} · ${modelLabel}`}
                categories={valueChart.categories}
                series={valueChart.series}
                markers={valueMarkers}
                showValues="never"
                valueFormat={{ decimals: 2 }}
                height={190}
                source="Black-Scholes-Merton, Black-76, Bachelier or binomial model output"
                exportName={`ovme-value-${model}`}
                testId="ovme-value-chart"
                emptyText="Value curve unavailable."
              />
            ) : (
              <div className="u-text-mute" style={noteTextStyle}>
                Value curve unavailable for chart.
              </div>
            )}
          </div>
          <div>
            {volSeries.categories.length > 1 ? (
              <BarChart
                title="Value vs volatility"
                subtitle={isBach ? "absolute normal volatility" : "lognormal volatility"}
                categories={volSeries.categories}
                series={volSeries.series}
                showValues="never"
                valueFormat={{ decimals: 2 }}
                height={190}
                source="Model output at the same underlying"
                exportName={`ovme-vol-${model}`}
                testId="ovme-vol-chart"
                emptyText="Volatility curve unavailable."
              />
            ) : (
              <div className="u-text-mute" style={noteTextStyle}>
                Volatility curve unavailable.
              </div>
            )}
          </div>
        </section>

        {isAmerican && payload?.model_outputs ? (
          <AmericanPanel outputs={payload.model_outputs} />
        ) : null}
        {isFx && payload?.model_outputs?.fx ? <FxPanel fx={payload.model_outputs.fx} /> : null}

        {/* secondary table: sensitivity curve with sort / keyboard / CSV */}
        <section aria-label="Sensitivity grid" style={tableWrapStyle}>
          <div style={tableHeadStyle}>
            <span className="u-text-mute" style={noteTextStyle}>
              sensitivity · every 5th point
            </span>
          </div>
          <DataGrid
            columns={gridColumns}
            rows={gridRows}
            rowKey={(r, i) => `${r.spot ?? i}-${i}`}
            density="compact"
            ariaLabel="Value sensitivity to spot"
            defaultSortKey="spot"
            defaultSortDir="ascending"
            keyboardNavigable
          />
        </section>
      </div>
    </PaneState>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Option Valuation"
          subtitle={`${type} ${sentStrike != null ? fmtStrike(sentStrike) : "—"} · ${moneyness}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                model
              </Pill>
              <SegmentedControl
                label="PRICER"
                title="Pricing model"
                value={model}
                options={MODEL_OPTIONS}
                onChange={setModel}
              />
              <SegmentedControl label="MODE" title="Price or solve" value={mode} options={MODE_OPTIONS} onChange={setMode} />
              <SegmentedControl label="KIND" title="Option kind" value={kind} options={KIND_OPTIONS} onChange={setKind} />
              <SegmentedControl
                label="TYPE"
                value={type}
                options={TYPE_OPTIONS}
                onChange={setType}
                title="Option type"
              />
              {/* R2-#10 (F4): CSV lives in the header slot like the rest of
                  the family, not inside the grid section. */}
              <button
                type="button"
                className="btn btn--ghost"
                onClick={exportCsv}
                disabled={gridRows.length === 0}
                title="Download CSV"
                aria-label={`Download ${gridRows.length} sensitivity rows as CSV`}
              >
                CSV
              </button>
              <LoadStatePill state={state} status={payload?.status} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "—"} />
          <StatusDivider />
          <StatusSection label="status" value={payload?.status ?? state} />
          <StatusDivider />
          <StatusSection label="points" value={curve.length} tone="accent" />
          <StatusDivider />
          <StatusSection label="elapsed" value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`} />
          {solved || noSolution ? (
            <>
              <StatusDivider />
              <StatusSection label="iv" value={solved ? `${fmtPct(payload?.vol)} · ${payload?.implied_vol?.method ?? "—"}` : "no solution"} />
            </>
          ) : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── implied-vol panel ─────────────────────────────────────────────── */

function ImpliedPanel({
  implied,
  quote,
  isBach,
  vol,
}: {
  implied: ImpliedResult | null | undefined;
  quote: QuoteVols | null | undefined;
  isBach: boolean;
  vol: number | null | undefined;
}) {
  if (!implied) {
    return (
      <section style={panelStyle} aria-label="Implied volatility">
        <span className="u-text-mute" style={noteTextStyle}>
          Enter a market price to solve the implied volatility.
        </span>
      </section>
    );
  }
  const volText = implied.converged ? (isBach ? fmtNum(vol, 4) : fmtPct(vol)) : "—";
  return (
    <section style={panelStyle} aria-label="Implied volatility">
      <div style={panelHeadStyle}>
        <span className="u-text-mute" style={noteTextStyle}>
          implied volatility from market price
        </span>
        <Pill tone={implied.converged ? "positive" : "negative"} variant="soft" withDot={false}>
          {implied.converged ? "solved" : "no solution"}
        </Pill>
      </div>
      <dl style={factsStyle}>
        <Fact label="Implied vol" value={volText} />
        <Fact label="Method" value={implied.method ?? "—"} />
        <Fact label="Iterations" value={implied.iterations != null ? String(implied.iterations) : "—"} />
        <Fact label="Market price" value={fmtNum(implied.market_price, 4)} />
        <Fact
          label="Bounds"
          value={`${fmtNum(implied.lower_bound, 4)} – ${implied.upper_bound != null ? fmtNum(implied.upper_bound, 4) : "∞"}`}
        />
        {quote?.spread_vol_points != null ? (
          <Fact label="Bid–ask" value={`${formatNumberFixed(quote.spread_vol_points, 2)} vol pts`} />
        ) : null}
        {quote?.bid ? <Fact label="Bid vol" value={quote.bid.converged ? fmtPct(quote.bid.vol) : "—"} /> : null}
        {quote?.ask ? <Fact label="Ask vol" value={quote.ask.converged ? fmtPct(quote.ask.vol) : "—"} /> : null}
      </dl>
      {!implied.converged && implied.reason ? (
        <p className="u-text-mute" style={noteTextStyle}>
          {implied.reason}
        </p>
      ) : null}
    </section>
  );
}

/** Where the rate came from, and every input the handler assumed. Nothing assumed is silent. */
function ProvenanceNote({ payload, warnings }: { payload: OvmeData | undefined; warnings: string[] }) {
  const rate = num(payload?.rate);
  const rateText =
    rate == null ? null : `rate ${formatNumberFixed(rate * 100, 2)}% · ${describeRateSource(payload?.rate_source, payload?.rate_as_of)}`;
  if (rateText == null && warnings.length === 0) return null;
  return (
    <div className="u-text-mute" style={noteTextStyle} data-testid="ovme-provenance">
      {rateText ? <div>{rateText}</div> : null}
      {warnings.map((w) => (
        <div key={w}>{w}</div>
      ))}
    </div>
  );
}

function describeRateSource(source: string | undefined, asOf: string | null | undefined): string {
  if (source == null) return "source not reported";
  if (source.startsWith("default")) return "default, assumed (not entered)";
  if (source === "input_r_domestic") return "domestic rate as entered";
  if (source === "input") return "as entered";
  if (source.startsWith("fred_")) {
    const series = source.slice("fred_".length);
    return asOf ? `FRED ${series}, as of ${asOf}` : `FRED ${series}`;
  }
  return source;
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div style={factStyle}>
      <dt style={factLabelStyle}>{label}</dt>
      <dd style={factValueStyle}>{value}</dd>
    </div>
  );
}

/* ── American tree panel ───────────────────────────────────────────── */

function AmericanPanel({ outputs }: { outputs: ModelOutputs }) {
  const boundary = (outputs.boundary ?? []).filter((r) => r.spot != null);
  const columns = useMemo<DataGridColumn<BoundaryPoint>[]>(
    () => [
      {
        key: "time",
        header: "Time to expiry (y)",
        numeric: true,
        width: 140,
        render: (r) => <span style={monoStyle}>{fmtNum(r.time_to_expiry, 3)}</span>,
      },
      {
        key: "spot",
        header: "Exercise above spot",
        numeric: true,
        width: 160,
        render: (r) => <span style={monoStrongStyle}>{fmtNum(r.spot, 2)}</span>,
      },
    ],
    [],
  );
  return (
    <section style={panelStyle} aria-label="American tree">
      <div style={panelHeadStyle}>
        <span className="u-text-mute" style={noteTextStyle}>
          binomial tree · {outputs.tree_steps ?? "—"} steps
        </span>
      </div>
      <dl style={factsStyle}>
        <Fact label="European (BSM)" value={fmtNum(outputs.european_closed_form, 4)} />
        <Fact label="European (tree)" value={fmtNum(outputs.european_tree, 4)} />
        <Fact label="Tree error" value={fmtNum(outputs.tree_convergence_error, 5)} />
        <Fact label="Early-exercise premium" value={fmtNum(outputs.early_exercise_premium, 4)} />
      </dl>
      {boundary.length > 0 ? (
        <DataGrid
          columns={columns}
          rows={boundary}
          rowKey={(_r, i) => `b-${i}`}
          density="compact"
          ariaLabel="Early-exercise boundary"
        />
      ) : (
        <p className="u-text-mute" style={noteTextStyle}>
          {outputs.boundary_note ?? "No early-exercise boundary: exercise is never optimal."}
        </p>
      )}
    </section>
  );
}

/* ── FX panel ──────────────────────────────────────────────────────── */

function FxPanel({ fx }: { fx: NonNullable<ModelOutputs["fx"]> }) {
  return (
    <section style={panelStyle} aria-label="FX premium">
      <div style={panelHeadStyle}>
        <span className="u-text-mute" style={noteTextStyle}>
          {fx.quote ?? "domestic currency per 1 unit of foreign currency"}
        </span>
      </div>
      <dl style={factsStyle}>
        <Fact label="Premium per foreign unit" value={fmtNum(fx.premium_per_foreign_unit, 6)} />
        <Fact label="Percent of notional" value={fx.premium_pct_notional != null ? `${formatNumberFixed(fx.premium_pct_notional, 3)}%` : "—"} />
        <Fact label="Foreign notional" value={fx.foreign_notional != null ? formatNumber(fx.foreign_notional, 0) : "—"} />
        <Fact label="Premium, domestic total" value={fmtNum(fx.premium_domestic_total, 2)} />
      </dl>
    </section>
  );
}

/* ── chart series builders ─────────────────────────────────────────── */

function buildValueSeries(curve: SensitivityPoint[]): {
  categories: string[];
  xs: number[];
  series: BarSeries[];
} {
  const xs: number[] = [];
  const categories: string[] = [];
  const value: (number | null)[] = [];
  const intrinsic: (number | null)[] = [];
  for (const p of curve) {
    const x = num(p.spot);
    if (x == null) continue;
    xs.push(x);
    categories.push(formatNumberFixed(x, 1));
    value.push(num(p.price));
    intrinsic.push(num(p.intrinsic));
  }
  return {
    categories,
    xs,
    series: [
      { id: "value", label: "Model value", values: value, kind: "line", color: "var(--accent-2, var(--accent))" },
      { id: "intrinsic", label: "Intrinsic", values: intrinsic, kind: "line", color: "var(--text-mute)" },
    ],
  };
}

function buildVolSeries(points: VolPoint[], isBach: boolean): { categories: string[]; series: BarSeries[] } {
  const categories: string[] = [];
  const values: (number | null)[] = [];
  for (const p of points) {
    const v = num(p.vol);
    if (v == null) continue;
    categories.push(isBach ? formatNumberFixed(v, 2) : `${num(p.vol_pct) ?? formatNumberFixed(v * 100, 0)}%`);
    values.push(num(p.price));
  }
  return {
    categories,
    series: [{ id: "vol-value", label: "Model value", values, kind: "line", color: "var(--accent-2, var(--accent))" }],
  };
}

/* ── small inputs (kit Field wrapper with local text state) ────────── */

/** Persisted optional number: empty means "not entered", never a stored zero. */
function useOptionalNumber(key: string): [number | null, (v: number | null) => void] {
  const [value, setValue] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw == null || raw === "") return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, value == null ? "" : String(value));
    } catch {
      /* storage unavailable: the value still works for this session */
    }
  }, [key, value]);
  return [value, setValue];
}

function OptionalField({
  label,
  value,
  onChange,
  ariaLabel,
  width,
  min,
}: {
  label: string;
  value: number | null;
  onChange: (v: number | null) => void;
  ariaLabel: string;
  width?: number;
  min?: number;
}) {
  return (
    <NumField
      label={label}
      value={value}
      min={min}
      step={1}
      width={width}
      ariaLabel={ariaLabel}
      onChange={onChange}
    />
  );
}

function NumField({
  label,
  value,
  onChange,
  step = 1,
  min,
  width,
  ariaLabel,
}: {
  label: string;
  /** null = not entered yet: the field stays empty rather than showing a number. */
  value: number | null;
  onChange: (v: number) => void;
  step?: number;
  min?: number;
  width?: number;
  ariaLabel: string;
}) {
  const shown = (v: number | null) => (v == null ? "" : String(v));
  const [text, setText] = useState<string>(() => shown(value));
  useEffect(() => {
    setText(shown(value));
  }, [value]);
  return (
    <Field
      label={label}
      // FIX R2-#3: `type="number"` renders with the OS locale separator
      // (tr-TR "0,25"); text + dot value + inputMode pins en-US formatting.
      type="text"
      inputMode="decimal"
      value={text}
      step={step}
      min={min}
      width={width}
      aria-label={ariaLabel}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value.trim() !== "" && Number.isFinite(n) && (min == null || n >= min)) {
          onChange(n);
        }
      }}
      onBlur={() => setText(shown(value))}
      placeholder="enter"
    />
  );
}

/* ── helpers ───────────────────────────────────────────────────────── */

function num(v: unknown): number | null {
  // GUARD: Number(null) === 0 — an absent value must stay missing (em-dash),
  // never collapse into a fabricated zero.
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function firstString(rec: Record<string, unknown> | undefined, key: string): string | null {
  const v = rec?.[key];
  return typeof v === "string" && v.trim() ? v : null;
}

function deltaTone(v: unknown): "positive" | "negative" | "neutral" {
  const n = num(v);
  if (n == null) return "neutral";
  return n > 0 ? "positive" : n < 0 ? "negative" : "neutral";
}

function thetaTone(v: unknown): "negative" | "neutral" {
  const n = num(v);
  return n != null && n < 0 ? "negative" : "neutral";
}

function fmtNum(v: unknown, digits = 2): string {
  const n = num(v);
  if (n == null) return "—";
  return formatNumberFixed(n, digits);
}

/** A volatility as a percent with two decimals ("27.00%"). */
function fmtPct(v: unknown): string {
  const n = num(v);
  if (n == null) return "—";
  return `${formatNumberFixed(n * 100, 2)}%`;
}

/** Header strike: grouping with at most 2 decimals ("100", not "100.00"). */
function fmtStrike(v: unknown): string {
  const n = num(v);
  if (n == null) return "—";
  return formatNumber(n, 2);
}

/* ── styles (design tokens only) ───────────────────────────────────── */

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
};

const inputRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "flex-end",
  gap: 10,
  paddingBottom: 2,
};

const chartPairStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
  gap: 10,
};

const panelStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  padding: "8px 10px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
  background: "var(--scrim-low)",
};

const panelHeadStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 12,
  flexWrap: "wrap",
};

const factsStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
  gap: 8,
  margin: 0,
};

const factStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 2,
};

const factLabelStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.05em",
};

const factValueStyle: CSSProperties = {
  margin: 0,
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  textAlign: "right",
};

const tableWrapStyle: CSSProperties = { minWidth: 0 };

const tableHeadStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 12,
  marginBottom: 6,
};

const noteTextStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  fontFamily: "var(--font-mono)",
  letterSpacing: "0.05em",
};

const monoStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
};

const monoStrongStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  fontWeight: 600,
};
