/**
 * CRVF — Yield Curve.
 *
 * Sovereign yield curve ordered by maturity. Header: tenor count + data-mode
 * pill + refresh. Body: headline cards (2s10s slope, long-short slope, 10Y
 * reference, front yield), a multi-curve overlay through the shared SurfaceView
 * (today, 1 week, 1 month, 3 months and 1 year ago, all from the same FRED
 * history; legend toggles per curve), a change-vs-today bar track by tenor, and
 * the tenor table with spread-vs-reference in bps.
 *
 * Data honesty: when the live FRED curve is not used, the backend returns its
 * labelled computed-model curve and the pane shows a MODEL FIXTURE pill plus
 * an inline notice with the backend's reason. Keyless official curves (EA, JP,
 * CA) are shown live with their own source label, never as the model. A country
 * with no wired curve returns an explicit unavailable state, never the US levels
 * under another label. The Compare chips overlay other official curves on the
 * same tenor axis; a curve that cannot be fetched is listed as unavailable and
 * left off the chart. A snapshot tenor with no observation inside the tolerance
 * is a gap (—), never a carried-forward value. The tenor chips send the `tenors`
 * filter; with none picked the full curve comes back. The country select sends
 * `country` for non-US choices, and the Live FRED switch sends `live_curve=false`
 * to request the labelled model curve.
 *
 * The Period row sends `lookback` (1D, 5D, 1M, 3M, 1Y) to compare the curve with
 * the level one lookback ago, and `start_date` / `end_date` to draw the curve as
 * published on a date from its publisher's history: FRED for US, and the ECB, MoF
 * and Bank of Canada histories for EA, JP and CA. A dated request draws each
 * Compare overlay on the same dates from its own history. The labelled model and
 * unwired countries return the backend's explicit unavailable state. Invalid or
 * ignored dates are shown in the pane, never guessed.
 */
import { useMemo, useState, type CSSProperties } from "react";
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
import { BarChart, SurfaceView, type BarSeries, type SurfaceData } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { PersistentSurfaceView } from "./surface/PersistentSurfaceView";
import { CsvImportedSurface } from "./surface/CsvImportedSurface";
import { SurfaceMetricsStrip } from "./surface/SurfaceMetricsStrip";
import { SurfaceInspectorToggle } from "./surface/SurfaceInspectorToggle";
import { inspectorGridFromSurfaceData, lineageFromEnvelope } from "./surface/SurfaceInspector";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";

interface CRVFRow {
  country?: string;
  tenor?: string;
  tenor_years?: number;
  yield?: number;
  as_of?: string;
}

interface CRVFSnapshotPoint {
  tenor?: string;
  tenor_years?: number;
  yield?: number | null;
  as_of?: string | null;
}

interface CRVFCurve {
  id: string;
  label: string;
  /** Publisher of this curve's yields (FRED, or the official source of a non-US curve). */
  source?: string;
  target_date?: string;
  available_tenors?: number;
  points: CRVFSnapshotPoint[];
}

interface CRVFData {
  status?: string;
  reason?: string;
  rows?: CRVFRow[];
  curve?: CRVFRow[];
  curves?: CRVFCurve[];
  summary?: {
    country?: string;
    tenors?: number;
    source_mode?: string;
    source_label?: string;
    latest_10y?: number;
    as_of?: string | null;
    snapshot_anchor?: string | null;
  };
  compare_status?: CRVFCompareStatus[];
  date_range?: CRVFDateRange;
  methodology?: string;
  field_dictionary?: Record<string, unknown>;
}

interface CRVFDateRange {
  applied?: boolean;
  lookback?: string | null;
  lookback_days?: number | null;
  start_date?: string | null;
  end_date?: string | null;
  anchor_date?: string | null;
  comparison_date?: string | null;
  warnings?: string[];
}

interface CRVFCompareStatus {
  id: string;
  status: string;
  reason?: string;
  tenors?: number;
  as_of?: string | null;
}

// Mirrors the CRVF manifest `tenors` options (backend crvf_seed.py).
const TENOR_OPTIONS = ["1M", "3M", "6M", "1Y", "2Y", "3Y", "5Y", "7Y", "10Y", "20Y", "30Y"];
// Mirrors the CRVF manifest `country` options (backend crvf_seed.py). US (FRED),
// EA, JP and CA are live official curves; the others return the backend's
// explicit unavailable state.
const COUNTRY_OPTIONS = ["US", "EA", "DE", "JP", "GB", "FR", "IT", "ES", "AU", "CA", "TR"];
// Mirrors the CRVF manifest `compare` options: curves that can be overlaid.
// Mirrors the CRVF manifest `lookback` options (backend crvf_seed.py).
const LOOKBACK_OPTIONS = ["1D", "5D", "1M", "3M", "1Y"] as const;
const LOOKBACK_TEXT: Record<string, string> = {
  "1D": "one day ago",
  "5D": "seven calendar days ago (about five trading days)",
  "1M": "one month ago",
  "3M": "three months ago",
  "1Y": "one year ago",
};
const COMPARE_OPTIONS: ReadonlyArray<{ code: string; name: string }> = [
  { code: "US", name: "United States (FRED)" },
  { code: "EA", name: "Euro area AAA (ECB)" },
  { code: "JP", name: "Japan (MoF JGB)" },
  { code: "CA", name: "Canada (Bank of Canada)" },
];

export function CRVFPane({ code, symbol }: FunctionPaneProps) {
  const effectiveSymbol =
    symbol || defaultSymbolForFunction(code, ["EQUITY", "BOND"]);
  const [tenorPick, setTenorPick] = useState<string[]>([]);
  const [country, setCountry] = useState("US");
  const [live, setLive] = useState(true);
  const [comparePick, setComparePick] = useState<string[]>([]);
  const [lookback, setLookback] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  // Defaults send no params: the backend serves the US live curve. Only the
  // non-default choices are sent.
  const requestParams = useMemo(() => {
    const params: Record<string, unknown> = {};
    if (country !== "US") params.country = country;
    if (!live) params.live_curve = false;
    if (tenorPick.length) params.tenors = tenorPick;
    const overlay = comparePick.filter((c) => c !== country);
    if (overlay.length) params.compare = overlay;
    if (lookback) params.lookback = lookback;
    if (startDate) params.start_date = startDate;
    if (endDate) params.end_date = endDate;
    return Object.keys(params).length ? params : undefined;
  }, [country, live, tenorPick, comparePick, lookback, startDate, endDate]);
  const dateActive = !!(lookback || startDate || endDate);
  const clearDates = () => {
    setLookback("");
    setStartDate("");
    setEndDate("");
  };
  const toggleCompare = (code: string) => {
    setComparePick((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code],
    );
  };
  const toggleTenor = (tenor: string) => {
    setTenorPick((prev) => {
      const next = new Set(prev);
      if (next.has(tenor)) next.delete(tenor);
      else next.add(tenor);
      return TENOR_OPTIONS.filter((t) => next.has(t));
    });
  };
  const { state, data, error, refetch } = useFunction<CRVFData>({
    code,
    symbol: effectiveSymbol,
    params: requestParams,
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const rows: CRVFRow[] = useMemo(() => {
    const raw = payload?.curve && payload.curve.length ? payload.curve : payload?.rows ?? [];
    return [...raw]
      .filter((r) => typeof r.tenor_years === "number" && typeof r.yield === "number")
      .sort((a, b) => (a.tenor_years ?? 0) - (b.tenor_years ?? 0));
  }, [payload]);

  const summary = payload?.summary;
  const sourceMode = summary?.source_mode ?? "computed_model";
  const isUnavailable = payload?.status === "provider_unavailable";
  // A model fixture is only a payload that says so: while loading there is no
  // payload yet, so the header must not claim a model before the data exists.
  const isModelFixture = !!payload && sourceMode === "computed_model";
  // Provenance follows the data actually drawn: the labelled model never carries the FRED label,
  // and an official non-US curve carries its own publisher label.
  const curveSource = isModelFixture
    ? "Computed model (labelled, not live)"
    : summary?.source_label ?? "FRED DGS* Treasury curve";
  const compareFailures = (payload?.compare_status ?? []).filter((s) => s.status !== "ok");
  const asOf = summary?.as_of ?? rows[rows.length - 1]?.as_of?.slice(0, 10) ?? null;
  // The backend reason for the fallback (a FRED failure, or reference mode
  // requested). Never a guessed cause such as a missing key.
  const fixtureCause = data?.warnings?.[0] ?? "reference curve requested";
  // Dated view: name the anchor and comparison dates, then any lookback or date input the backend ignored.
  const dateRange = payload?.date_range;
  const dateNotes: string[] = [];
  if (dateRange?.applied) {
    const anchor = dateRange.anchor_date ?? "the latest observation";
    const compared = dateRange.comparison_date ? `, compared with ${dateRange.comparison_date}` : "";
    // Name the publisher whose observation dates the rows carry: FRED for US, the
    // official publisher for EA, JP and CA. Never FRED under another country's label.
    const dateSource =
      sourceMode === "sovereign_official"
        ? `${summary?.source_label ?? "its official publisher"} observation date`
        : "FRED observation date";
    dateNotes.push(
      `Dated view: the curve as published on ${anchor}${compared}. Each tenor shows its own ${dateSource}; a tenor with no observation inside the tolerance is a gap.`,
    );
  }
  dateNotes.push(...(dateRange?.warnings ?? []));

  const ref = useMemo(() => deriveReference(rows, summary?.latest_10y), [rows, summary?.latest_10y]);
  const stats = useMemo(() => deriveCurveStats(rows), [rows]);

  // Overlay curves from the backend; a fixture or unavailable payload falls back
  // to the single live curve, so the overlay never invents history.
  const curves: CRVFCurve[] = useMemo(() => {
    const fromBackend = (payload?.curves ?? []).filter((c) => (c.available_tenors ?? 0) > 0);
    if (fromBackend.length) return fromBackend;
    if (!rows.length) return [];
    return [
      {
        id: "live",
        label: isModelFixture ? "Model curve" : "Live curve",
        target_date: asOf ?? undefined,
        available_tenors: rows.length,
        points: rows.map((r) => ({ tenor: r.tenor, tenor_years: r.tenor_years, yield: r.yield, as_of: r.as_of ?? null })),
      },
    ];
  }, [payload, rows, isModelFixture, asOf]);
  const overlay = useMemo(() => overlayGrid(curves), [curves]);
  const changes = useMemo(() => changeTrack(curves), [curves]);
  const spread = useMemo(() => spreadTrack(curves), [curves]);
  // Every drawn curve names its own publisher, so an overlay of FRED and an
  // official curve never carries only the primary's label.
  const chartSource = useMemo(() => {
    const drawn = Array.from(
      new Set(curves.map((c) => c.source).filter((s): s is string => !!s)),
    );
    return drawn.length ? drawn.join(" · ") : curveSource;
  }, [curves, curveSource]);

  const COLS: DataGridColumn<CRVFRow>[] = useMemo(
    () => [
      {
        key: "tenor",
        header: "Tenor",
        width: 96,
        render: (r) => <span style={monoStrongStyle}>{r.tenor ?? "—"}</span>,
      },
      {
        key: "tenor_years",
        header: "Maturity",
        numeric: true,
        width: 104,
        render: (r) => (
          <span style={monoMutedStyle}>
            {r.tenor_years != null ? `${fmtYears(r.tenor_years)}y` : "—"}
          </span>
        ),
      },
      {
        key: "yield",
        header: "Yield",
        numeric: true,
        width: 110,
        render: (r) => (
          <span style={monoPrimaryStyle}>{fmtPct(r.yield)}</span>
        ),
      },
      {
        key: "spread",
        header: `Spread vs ${ref.tenor ?? "ref"}`,
        numeric: true,
        width: 150,
        render: (r) => {
          const bps =
            typeof r.yield === "number" && ref.yield != null
              ? (r.yield - ref.yield) * 100
              : null;
          return (
            <span style={{ ...monoStrongStyle, color: bpsColor(bps) }}>
              {fmtSignedBps(bps)}
            </span>
          );
        },
      },
      {
        key: "as_of",
        header: "As of",
        width: 116,
        render: (r) => (
          <span style={monoMutedStyle}>{String(r.as_of ?? "—").slice(0, 10)}</span>
        ),
      },
    ],
    [ref],
  );

  const body =
    state === "loading" || state === "idle" ? (
      <div className="u-grid-gap-8">
        <Skeleton height={190} />
        <Skeleton height={20} />
        <Skeleton height={20} />
        <Skeleton height={20} width="80%" />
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
    ) : payload?.status === "provider_unavailable" ? (
      <>
        <Empty
          title={`Curve unavailable — ${summary?.country ?? "country"}`}
          body={payload.reason ?? "The backend has no curve for this country."}
          icon="!"
          action={
            <button onClick={refetch} className="btn">
              Retry
            </button>
          }
        />
        {/* The failed request stays inspectable: its provider chain, timing and reason. */}
        <SurfaceInspectorToggle
          inspector={{
            payload,
            grid: null,
            exportName: "crvf-curves",
            testId: "crvf-unavailable",
            lineage: lineageFromEnvelope({
              sources: data?.sources,
              sourceLabel: curveSource,
              asOf,
              ok: false,
              reason: payload.reason ?? null,
              elapsedMs: data?.elapsed_ms ?? null,
              grid: null,
            }),
            summary: [
              { label: "Source", value: curveSource },
              { label: "As of", value: asOf ?? "—" },
            ],
          }}
        />
      </>
    ) : payload?.status === "empty" ? (
      <>
        <Empty
          title="No curve points for this selection"
          body={payload.reason ?? "The tenor filter matches no curve point."}
          icon="∅"
          action={
            dateActive ? (
              <button type="button" onClick={clearDates} className="btn">
                Clear dates
              </button>
            ) : (
              <button type="button" onClick={() => setTenorPick([])} className="btn">
                Clear tenor filter
              </button>
            )
          }
        />
        {/* An empty answer stays inspectable: the Log shows the provider chain and the fetch timing. */}
        <SurfaceInspectorToggle
          inspector={{
            payload,
            grid: null,
            exportName: "crvf-curves",
            testId: "crvf-empty",
            lineage: lineageFromEnvelope({
              sources: data?.sources,
              sourceLabel: curveSource,
              asOf,
              ok: true,
              reason: payload.reason ?? null,
              elapsedMs: data?.elapsed_ms ?? null,
              grid: null,
            }),
            summary: [
              { label: "Source", value: curveSource },
              { label: "As of", value: asOf ?? "—" },
            ],
          }}
        />
      </>
    ) : rows.length === 0 ? (
      <Empty
        title="No curve returned"
        body="The backend returned no tenor points — retry or check the curve provider."
        icon="∅"
        action={
          <button onClick={refetch} className="btn">
            Retry
          </button>
        }
      />
    ) : (
      <div className="u-grid-gap-14">
        {isModelFixture ? (
          <div role="note" style={noticeStyle}>
            <strong>Computed-model curve.</strong> The live FRED curve was not
            used ({fixtureCause}), so the backend served its labelled reference
            fixture — these are static levels, NOT live market yields.
          </div>
        ) : null}
        <section style={kpiGridStyle} aria-label="CRVF curve stats">
          <StatCard
            label="2s10s slope"
            value={fmtSignedBps(stats.slope2s10s)}
            caption={
              stats.slope2s10s == null
                ? "NEEDS 2Y AND 10Y"
                : stats.slope2s10s < 0
                  ? "INVERTED"
                  : "UPWARD"
            }
            tone={stats.slope2s10s != null && stats.slope2s10s < 0 ? "negative" : "neutral"}
          />
          <StatCard
            label="Long-short"
            value={fmtSignedBps(stats.slopeLongShort)}
            caption="30Y − 1M"
            tone="neutral"
          />
          <StatCard
            label={`${ref.tenor ?? "REF"} reference`}
            value={fmtPct(ref.yield)}
            caption="SPREAD BASE FOR TABLE"
            tone="neutral"
          />
          <StatCard
            label="Front yield"
            value={fmtPct(stats.frontYield)}
            caption={`TENOR ${stats.frontTenor ?? "—"}`}
            tone="neutral"
          />
        </section>
        {dateNotes.length ? (
          <div role="note" data-testid="crvf-date-note" style={noticeStyle}>
            {dateNotes.map((line) => (
              <div key={line}>{line}</div>
            ))}
          </div>
        ) : null}
        {overlay ? (
          <>
            <SurfaceMetricsStrip z={overlay.z} unit="%" />
            <PersistentSurfaceView
              storageKey="showme.crvf.overlay-view"
              initialView="lines"
              data={overlay}
              height={230}
              source={chartSource}
              asOf={asOf}
              note={overlayNote(curves, sourceMode, compareFailures, dateRange?.applied === true)}
              exportName="crvf-curves"
              testId="crvf-overlay"
            />
            <SurfaceInspectorToggle
              inspector={{
                payload,
                grid: inspectorGridFromSurfaceData(overlay),
                exportName: "crvf-curves",
                testId: "crvf",
                lineage: lineageFromEnvelope({
                  sources: data?.sources,
                  sourceLabel: chartSource,
                  asOf,
                  ok: !!payload && !isUnavailable,
                  reason: crvfFallbackReason({
                    unavailableReason: isUnavailable ? (payload?.reason ?? null) : null,
                    modelFixture: isModelFixture,
                    modelCause: payload?.reason ?? fixtureCause,
                    compareFailures,
                  }),
                  elapsedMs: data?.elapsed_ms ?? null,
                  grid: inspectorGridFromSurfaceData(overlay),
                }),
                summary: [
                  { label: "Source", value: chartSource },
                  { label: "As of", value: asOf ?? "—" },
                  { label: "Curves", value: curves.length },
                ],
              }}
            />
          </>
        ) : null}
        {spread ? (
          <SurfaceView
            data={spread}
            views={["lines", "table"]}
            defaultView="lines"
            height={180}
            source={chartSource}
            asOf={asOf}
            note="Each line is a curve minus the reference curve (today), in bp. A gap means one leg has no observation on that tenor."
            exportName="crvf-spread-track"
            testId="crvf-spread-track"
          />
        ) : null}
        {changes ? (
          <BarChart
            title="Change vs today by tenor"
            categories={changes.categories}
            series={changes.series}
            mode="grouped"
            valueFormat={{ suffix: " bp", decimals: 0 }}
            height={180}
            source={chartSource}
            asOf={asOf}
            exportName="crvf-change-vs-today"
            testId="crvf-change-track"
          />
        ) : null}
        <DataGrid
          columns={COLS}
          rows={rows}
          rowKey={(r, i) => `${r.tenor ?? "t"}-${i}`}
          density="compact"
          ariaLabel="CRVF tenor table"
        />
        <details className="surf-csv-import" data-testid="crvf-csv-import">
          <summary>Your CSV for this curve</summary>
          <CsvImportedSurface
            schema="crvf"
            axes={{ xLabel: "Maturity", yLabel: "Date", zLabel: "Yield", unit: "%" }}
            title="Yield curve (your CSV)"
            testId="crvf-csv"
          />
        </details>
      </div>
    );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Yield Curve — ${summary?.country ?? "US"}`}
          subtitle={`${rows.length} tenors${asOf ? ` · as of ${asOf}` : ""}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {rows.length} tenors
              </Pill>
              <Pill
                tone={isUnavailable || isModelFixture ? "warn" : payload ? "positive" : "muted"}
                variant="soft"
                withDot={!!payload && !isModelFixture && !isUnavailable}
              >
                {isUnavailable
                  ? "unavailable"
                  : isModelFixture
                    ? "model fixture"
                    : payload
                      ? sourceMode === "sovereign_official"
                        ? "official live"
                        : "FRED live"
                      : "FRED"}
              </Pill>
              <LoadStatePill state={state} status={sourceMode} />
            </FunctionControlGroup>
          }
        />
        <div role="group" aria-label="Curve controls" style={tenorBarStyle}>
          <label style={tenorChipStyle}>
            Country{" "}
            <select
              aria-label="Country"
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              style={selectStyle}
            >
              {COUNTRY_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            aria-pressed={live}
            onClick={() => setLive((v) => !v)}
            style={live ? tenorChipOnStyle : tenorChipStyle}
            title="On: FRED live US curve. Off: the labelled computed-model curve (not live)."
          >
            Live FRED
          </button>
        </div>
        <div role="group" aria-label="Compare curves" style={tenorBarStyle}>
          <span style={monoMutedStyle}>Compare</span>
          {COMPARE_OPTIONS.filter((o) => o.code !== country).map((o) => {
            const on = comparePick.includes(o.code);
            return (
              <button
                key={o.code}
                type="button"
                aria-pressed={on}
                title={`Overlay ${o.name} on the same tenor axis`}
                onClick={() => toggleCompare(o.code)}
                style={on ? tenorChipOnStyle : tenorChipStyle}
              >
                {o.code}
              </button>
            );
          })}
        </div>
        <div role="group" aria-label="Period" style={tenorBarStyle}>
          <span style={monoMutedStyle}>Lookback</span>
          {LOOKBACK_OPTIONS.map((option) => {
            const on = lookback === option;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={on}
                title={`Compare the curve with the level ${LOOKBACK_TEXT[option]} (Live: US FRED, EA, JP and CA history)`}
                onClick={() => setLookback(on ? "" : option)}
                style={on ? tenorChipOnStyle : tenorChipStyle}
              >
                {option}
              </button>
            );
          })}
          <label style={tenorChipStyle}>
            From{" "}
            <input
              type="date"
              aria-label="Start date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              style={selectStyle}
            />
          </label>
          <label style={tenorChipStyle}>
            To{" "}
            <input
              type="date"
              aria-label="End date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              style={selectStyle}
            />
          </label>
          {dateActive ? (
            <button type="button" onClick={clearDates} style={tenorChipStyle}>
              Clear dates
            </button>
          ) : null}
        </div>
        <div role="group" aria-label="Tenor filter" style={tenorBarStyle}>
          {TENOR_OPTIONS.map((t) => {
            const on = tenorPick.includes(t);
            return (
              <button
                key={t}
                type="button"
                aria-pressed={on}
                onClick={() => toggleTenor(t)}
                style={on ? tenorChipOnStyle : tenorChipStyle}
              >
                {t}
              </button>
            );
          })}
          {tenorPick.length ? (
            <button
              type="button"
              onClick={() => setTenorPick([])}
              style={tenorChipStyle}
            >
              All
            </button>
          ) : null}
        </div>
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection
            label="sources"
            value={data?.sources?.join(", ") || "—"}
          />
          <StatusDivider />
          <StatusSection label="mode" value={sourceMode} />
          <StatusDivider />
          <StatusSection label="tenors" value={rows.length} />
          <StatusDivider />
          <StatusSection label="curves" value={curves.length} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection
            label="country"
            value={summary?.country ?? "US"}
            tone="accent"
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── overlay ───────────────────────────────────────────────────────── */

/**
 * Why CRVF fell back, one line per cause for the inspector Log: an unavailable request keeps the
 * backend's reason; a labelled computed model names its cause; each overlay curve that did not draw
 * names its own reason. Null when every curve came from its provider.
 */
export function crvfFallbackReason(input: {
  unavailableReason: string | null;
  modelFixture: boolean;
  modelCause: string;
  compareFailures: CRVFCompareStatus[];
}): string | null {
  if (input.unavailableReason) return input.unavailableReason;
  const parts: string[] = [];
  if (input.modelFixture) parts.push(`computed model used: ${input.modelCause}`);
  for (const f of input.compareFailures) parts.push(`${f.id}: ${f.reason ?? f.status}`);
  return parts.length ? parts.join("; ") : null;
}

/** Curves as a shared grid: rows = curves (one line each), columns = tenors by maturity. */
/** Caption for the overlay: what is drawn, how each curve is dated, and what was not drawn. */
function overlayNote(
  curves: CRVFCurve[],
  sourceMode: string,
  failures: CRVFCompareStatus[],
  dated: boolean,
): string {
  const official = sourceMode === "sovereign_official";
  const parts: string[] = [];
  if (curves.length > 1) {
    parts.push(`Overlay: ${curves.map((c) => c.label).join(", ")}.`);
  } else {
    parts.push(
      official
        ? "Single curve: pick Compare to overlay another official curve."
        : "Single curve: the overlay needs FRED history to draw earlier curves.",
    );
  }
  if (dated) {
    parts.push(
      "Dated curves use each publisher's observation on or before the date (7-day tolerance), so the overlays share the same dates. A gap means no observation.",
    );
  } else {
    parts.push(
      official
        ? "Each curve is the latest published yield per tenor from its official publisher; a gap means the publisher has no such tenor."
        : "FRED snapshots use the observation on or before each date (7-day tolerance); official overlays use their latest published yield per tenor. A gap means no observation.",
    );
  }
  if (failures.length) {
    parts.push(
      `Not drawn: ${failures.map((s) => `${s.id} (${s.reason ?? s.status})`).join("; ")}.`,
    );
  }
  return parts.join(" ");
}

function overlayGrid(curves: CRVFCurve[]): SurfaceData | null {
  const years = new Map<string, number>();
  for (const curve of curves) {
    for (const p of curve.points) {
      if (p.tenor && !years.has(p.tenor)) years.set(p.tenor, p.tenor_years ?? 0);
    }
  }
  const tenors = [...years.keys()].sort((a, b) => (years.get(a) ?? 0) - (years.get(b) ?? 0));
  if (!tenors.length || !curves.length) return null;
  return {
    x: tenors.map((t) => years.get(t) ?? 0),
    y: curves.map((_, i) => i),
    z: curves.map((c) => tenors.map((t) => yieldOf(c.points, t))),
    xLabel: "Maturity",
    yLabel: "Curve",
    zLabel: "Yield",
    xTickLabels: tenors,
    yTickLabels: curves.map((c) => (c.target_date ? `${c.label} · ${c.target_date}` : c.label)),
    zFormat: { suffix: "%", decimals: 3 },
  };
}

/** Change versus the first (today) curve per tenor, in bp; a missing leg is a gap. */
function changeTrack(
  curves: CRVFCurve[],
): { categories: string[]; series: BarSeries[] } | null {
  // Only the real today curve is a reference: without it the track has no "vs today" meaning.
  const reference = curves.find((c) => c.id === "today");
  if (!reference || curves.length < 2) return null;
  const tenors = overlayGrid(curves)?.xTickLabels ?? [];
  if (!tenors.length) return null;
  const series: BarSeries[] = curves
    .filter((c) => c !== reference)
    .map((c) => ({
      id: c.id,
      label: c.label,
      values: tenors.map((t) => {
        const now = yieldOf(c.points, t);
        const base = yieldOf(reference.points, t);
        return now != null && base != null ? (now - base) * 100 : null;
      }),
    }))
    .filter((s) => s.values.some((v) => v != null));
  if (!series.length) return null;
  return { categories: tenors, series };
}

/** Each non-reference curve minus the reference (today) per tenor, in bp; a missing leg is a gap. */
export function spreadTrack(curves: CRVFCurve[]): SurfaceData | null {
  const reference = curves.find((c) => c.id === "today");
  const grid = overlayGrid(curves);
  if (!reference || curves.length < 2 || !grid?.xTickLabels) return null;
  const others = curves.filter((c) => c !== reference);
  const tenors = grid.xTickLabels;
  const z = others.map((c) =>
    tenors.map((t) => {
      const now = yieldOf(c.points, t);
      const base = yieldOf(reference.points, t);
      return now != null && base != null ? (now - base) * 100 : null;
    }),
  );
  if (!z.some((row) => row.some((v) => v != null))) return null;
  return {
    x: grid.x,
    y: others.map((_, i) => i),
    z,
    xLabel: "Maturity",
    yLabel: "Curve",
    zLabel: "Spread to reference",
    xTickLabels: tenors,
    yTickLabels: others.map((c) => c.label),
    zFormat: { suffix: " bp", decimals: 0 },
  };
}

function yieldOf(points: CRVFSnapshotPoint[], tenor: string): number | null {
  const hit = points.find((p) => p.tenor === tenor);
  return typeof hit?.yield === "number" && Number.isFinite(hit.yield) ? hit.yield : null;
}

/* ── stats helpers ─────────────────────────────────────────────────── */

function yieldAt(rows: CRVFRow[], tenor: string): number | null {
  const row = rows.find((r) => r.tenor === tenor);
  return typeof row?.yield === "number" ? row.yield : null;
}

interface CurveStats {
  slope2s10s: number | null;
  slopeLongShort: number | null;
  frontYield: number | null;
  frontTenor: string | null;
}

function deriveCurveStats(rows: CRVFRow[]): CurveStats {
  const y2 = yieldAt(rows, "2Y");
  const y10 = yieldAt(rows, "10Y");
  const y30 = yieldAt(rows, "30Y");
  const y1m = yieldAt(rows, "1M");
  const first = rows[0];
  return {
    slope2s10s: y2 != null && y10 != null ? (y10 - y2) * 100 : null,
    slopeLongShort: y1m != null && y30 != null ? (y30 - y1m) * 100 : null,
    frontYield: typeof first?.yield === "number" ? first.yield : null,
    frontTenor: first?.tenor ?? null,
  };
}

function deriveReference(
  rows: CRVFRow[],
  latest10y: number | undefined,
): { tenor: string | null; yield: number | null } {
  const row10 = rows.find((r) => r.tenor === "10Y");
  if (row10 && typeof row10.yield === "number") {
    return { tenor: "10Y", yield: row10.yield };
  }
  if (typeof latest10y === "number" && Number.isFinite(latest10y)) {
    return { tenor: "10Y", yield: latest10y };
  }
  const last = rows[rows.length - 1];
  if (last && typeof last.yield === "number") {
    return { tenor: last.tenor ?? null, yield: last.yield };
  }
  return { tenor: null, yield: null };
}

/* ── formatting ────────────────────────────────────────────────────── */

function fmtPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v.toFixed(3)}%`;
}

function fmtSignedBps(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)} bps`;
}

function fmtYears(v: number): string {
  return v < 1 ? v.toFixed(2) : String(v);
}

function bpsColor(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "var(--text-mute)";
  return v >= 0 ? "var(--positive)" : "var(--negative)";
}

/* ── styles ────────────────────────────────────────────────────────── */

const tenorBarStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6,
  padding: "6px 10px",
};

const tenorChipStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  padding: "2px 7px",
  border: "1px solid var(--text-mute)",
  borderRadius: 4,
  background: "transparent",
  color: "var(--text-mute)",
  cursor: "pointer",
};

const tenorChipOnStyle: CSSProperties = {
  ...tenorChipStyle,
  borderColor: "var(--accent)",
  color: "var(--accent)",
};

const selectStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  background: "transparent",
  color: "var(--text-primary)",
  border: "1px solid var(--text-mute)",
  borderRadius: 4,
  padding: "1px 4px",
};

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const noticeStyle: CSSProperties = {
  border: "1px solid var(--warn, var(--text-mute))",
  borderRadius: 6,
  padding: "8px 10px",
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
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
  color: "var(--text-mute)",
};
