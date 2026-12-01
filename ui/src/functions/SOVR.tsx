/**
 * SOVR — Sovereign Monitor.
 *
 * Sovereign 10-year government yields for the curated set, from keyless OECD
 * series, plus spreads in basis points against Germany, the United States, Japan
 * and China, the euro-area AAA curve (ECB) and the agency ratings listed on the
 * Wikipedia "List of sovereign credit ratings" page.
 *
 * Four views behind Tabs:
 *  - Yields: benchmark KPI ribbon, then the country table with yield, spreads,
 *    ratings and the CDS column (always unavailable: no free licensable feed).
 *  - Curves: full yield curves by tenor (U.S. Treasury, ECB AAA, Japan MoF, Bank
 *    of Canada) as lines over tenors, plus the modeled 1-year-forward implied move
 *    per maturity. The implied move is a model output, not a forecast.
 *  - Map: the WorldMap coloured by 10Y yield or by spread against a benchmark.
 *  - History: monthly yields as a time-series chart; chips toggle countries.
 *
 * Honesty: a missing yield, spread or rating is an em dash, never zero. The
 * ratings panel states the revision it parsed, or why agency ratings are not
 * shown. CDS is reported as unavailable; the SRSK risk score is a separate,
 * computed view and is not presented as CDS.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  StatCard,
  StatusSection,
  Tabs,
} from "@/design-system";
import { BarChart, TimeSeriesChart, WorldMap, type BarSeries, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

type Benchmark = "DEU" | "USA" | "JPN" | "CHN";
type SovView = "yields" | "curves" | "map" | "history";
type MapMode = "yield" | Benchmark;

interface SovRating {
  sp: string | null;
  moodys: string | null;
  fitch: string | null;
  dbrs: string | null;
}

interface SovCountry {
  iso3: string;
  iso2?: string;
  name: string;
  yield_10y_pct: number | null;
  yield_as_of: string | null;
  yield_source: string | null;
  yield_gap_reason: string | null;
  spreads_bp: Partial<Record<Benchmark, number | null>>;
  rating: SovRating | null;
  cds_bp: null;
  cds_status: string;
}

interface SovBenchmark {
  iso3: string;
  name: string;
  yield_10y_pct: number | null;
  as_of: string | null;
  gap_reason: string | null;
}

interface SovHistory {
  iso3: string;
  name: string;
  points: { t: number; v: number }[];
}

interface SovCurvePoint {
  tenor: string;
  years: number;
  yield_pct: number | null;
  as_of: string | null;
}

interface SovImplied {
  maturity: string;
  years: number;
  current_pct: number | null;
  forward_1y_pct: number | null;
  implied_move_bp: number | null;
  method: string | null;
  gap_reason: string | null;
}

interface SovCurveCountry {
  id: string;
  name: string;
  source: string;
  as_of: string | null;
  points: SovCurvePoint[];
  implied: SovImplied[];
  gap_reason: string | null;
}

interface SovCurves {
  status?: "ok" | "partial" | "provider_unavailable" | "loading" | "not_requested";
  reason?: string | null;
  as_of?: string | null;
  tenors?: { label: string; years: number }[];
  countries?: SovCurveCountry[];
  not_covered?: { iso3: string; name: string; reason: string }[];
  method?: string;
  source?: string;
}

interface CurveImpliedRow extends SovImplied {
  rowKey: string;
  curveName: string;
  curveSource: string;
  curveGap: string | null;
}

interface SovData {
  curves?: SovCurves;
  status?:"ok" | "partial" | "provider_unavailable" | "not_requested" | "loading";
  /** Set while the backend cache is still filling: ask again after this many seconds. */
  retry_after_s?: number | null;
  reason?: string | null;
  source?: string;
  as_of?: string | null;
  fetched_at?: string | null;
  source_mode?: string;
  countries?: SovCountry[];
  benchmarks?: SovBenchmark[];
  history?: SovHistory[];
  history_months?: number;
  benchmark_codes?: Benchmark[];
  ratings?: {
    status?: "ok" | "unavailable" | "no_match" | "not_requested";
    reason?: string | null;
    page?: string;
    revision_id?: number | null;
    retrieved?: string | null;
    license?: string;
  };
  cds?: { status?: string; reason?: string };
}

const VIEW_OPTIONS: { id: SovView; label: string }[] = [
  { id: "yields", label: "Yields" },
  { id: "curves", label: "Curves" },
  { id: "map", label: "Map" },
  { id: "history", label: "History" },
];
const VIEW_IDS: readonly SovView[] = VIEW_OPTIONS.map((o) => o.id);

const MAP_OPTIONS: { value: MapMode; label: string }[] = [
  { value: "yield", label: "10Y yield" },
  { value: "DEU", label: "vs Germany" },
  { value: "USA", label: "vs US" },
  { value: "JPN", label: "vs Japan" },
  { value: "CHN", label: "vs China" },
];
const MAP_IDS: readonly MapMode[] = MAP_OPTIONS.map((o) => o.value);

const BENCHMARK_LABEL: Record<Benchmark, string> = {
  DEU: "Germany",
  USA: "US",
  JPN: "Japan",
  CHN: "China",
};
const BENCHMARKS: readonly Benchmark[] = ["DEU", "USA", "JPN", "CHN"];

const STATUS_TITLE: Record<string, string> = {
  provider_unavailable: "Yields unavailable",
  loading: "Loading yields",
  partial: "Partial yields",
  not_requested: "Live data off",
};

function pct(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(2)}%` : "—";
}

function bp(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(0)}`;
}

function bpOne(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}`;
}

function grade(value: string | null | undefined): string {
  return value && value.length > 0 ? value : "—";
}

export function SOVRPane({ code }: FunctionPaneProps) {
  const [view, setView] = usePersistentOption<SovView>(
    "showme.sovr.view",
    VIEW_IDS,
    "yields",
  );
  const [mapMode, setMapMode] = usePersistentOption<MapMode>(
    "showme.sovr.map",
    MAP_IDS,
    "yield",
  );
  const [hiddenCodes, setHiddenCodes] = useState<Set<string>>(() => new Set());

  const main = useFunction<SovData>({ code });
  const payload = main.data?.data;
  // A cold FRED cache answers "loading" while the downloads finish; ask again
  // soon instead of waiting for the hourly refresh (visible tab only).
  // Also set while a curve download (slow Treasury file) is still running with the yields ready.
  const retryAfter =
    payload && (payload.status === "loading" || payload.retry_after_s != null)
      ? (payload.retry_after_s ?? 15)
      : null;
  const refetchRef = useRef(main.refetch);
  refetchRef.current = main.refetch;
  useEffect(() => {
    if (retryAfter == null) return;
    const id = window.setTimeout(() => {
      if (document.visibilityState === "visible") refetchRef.current();
    }, retryAfter * 1000);
    return () => window.clearTimeout(id);
  }, [retryAfter, payload]);
  const isOk =
    main.state === "ok" && (payload?.status === "ok" || payload?.status === "partial");
  const countries = useMemo(() => payload?.countries ?? [], [payload]);
  const benchmarks = useMemo(() => payload?.benchmarks ?? [], [payload]);
  const history = useMemo(() => payload?.history ?? [], [payload]);
  const curves = payload?.curves;
  const curvesReady = (curves?.countries ?? []).some((c) => c.points.length > 0);
  const yieldsReady = isOk && countries.length > 0;
  // Yields unavailable but curves answered: the Curves view stands alone, so the pane does not go blank.
  const curvesOnly = !yieldsReady && curvesReady;
  const activeView: SovView = curvesOnly ? "curves" : view;

  const yieldMap = useMemo(() => {
    const out: Record<string, number | null> = {};
    for (const c of countries) out[c.iso3] = c.yield_10y_pct;
    return out;
  }, [countries]);

  const spreadMap = useMemo(() => {
    const out: Record<string, number | null> = {};
    if (mapMode === "yield") return out;
    for (const c of countries) out[c.iso3] = c.spreads_bp[mapMode] ?? null;
    return out;
  }, [countries, mapMode]);

  const subtitle = `${payload?.source ?? "10Y yields, spreads and ratings"}`;
  const pillTone = isOk
    ? "positive"
    : payload?.status === "not_requested"
      ? "muted"
      : "warn";
  const pillText = isOk
    ? payload?.status === "partial"
      ? "partial"
      : "live"
    : (payload?.status ?? "—").replace("_", " ");
  const ratingsNote = payload?.ratings;
  const ratingsOk = ratingsNote?.status === "ok";

  const columns = useMemo<DataGridColumn<SovCountry>[]>(
    () => [
      {
        key: "name",
        header: "Country",
        width: 170,
        render: (c) => (
          <span>
            {c.name} <span className="u-text-mute">{c.iso3}</span>
          </span>
        ),
      },
      {
        key: "yield",
        header: "10Y",
        numeric: true,
        width: 96,
        sortable: true,
        sortValue: (c) => c.yield_10y_pct,
        render: (c) => (
          <span
            style={numericStyle}
            title={
              c.yield_gap_reason ?? (c.yield_as_of ? `as of ${c.yield_as_of}` : undefined)
            }
          >
            {pct(c.yield_10y_pct)}
          </span>
        ),
      },
      ...BENCHMARKS.map<DataGridColumn<SovCountry>>((b) => ({
        key: `vs_${b}`,
        header: `vs ${BENCHMARK_LABEL[b]} bp`,
        numeric: true,
        width: 110,
        sortable: true,
        sortValue: (c) => c.spreads_bp[b] ?? null,
        render: (c) =>
          c.iso3 === b ? (
            <span className="u-text-mute" style={numericStyle}>
              benchmark
            </span>
          ) : (
            <span style={numericStyle}>{bp(c.spreads_bp[b])}</span>
          ),
      })),
      {
        key: "sp",
        header: "S&P",
        width: 70,
        render: (c) => <span style={numericStyle}>{grade(c.rating?.sp)}</span>,
      },
      {
        key: "moodys",
        header: "Moody's",
        width: 84,
        render: (c) => <span style={numericStyle}>{grade(c.rating?.moodys)}</span>,
      },
      {
        key: "fitch",
        header: "Fitch",
        width: 70,
        render: (c) => <span style={numericStyle}>{grade(c.rating?.fitch)}</span>,
      },
      {
        key: "dbrs",
        header: "DBRS",
        width: 70,
        render: (c) => <span style={numericStyle}>{grade(c.rating?.dbrs)}</span>,
      },
      {
        key: "cds",
        header: "CDS bp",
        numeric: true,
        width: 90,
        render: () => (
          <span
            className="u-text-mute"
            style={numericStyle}
            title={payload?.cds?.reason ?? "No free licensable CDS feed"}
          >
            n/a
          </span>
        ),
      },
    ],
    [payload],
  );

  const yieldsView = (
    <div className="u-grid-gap-14">
      <section aria-label="Benchmark yields" style={kpiGridStyle}>
        {benchmarks.map((b) => (
          <StatCard
            key={b.iso3}
            label={b.iso3 === "EA-AAA" ? "Euro AAA 10Y" : `${b.name} 10Y`}
            value={pct(b.yield_10y_pct)}
            caption={b.as_of ? `as of ${b.as_of}` : (b.gap_reason ?? "no observation")}
            tone="neutral"
          />
        ))}
      </section>
      <DataGrid<SovCountry>
        columns={columns}
        rows={countries}
        rowKey={(c) => c.iso3}
        ariaLabel="Sovereign yields and spreads"
        density="compact"
        defaultSortKey="yield"
        defaultSortDir="descending"
      />
      <div className="u-grid-gap-8">
        <p role="note" className="u-text-mute" style={noteStyle}>
          Spreads are yield differences in basis points, computed only when both
          observations are within 62 days. Gaps show a dash.
        </p>
        <p role="note" className="u-text-mute" style={noteStyle}>
          CDS: unavailable.{" "}
          {payload?.cds?.reason ?? "No free licensable CDS feed is wired."}
        </p>
        {ratingsOk ? (
          <p role="note" className="u-text-mute" style={noteStyle}>
            Ratings from the Wikipedia sovereign ratings list, revision{" "}
            {ratingsNote?.revision_id ?? "—"}
            {ratingsNote?.retrieved ? ` (retrieved ${ratingsNote.retrieved})` : ""}.
            Ungraded cells show a dash. Wikipedia text, CC BY-SA 4.0.
          </p>
        ) : (
          <p role="note" className="u-text-mute" style={noteStyle}>
            Agency ratings are not shown:{" "}
            {ratingsNote?.reason ?? "the ratings source did not answer"}. Agency ratings are
            not available free for every sovereign here. The computed sovereign risk score
            is in SRSK.
          </p>
        )}
      </div>
    </div>
  );

  const mapView = (
    <div className="u-grid-gap-14">
      <SegmentedControl
        label="MAP"
        value={mapMode}
        options={MAP_OPTIONS}
        onChange={setMapMode}
      />
      <WorldMap
        keyBy="iso3"
        values={mapMode === "yield" ? yieldMap : spreadMap}
        scale={mapMode === "yield" ? "sequential" : "diverging"}
        valueFormat={
          mapMode === "yield"
            ? { suffix: "%", decimals: 2 }
            : { suffix: " bp", decimals: 0 }
        }
        valueLabel={
          mapMode === "yield"
            ? "10Y yield"
            : `Spread vs ${BENCHMARK_LABEL[mapMode as Benchmark] ?? ""}`
        }
        height={340}
        source={payload?.source ?? null}
        asOf={payload?.as_of ?? null}
        exportName={`sovr-map-${mapMode}`}
        emptyText="No sovereign yields to map"
        testId="sovr-map"
      />
    </div>
  );

  const series = useMemo<TsSeries[]>(
    () =>
      history.map((h) => ({
        id: h.iso3,
        label: h.name,
        points: h.points.map((p) => ({ t: p.t, v: p.v })),
        hidden: hiddenCodes.has(h.iso3),
      })),
    [history, hiddenCodes],
  );

  const toggle = (iso3: string) =>
    setHiddenCodes((prev) => {
      const next = new Set(prev);
      if (next.has(iso3)) next.delete(iso3);
      else next.add(iso3);
      return next;
    });

  const historyView = (
    <div className="u-grid-gap-14">
      <div role="group" aria-label="Countries shown" style={chipRowStyle}>
        {history.map((h) => {
          const off = hiddenCodes.has(h.iso3);
          return (
            <button
              key={h.iso3}
              type="button"
              className="btn"
              aria-pressed={!off}
              onClick={() => toggle(h.iso3)}
              style={{ opacity: off ? 0.5 : 1 }}
            >
              {h.iso3}
            </button>
          );
        })}
      </div>
      {series.some((s) => s.points.length > 0) ? (
        <TimeSeriesChart
          series={series}
          height={320}
          valueFormat={{ suffix: "%", decimals: 2 }}
          source={payload?.source ?? null}
          asOf={payload?.as_of ?? null}
          exportName="sovr-history"
          hidePresets
          hideValueModes
          emptyText="No monthly yields for the selected countries"
        />
      ) : (
        <Empty
          title="No history"
          body="No monthly yield observations were returned."
          icon="∿"
        />
      )}
    </div>
  );

  const curveCategories = useMemo(() => (curves?.tenors ?? []).map((t) => t.label), [curves]);

  const curveSeries = useMemo<BarSeries[]>(
    () =>
      (curves?.countries ?? [])
        .filter((c) => c.points.length > 0)
        .map((c) => ({
          id: c.id,
          label: c.name,
          kind: "line" as const,
          // A curve runs through the tenors this source publishes.
          connectGaps: true,
          values: curveCategories.map(
            (label) => c.points.find((p) => p.tenor === label)?.yield_pct ?? null,
          ),
        })),
    [curves, curveCategories],
  );

  const impliedRows = useMemo<CurveImpliedRow[]>(
    () =>
      (curves?.countries ?? []).flatMap((c) =>
        c.implied.map((row) => ({
          ...row,
          rowKey: `${c.id}-${row.maturity}`,
          curveName: c.name,
          curveSource: c.source,
          curveGap: c.gap_reason,
        })),
      ),
    [curves],
  );

  const impliedColumns = useMemo<DataGridColumn<CurveImpliedRow>[]>(
    () => [
      {
        key: "curve",
        header: "Curve",
        width: 180,
        render: (r) => (
          <span title={r.curveSource}>
            {r.curveName} {r.curveGap ? <span className="u-text-mute">no points</span> : null}
          </span>
        ),
      },
      {
        key: "maturity",
        header: "Maturity",
        width: 84,
        render: (r) => <span style={numericStyle}>{r.maturity}</span>,
      },
      {
        key: "current",
        header: "Current",
        numeric: true,
        width: 96,
        sortable: true,
        sortValue: (r) => r.current_pct,
        render: (r) => <span style={numericStyle}>{pct(r.current_pct)}</span>,
      },
      {
        key: "forward",
        header: "1Y-forward (modeled)",
        numeric: true,
        width: 150,
        sortable: true,
        sortValue: (r) => r.forward_1y_pct,
        render: (r) => <span style={numericStyle}>{pct(r.forward_1y_pct)}</span>,
      },
      {
        key: "move",
        header: "Implied move bp",
        numeric: true,
        width: 140,
        sortable: true,
        sortValue: (r) => r.implied_move_bp,
        render: (r) => (
          <span
            style={numericStyle}
            title={r.gap_reason ?? r.curveGap ?? "Forward minus current yield"}
          >
            {bpOne(r.implied_move_bp)}
          </span>
        ),
      },
      {
        key: "basis",
        header: "Basis",
        width: 230,
        render: (r) => (
          <span className="u-text-mute">
            {r.implied_move_bp == null
              ? (r.gap_reason ?? r.curveGap ?? "no value")
              : (r.method ?? "")}
          </span>
        ),
      },
    ],
    [],
  );

  const curvesView = (
    <div className="u-grid-gap-14">
      {curveSeries.length > 0 ? (
        <BarChart
          categories={curveCategories}
          series={curveSeries}
          height={300}
          valueFormat={{ suffix: "%", decimals: 2 }}
          title="Yield curves by tenor"
          source={curves?.source ?? null}
          asOf={curves?.as_of ?? null}
          exportName="sovr-curves"
          showValues="never"
          emptyText="No curve points for the sources that answered"
        />
      ) : (
        <Empty
          title={
            curves?.status === "loading"
              ? "Loading curves"
              : curves?.status === "not_requested"
                ? "Live data off"
                : "No yield curve"
          }
          body={curves?.reason ?? "No sovereign yield curve could be read."}
          icon="∿"
        />
      )}
      {impliedRows.length > 0 ? (
        <DataGrid<CurveImpliedRow>
          columns={impliedColumns}
          rows={impliedRows}
          rowKey={(r) => r.rowKey}
          ariaLabel="Modeled 1-year-forward implied moves"
          density="compact"
        />
      ) : null}
      <div className="u-grid-gap-8">
        <p role="note" className="u-text-mute" style={noteStyle}>
          {curves?.method ??
            "Modeled, not a forecast: the 1-year-forward yield is implied by the published curve."}
        </p>
        <div role="note" className="u-text-mute" style={noteStyle}>
          <p style={noteStyle}>
            Tenors are spaced evenly along the axis (one slot per published tenor), not to scale by years.
          </p>
          {(curves?.countries ?? []).map((c) => (
            <p key={c.id} style={noteStyle}>
              {c.name} · {c.source} ·{" "}
              {c.points.length > 0
                ? `as of ${c.as_of ?? "unknown"}`
                : `no points: ${c.gap_reason ?? "no observations"}`}
            </p>
          ))}
          {(curves?.not_covered ?? []).map((n) => (
            <p key={n.iso3} style={noteStyle}>
              {n.name}: {n.reason}
            </p>
          ))}
        </div>
      </div>
    </div>
  );

  const body = (
    <PaneState
      state={main.state}
      error={main.error}
      empty={!yieldsReady && !curvesReady}
      emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? "No yields"}
      emptyBody={payload?.reason ?? "No sovereign 10Y yield could be read."}
      emptyIcon="◎"
      onRetry={main.refetch}
    >
      <div className="u-grid-gap-14">
        {curvesOnly ? (
          <p role="note" className="u-text-mute" style={noteStyle}>
            Sovereign yields are unavailable:{" "}
            {(payload?.reason ?? "no 10Y yield could be read").replace(/[.\s]+$/, "")}. The yield
            curves below come from other sources and did answer.
          </p>
        ) : (
          <Tabs
            items={VIEW_OPTIONS}
            active={activeView}
            onChange={(id) => setView(id as SovView)}
            variant="segmented"
            ariaLabel="Sovereign views"
          />
        )}
        {activeView === "curves"
          ? curvesView
          : activeView === "map"
            ? mapView
            : activeView === "history"
              ? historyView
              : yieldsView}
      </div>
    </PaneState>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Sovereign Monitor"
          subtitle={subtitle}
          trailing={
            <FunctionControlGroup>
              <Pill tone={pillTone} variant="soft">
                {pillText}
              </Pill>
            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection label="source" value={payload?.source ?? "—"} tone="accent" />
          <StatusSection label="as of" value={payload?.as_of ?? "—"} tone="accent" />
          <StatusSection
            label="ratings"
            value={
              ratingsOk && ratingsNote?.revision_id
                ? `rev ${ratingsNote.revision_id}`
                : "not shown"
            }
            tone={ratingsOk ? "accent" : "neutral"}
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── styles ─────────────────────────────────────────────────────────── */

const numericStyle = { fontVariantNumeric: "tabular-nums", textAlign: "right" } as const;
const noteStyle = { margin: 0, fontSize: 12, lineHeight: 1.5 } as const;
const kpiGridStyle = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))",
  gap: 10,
} as const;
const chipRowStyle = { display: "flex", flexWrap: "wrap", gap: 6 } as const;
