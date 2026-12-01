/**
 * DCFS — DCF Sensitivity (discount rate × terminal-growth heatmap + ±20% tornado).
 * The FCFE model discounts at the cost of equity (Ke), so the rate is labelled
 * Ke, not WACC (DCFS#2); the backend input keeps the name `wacc`.
 *
 * Header: wacc / fcfe overrides (0 = provider/live auto) + years control,
 * all persisted, + status pill + refresh.
 * Body: base fair-value vs live spot KPI ribbon, the Ke × g fair-value
 * grid with cells tinted positive/negative versus spot, and the ±20%
 * input tornado list (invalid perturbations rendered honestly, never as 0).
 *
 * Honesty: status "needs_input" (upstream DCF found no base fair value)
 * renders as an explicit empty state with override guidance — the pane
 * never fabricates a grid of zeros. Grid cells whose fair value is null
 * render as "—".
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { Histogram } from "@/viz";
import { useLiveQuote } from "@/lib/market-data";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import {
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  type GridCsvColumn,
} from "@/design-system/grid-csv";
import { usePersistentNumber, usePersistentOption, usePersistentString } from "./function-control-state";
import { NumberField, numFieldLabelStyle, numFieldStyle, numInputStyle } from "./DDM";
import type { FunctionPaneProps } from "./registry-types";

interface DCFSGridCell {
  wacc?: number;
  g_terminal?: number;
  fair_value_per_share?: number | null;
  equity_value?: number | null;
  bucket?: string;
}

interface DCFSTornadoRow {
  input?: string;
  low_value?: number;
  high_value?: number;
  low_fv?: number | null;
  high_fv?: number | null;
  value?: number | null;
  delta?: number | null;
  status?: string;
  reason?: string;
}

interface DCFSData {
  status?: string;
  base_fair_value?: number | null;
  wacc_range?: number[];
  g_range?: number[];
  grid?: DCFSGridCell[];
  surface?: DCFSGridCell[];
  tornado?: DCFSTornadoRow[];
  simulation?: DCFSSimulation;
  as_of?: string | null;
  methodology?: string;
}

const YEARS_OPTIONS = [
  { value: 3, label: "3y" },
  { value: 5, label: "5y" },
  { value: 7, label: "7y" },
  { value: 10, label: "10y" },
] as const;
const YEARS_IDS = YEARS_OPTIONS.map((o) => o.value);
const SAMPLE_OPTIONS = [
  { value: 1000, label: "1k" },
  { value: 2000, label: "2k" },
  { value: 5000, label: "5k" },
] as const;
const SAMPLE_IDS = SAMPLE_OPTIONS.map((o) => o.value);
/** Fixed seed: the same seed and inputs reproduce the band exactly. Shown in the band. */
const SIM_SEED = 42;

interface DCFSSimulation {
  status?: string;
  reason?: string | null;
  label?: string;
  seed?: number;
  samples?: number;
  growth_sd?: number;
  growth_sd_source?: string;
  dimensions?: string[];
  margin_sampled?: boolean;
  margin_base?: number | null;
  margin_mean?: number | null;
  margin_sd?: number | null;
  margin_sd_source?: string | null;
  percentiles?: Record<string, number> | null;
  probability_value_positive?: number | null;
  samples_per_share?: number[] | null;
}

export function DCFSPane({ code, symbol }: FunctionPaneProps) {
  // 0 = no override (backend falls back to the live cost of equity / provider FCFE).
  const [wacc, setWacc] = usePersistentNumber("showme.dcfs.wacc", 0);
  const [fcfe, setFcfe] = usePersistentNumber("showme.dcfs.fcfe", 0);
  const [years, setYears] = usePersistentOption<number>(
    "showme.dcfs.years",
    YEARS_IDS,
    5,
  );
  // Simulation band: growth spread (decimal) and draw count. The seed is fixed.
  const [mcSd, setMcSd] = usePersistentNumber("showme.dcfs.mcSd", 0.02);
  // Margin sampling is off until a base FCFE margin is entered (0 = off).
  const [marginBase, setMarginBase] = usePersistentNumber("showme.dcfs.marginBase", 0);
  const [mcMarginSd, setMcMarginSd] = usePersistentNumber("showme.dcfs.mcMarginSd", 0);
  // Margin centre for the sampled margin, stored as text so "" can mean "same as the base margin".
  const [mcMarginMeanText, setMcMarginMeanText] = usePersistentString("showme.dcfs.mcMarginMean", "");
  const mcMarginMean = parseMarginMean(mcMarginMeanText);
  const [mcSamples, setMcSamples] = usePersistentOption<number>(
    "showme.dcfs.mcSamples",
    SAMPLE_IDS,
    2000,
  );
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY"]);
  const params = useMemo(
    () => ({
      years,
      mc_growth_sd: mcSd,
      mc_samples: mcSamples,
      mc_seed: SIM_SEED,
      ...(marginBase > 0
        ? {
            margin_base: marginBase,
            mc_margin_sd: mcMarginSd,
            ...(mcMarginMean != null ? { mc_margin_mean: mcMarginMean } : {}),
          }
        : {}),
      ...(wacc > 0 ? { wacc } : {}),
      ...(fcfe > 0 ? { fcfe } : {}),
    }),
    [years, wacc, fcfe, mcSd, mcSamples, marginBase, mcMarginSd, mcMarginMean],
  );
  const { state, data, error, refetch } = useFunction<DCFSData>({
    code,
    symbol: effectiveSymbol,
    params,
    enabled: !!effectiveSymbol,
  });
  const quote = useLiveQuote(effectiveSymbol);

  const payload = data?.data;
  const status = payload?.status ?? "—";
  const hasBase =
    typeof payload?.base_fair_value === "number" && payload.base_fair_value > 0;
  // DCFS#1: a negative base value is never a live valuation, whatever status
  // an older payload carries.
  const isNegative =
    typeof payload?.base_fair_value === "number" && payload.base_fair_value < 0;
  const isLive = state === "ok" && status === "ok" && hasBase;
  const price = quote.price;
  const upsidePct =
    hasBase && typeof price === "number" && price > 0
      ? ((payload!.base_fair_value as number) - price) / price * 100
      : null;
  const warnings = data?.warnings ?? [];

  // Audit A3 DCFS [OPP]: CSV export of the sensitivity grid. Exporters get
  // the RAW payload numbers (spreadsheets should not receive "$1,234.50").
  const gridRows: DCFSGridCell[] = useMemo(
    () => payload?.grid ?? payload?.surface ?? [],
    [payload],
  );
  const csvColumns = useMemo<GridCsvColumn<DCFSGridCell>[]>(
    () => [
      { key: "wacc", header: "Ke", value: (r) => r.wacc ?? "" },
      {
        key: "g_terminal",
        header: "Terminal growth",
        value: (r) => r.g_terminal ?? "",
      },
      {
        key: "fair_value_per_share",
        header: "Fair value / share",
        value: (r) => r.fair_value_per_share ?? "",
      },
      {
        key: "equity_value",
        header: "Equity value",
        value: (r) => r.equity_value ?? "",
      },
      { key: "bucket", header: "Bucket", value: (r) => r.bucket ?? "" },
    ],
    [],
  );
  const exportCsv = () => {
    const csv = buildGridCsv(csvColumns, gridRows);
    downloadGridCsv(gridCsvFilename(`dcfs-${effectiveSymbol || "grid"}`), csv);
  };

  const body = !effectiveSymbol ? (
    <Empty title="Pick a symbol" body="DCFS needs an equity ticker." icon="⌖" />
  ) : state === "loading" || state === "idle" ? (
    <div className="u-grid-gap-8">
      <Skeleton height={56} />
      <Skeleton height={160} />
      <Skeleton height={120} />
    </div>
  ) : state === "error" ? (
    <Empty
      title="Function error"
      body={error?.message ?? "—"}
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : isNegative ? (
    <Empty
      title="Negative fair value"
      body={`The DCF implies ${fmtMoney(payload?.base_fair_value)} per share at these inputs, so no valuation or sensitivity grid is shown.${warnings.length ? ` ${warnings.join(" ")}` : ""} Enter a discount-rate (Ke) / fcfe override above to test other inputs.`}
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : !hasBase ? (
    <Empty
      title="Needs provider input"
      body={
        "Upstream DCF produced no base fair value (free cash flow or share count unavailable). Enter a discount-rate (Ke) / fcfe override above to run the model offline, or retry."
      }
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : (
    <div className="u-grid-gap-14">
      {warnings.length > 0 && (
        <div style={noteStyle} role="note">
          {warnings.map((w, i) => (
            <span key={i}>{w}</span>
          ))}
        </div>
      )}
      <section style={kpiGridStyle} aria-label="DCFS KPI ribbon">
        <StatCard
          label="Base fair value"
          value={fmtMoney(payload?.base_fair_value)}
          caption={`DCF engine · ${years}y explicit window`}
          tone="neutral"
        />
        <StatCard
          label="Spot"
          value={fmtMoney(price)}
          caption={price != null ? "live quote" : "no quote"}
          tone="neutral"
        />
        <StatCard
          label="Upside / (downside)"
          value={upsidePct == null ? "—" : fmtSignedPct(upsidePct)}
          caption={upsidePct == null ? "needs base fair value + spot" : "base fair value vs market"}
          tone={upsidePct == null ? "neutral" : upsidePct >= 0 ? "positive" : "negative"}
        />
        <StatCard
          label="Overrides"
          value={`${wacc > 0 ? fmtPct(wacc) : "auto"} · ${fcfe > 0 ? fmtMoney(fcfe) : "auto"}`}
          caption="Ke · fcfe (persisted)"
          tone="neutral"
        />
      </section>
      <Heatmap payload={payload} spot={price} />
      <Tornado rows={payload?.tornado ?? []} />
      <SimulationBand
        simulation={payload?.simulation as DCFSSimulation | undefined}
        base={hasBase ? (payload!.base_fair_value as number) : null}
        growthSd={mcSd}
        onGrowthSd={setMcSd}
        marginBase={marginBase}
        onMarginBase={setMarginBase}
        marginSd={mcMarginSd}
        onMarginSd={setMcMarginSd}
        marginMean={mcMarginMean}
        onMarginMean={(v) => setMcMarginMeanText(v == null ? "" : String(v))}
        samples={mcSamples}
        onSamples={setMcSamples}
        asOf={payload?.as_of ?? null}
        symbol={effectiveSymbol}
      />
    </div>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`DCF Sensitivity — ${effectiveSymbol || ""}`}
          subtitle={`${effectiveSymbol || "—"} · Ke × terminal-growth grid + ±20% tornado`}
          trailing={
            <FunctionControlGroup>
              <Pill tone={isLive ? "positive" : "warn"} variant="soft">
                {isLive ? "live" : status}
              </Pill>
              <NumberField
                label="Ke"
                ariaLabel="Discount rate (cost of equity) override"
                value={wacc}
                min={0}
                max={1}
                step={0.005}
                onCommit={setWacc}
              />
              <NumberField
                label="fcfe"
                ariaLabel="FCFE override"
                value={fcfe}
                min={0}
                max={1e12}
                step={1}
                onCommit={setFcfe}
              />
              <SegmentedControl
                label="YRS"
                value={years}
                options={YEARS_OPTIONS}
                onChange={setYears}
                title="Explicit forecast years"
              />
              <button
                type="button"
                className="btn"
                onClick={exportCsv}
                disabled={gridRows.length === 0}
                title="Download CSV"
                aria-label={`Download ${gridRows.length} sensitivity cells as CSV`}
              >
                CSV
              </button>
              <LoadStatePill state={state} status={status} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "—"} />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection label="years" value={String(years)} tone="accent" />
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

/* ── Seeded simulation band ─────────────────────────────────────── */

function SimulationBand({
  simulation,
  base,
  growthSd,
  onGrowthSd,
  marginBase,
  onMarginBase,
  marginSd,
  onMarginSd,
  marginMean,
  onMarginMean,
  samples,
  onSamples,
  asOf,
  symbol,
}: {
  simulation: DCFSSimulation | undefined;
  base: number | null;
  growthSd: number;
  onGrowthSd: (v: number) => void;
  marginBase: number;
  onMarginBase: (v: number) => void;
  marginSd: number;
  onMarginSd: (v: number) => void;
  marginMean: number | null;
  onMarginMean: (v: number | null) => void;
  samples: number;
  onSamples: (v: number) => void;
  asOf: string | null;
  symbol: string;
}) {
  const p = simulation?.percentiles ?? null;
  const draws = simulation?.samples_per_share ?? [];
  const ok = simulation?.status === "ok" && p != null && draws.length > 0;
  const refLines = [
    ...(p
      ? [
          { value: p.p5, label: "P5" },
          { value: p.p50, label: "P50" },
          { value: p.p95, label: "P95" },
        ]
      : []),
    ...(typeof base === "number" && Number.isFinite(base)
      ? [{ value: base, label: "Base", color: "var(--warn)" }]
      : []),
  ];
  return (
    <section aria-label="DCFS simulated band">
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 10,
          justifyContent: "space-between",
        }}
      >
        <SectionTitle>Simulated band: seeded percentiles of value per share</SectionTitle>
        <FunctionControlGroup>
          <NumberField
            label="σ growth"
            ariaLabel="Growth spread for the simulation band"
            value={growthSd}
            min={0}
            max={0.5}
            step={0.005}
            onCommit={onGrowthSd}
          />
          <NumberField
            label="base margin"
            ariaLabel="Base FCFE margin for the simulation band"
            value={marginBase}
            min={0}
            max={1}
            step={0.005}
            onCommit={onMarginBase}
          />
          <NumberField
            label="σ margin"
            ariaLabel="Margin spread for the simulation band"
            value={marginSd}
            min={0}
            max={1}
            step={0.005}
            onCommit={onMarginSd}
          />
          <MarginMeanField base={marginBase} mean={marginMean} onCommit={onMarginMean} />
          <SegmentedControl
            label="draws"
            value={samples}
            options={SAMPLE_OPTIONS}
            onChange={onSamples}
            title="Simulation draws"
          />
        </FunctionControlGroup>
      </div>
      {!ok ? (
        <span className="u-text-mute">
          {simulation?.reason ?? "No simulation band returned for these inputs."}
        </span>
      ) : (
        <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
          <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
            {`Seed ${simulation?.seed ?? SIM_SEED} · ${simulation?.samples ?? draws.length} draws · growth σ ${(
              (simulation?.growth_sd ?? 0) * 100
            ).toFixed(1)}% (${simulation?.growth_sd_source === "input" ? "set here" : "default"})${
              simulation?.margin_sampled
                ? ` · margin base ${((simulation.margin_base ?? 0) * 100).toFixed(1)}% · margin σ ${(
                    (simulation.margin_sd ?? 0) * 100
                  ).toFixed(1)}% (${simulation.margin_sd_source === "input" ? "set here" : "default"}) · margin mean ${(
                    (simulation.margin_mean ?? 0) * 100
                  ).toFixed(1)}% (${marginMean != null ? "set here" : "base"})`
                : ""
            }. ${simulation?.label ?? ""}${symbol ? ` Symbol ${symbol}.` : ""}`}
          </p>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 14,
              fontFamily: "JetBrains Mono, monospace",
              fontVariantNumeric: "tabular-nums",
              fontSize: "var(--font-size-md)",
            }}
          >
            {(["p5", "p25", "p50", "p75", "p95"] as const).map((k) => (
              <span key={k} aria-label={`${k.toUpperCase()} value per share`}>
                <span className="u-text-mute">{k.toUpperCase()} </span>
                {fmtMoney(p?.[k])}
              </span>
            ))}
            <span>
              <span className="u-text-mute">above zero </span>
              {typeof simulation?.probability_value_positive === "number"
                ? `${(simulation.probability_value_positive * 100).toFixed(0)}%`
                : "—"}
            </span>
          </div>
          <Histogram
            values={draws}
            bins="auto"
            refLines={refLines}
            height={180}
            title="Simulated value per share"
            source="DCF per-share path, seeded simulation"
            asOf={asOf ?? undefined}
            exportName={`dcfs-simulation-${symbol || "grid"}`}
            testId="dcfs-simulation-histogram"
          />
          <span className="u-text-mute" style={{ fontSize: "var(--font-size-2xs)" }}>
            {`A simulation of ${
              simulation?.margin_sampled ? "the growth and margin assumptions" : "the growth assumption"
            }, not a forecast. The seed stays ${SIM_SEED}; change the spreads, base margin or draws above.`}
          </span>
        </div>
      )}
    </section>
  );
}

/* ── Ke × g fair-value heatmap ───────────────────────────────────── */

function Heatmap({ payload, spot }: { payload: DCFSData | undefined; spot: number | null | undefined }) {
  const { waccs, gs, cells } = useMemo(() => {
    const grid = payload?.grid ?? payload?.surface ?? [];
    const ws = Array.from(
      new Set(grid.map((c) => c.wacc).filter((v): v is number => typeof v === "number")),
    ).sort((a, b) => a - b);
    const gvals = Array.from(
      new Set(grid.map((c) => c.g_terminal).filter((v): v is number => typeof v === "number")),
    ).sort((a, b) => a - b);
    const map = new Map<string, DCFSGridCell>();
    for (const cell of grid) {
      if (typeof cell.wacc === "number" && typeof cell.g_terminal === "number") {
        map.set(`${cell.wacc}|${cell.g_terminal}`, cell);
      }
    }
    return { waccs: ws, gs: gvals, cells: map };
  }, [payload]);

  if (!waccs.length || !gs.length) {
    return (
      <section aria-label="DCFS heatmap">
        <SectionTitle>Heatmap — fair value across discount rate (Ke) × terminal growth</SectionTitle>
        <span className="u-text-mute">No sensitivity grid returned.</span>
      </section>
    );
  }

  return (
    <section aria-label="DCFS heatmap">
      <SectionTitle>Heatmap — fair value across discount rate (Ke) × terminal growth</SectionTitle>
      <div
        className="dcfs-heatmap"
        role="grid"
        aria-label="Fair value heatmap, discount-rate rows by terminal-growth columns"
        style={{
          ...gridStyle,
          gridTemplateColumns: `72px repeat(${gs.length}, minmax(84px, 1fr))`,
        }}
      >
        <div style={headStyle}>Ke \ g</div>
        {gs.map((gv) => (
          <div key={`h-${gv}`} style={headStyle}>
            {fmtPct(gv)}
          </div>
        ))}
        {waccs.map((wv) => (
          <HeatmapRow
            key={`w-${wv}`}
            wv={wv}
            gs={gs}
            cells={cells}
            spot={spot}
          />
        ))}
      </div>
    </section>
  );
}

function HeatmapRow({
  wv,
  gs,
  cells,
  spot,
}: {
  wv: number;
  gs: number[];
  cells: Map<string, DCFSGridCell>;
  spot: number | null | undefined;
}) {
  return (
    <>
      <div style={headStyle}>{fmtPct(wv)}</div>
      {gs.map((gv) => {
        const cell = cells.get(`${wv}|${gv}`);
        const value = typeof cell?.fair_value_per_share === "number" ? cell.fair_value_per_share : null;
        const above = value != null && typeof spot === "number" && value >= spot;
        const below = value != null && typeof spot === "number" && value < spot;
        return (
          <div
            key={`c-${wv}-${gv}`}
            role="gridcell"
            title={cell?.bucket}
            aria-label={`fair value at Ke ${fmtPct(wv)} terminal growth ${fmtPct(gv)}: ${
              value == null ? "not available" : `${fmtMoney(value)} (${above ? "above" : "below"} spot)`
            }`}
            style={{
              ...cellStyle,
              ...(above ? cellAboveStyle : null),
              ...(below ? cellBelowStyle : null),
            }}
          >
            {value == null ? "—" : fmtMoney(value)}
          </div>
        );
      })}
    </>
  );
}

/* ── ±20% tornado list ─────────────────────────────────────────────── */

function Tornado({ rows }: { rows: DCFSTornadoRow[] }) {
  const COLS: DataGridColumn<DCFSTornadoRow>[] = useMemo(
    () => [
      {
        key: "input",
        header: "Input (±20%)",
        width: 130,
        render: (row) => <span style={monoPrimaryStyle}>{row.input ?? "—"}</span>,
      },
      {
        key: "low_fv",
        header: "Low FV",
        numeric: true,
        width: 96,
        render: (row) => (
          <span style={monoMutedStyle}>{row.low_fv == null ? "—" : fmtMoney(row.low_fv)}</span>
        ),
      },
      {
        key: "high_fv",
        header: "High FV",
        numeric: true,
        width: 96,
        render: (row) => (
          <span style={monoMutedStyle}>{row.high_fv == null ? "—" : fmtMoney(row.high_fv)}</span>
        ),
      },
      {
        key: "delta",
        header: "Spread",
        numeric: true,
        width: 200,
        // Lane B4: the tornado ranks by |spread| — the rendered cell is
        // already absolute, so the sort accessor must match it.
        sortValue: (row) => (typeof row.delta === "number" ? Math.abs(row.delta) : null),
        render: (row) =>
          row.status === "invalid_perturbation" ? (
            <span className="u-text-mute" title={row.reason}>
              invalid — {row.reason ?? "perturbation produced no fair value"}
            </span>
          ) : (
            <span style={monoStrongStyle}>
              {typeof row.delta !== "number" ? "—" : fmtMoney(Math.abs(row.delta))}
            </span>
          ),
      },
    ],
    [],
  );
  if (!rows.length) {
    return (
      <section aria-label="DCFS tornado">
        <SectionTitle>Tornado — ±20% input perturbation impact</SectionTitle>
        <span className="u-text-mute">No tornado rows returned.</span>
      </section>
    );
  }
  return (
    <section aria-label="DCFS tornado">
      <SectionTitle>Tornado — ±20% input perturbation impact</SectionTitle>
      <DataGrid
        columns={COLS}
        rows={rows}
        rowKey={(row, i) => `${row.input ?? ""}-${i}`}
        density="compact"
        ariaLabel="DCF input tornado ranking"
        // Lane B4: largest absolute spread first — the input the valuation
        // is most sensitive to leads the tornado.
        defaultSortKey="delta"
        defaultSortDir="descending"
        keyboardNavigable
      />
    </section>
  );
}

/* ── formatting + styles ───────────────────────────────────────────── */

function fmtMoney(v: unknown): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function fmtPct(v: unknown): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "—";
  return `${(n * 100).toFixed(1)}%`;
}

function fmtSignedPct(v: number): string {
  if (!Number.isFinite(v)) return "—";
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}

/**
 * Margin centre for the simulation band. Blank (or typing the base margin) means "follow the
 * base margin", so changing the base margin keeps moving the centre; clearing the field never
 * sets a zero centre by accident.
 */
function MarginMeanField({
  base,
  mean,
  onCommit,
}: {
  base: number;
  mean: number | null;
  onCommit: (next: number | null) => void;
}) {
  const shown = mean ?? base;
  const [draft, setDraft] = useState(() => String(shown));
  useEffect(() => {
    setDraft(String(shown));
  }, [shown]);
  const commit = () => {
    const trimmed = draft.trim();
    let next: number | null;
    if (trimmed === "") {
      next = null;
    } else {
      const n = Number(trimmed);
      if (!Number.isFinite(n)) {
        setDraft(String(shown));
        return;
      }
      const clamped = Math.min(1, Math.max(-1, n));
      next = clamped === base ? null : clamped;
    }
    setDraft(String(next ?? base));
    if (next !== mean) onCommit(next);
  };
  return (
    <label className="fn-numfield" style={numFieldStyle}>
      <span style={numFieldLabelStyle}>margin mean</span>
      <input
        type="number"
        aria-label="Margin mean for the simulation band"
        value={draft}
        min={-1}
        max={1}
        step={0.005}
        placeholder={String(base)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") setDraft(String(shown));
        }}
        style={numInputStyle}
      />
    </label>
  );
}

/** Parses the stored margin centre; "" or a non-finite value means "use the base margin". */
function parseMarginMean(text: string): number | null {
  if (text.trim() === "") return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function SectionTitle({ children }: { children: string }) {
  return (
    <div
      style={{
        fontSize: "var(--font-size-2xs)",
        letterSpacing: "0.08em",
        color: "var(--text-mute)",
        marginBottom: 6,
        textTransform: "uppercase",
      }}
    >
      {children}
    </div>
  );
}

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const noteStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "6px 10px",
  border: "1px solid var(--warn-soft)",
  borderRadius: 4,
  color: "var(--text-secondary)",
  fontSize: "var(--font-size-md)",
};

const gridStyle: CSSProperties = {
  display: "grid",
  gap: 2,
  maxWidth: 620,
};

const headStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "2px 4px",
  fontVariantNumeric: "tabular-nums",
};

const cellStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "6px 4px",
  border: "1px solid var(--border-row)",
  borderRadius: 3,
  background: "var(--surface-1)",
};

const cellAboveStyle: CSSProperties = {
  background: "var(--positive-soft-hex)",
};

const cellBelowStyle: CSSProperties = {
  background: "var(--negative-soft-hex)",
};

const monoStrongStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  fontWeight: 600,
};

const monoPrimaryStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
};

const monoMutedStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
};
