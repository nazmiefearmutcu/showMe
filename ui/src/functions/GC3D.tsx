/**
 * GC3D — Yield Curve Surface (date × tenor grid over FRED).
 *
 * Four datasets share one grid: nominal Treasury par yields (DGS*), TIPS real
 * yields (DFII*), breakeven (nominal minus real, cross-checked against the
 * FRED published T5YIE/T10YIE) and simple forwards between consecutive tenors.
 * The grid renders through the shared SurfaceView (3D by default, Heat, Lines,
 * Table) with CSV export; the Tracks tab shows the 2s10s and 5s30s slopes (or
 * per-tenor tracks for the other datasets) through TimeSeriesChart.
 *
 * Data honesty: the backend has no template. When FRED returns nothing the pane
 * shows the backend's reason and no values. Gaps are null cells, counted as
 * excluded in the metrics strip, never zeros. Every panel carries its source
 * and as-of date.
 */
import { useMemo, useState, type CSSProperties } from "react";
import {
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
  Tabs,
} from "@/design-system";
import {
  downloadCsv,
  fileSlug,
  TimeSeriesChart,
  type TsSeries,
} from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import { PersistentSurfaceView } from "./surface/PersistentSurfaceView";
import {
  ALL_SURFACE_VIEWS,
  surfaceCapabilities,
  unsupportedViewsNote,
} from "./surface/surface-capabilities";
import { SurfaceInspectorToggle } from "./surface/SurfaceInspectorToggle";
import { SurfaceMetricsStrip } from "./surface/SurfaceMetricsStrip";
import { CsvImportedSurface } from "./surface/CsvImportedSurface";
import { inspectorGridFromSurfaceData, lineageFromEnvelope } from "./surface/SurfaceInspector";
import type { FunctionPaneProps } from "./registry-types";
import {
  buildSurfaceData,
  datasetUnit,
  GC3D_DATASETS,
  longCsv,
  spreadTrack,
  tenorTrack,
  type GC3DDataset,
  type SurfacePoint,
  type TrackPoint,
} from "./surface-grid";

interface GC3DData {
  status?: string;
  reason?: string;
  surface?: SurfacePoint[];
  rows?: SurfacePoint[];
  tenors?: string[];
  dates?: string[];
  dataset?: string;
  series_ids?: Record<string, string>;
  missing_tenors?: string[];
  crosscheck?: {
    n?: number;
    max_abs_diff_bp?: number | null;
    mean_abs_diff_bp?: number | null;
    series?: Record<string, string>;
  };
  summary?: {
    source_mode?: string;
    dataset?: string;
    dates?: number;
    tenors?: number;
    points?: number;
    days?: number;
    as_of?: string | null;
  };
  methodology?: string;
  field_dictionary?: Record<string, unknown>;
  window?: { mode?: string; start?: string; end?: string; days?: number };
}

const DATASET_IDS = GC3D_DATASETS.map((d) => d.value);
const DATASET_OPTIONS = GC3D_DATASETS.map((d) => ({ value: d.value, label: d.label }));
/**
 * Look-back presets in calendar days. 1D and 5D are real windows on the FRED daily
 * series (the backend clamps to at least 1 day); 1Y stays the default.
 */
const LOOKBACK_PRESETS = [
  { value: 1, label: "1D" },
  { value: 5, label: "5D" },
  { value: 30, label: "1M" },
  { value: 91, label: "3M" },
  { value: 365, label: "1Y" },
] as const;
const LOOKBACK_IDS: number[] = LOOKBACK_PRESETS.map((o) => o.value);
const LOOKBACK_OPTIONS = LOOKBACK_PRESETS.map((o) => ({ value: o.value, label: o.label }));
const DEFAULT_LOOKBACK = 365;

export interface CurveSlope {
  shortTenor: string;
  longTenor: string;
  points: Array<{ date: string; slope: number }>;
}

/**
 * Curve slope derived from the real surface points: per snapshot date,
 * longTenor yield minus shortTenor yield (percentage points). Prefers the
 * exact 10Y/2Y labels and falls back to the nearest maturity by
 * `tenor_years` when a label is missing; dates without both legs are
 * skipped (no interpolation). Returns null when fewer than two distinct
 * maturities exist or no date carries both legs — the honest-drop path.
 */
export function deriveCurveSlope(surface: SurfacePoint[]): CurveSlope | null {
  const years = new Map<string, number>();
  for (const p of surface) {
    if (p.tenor && typeof p.tenor_years === "number" && Number.isFinite(p.tenor_years)) {
      years.set(p.tenor, p.tenor_years);
    }
  }
  const candidates = [...years.entries()].map(([tenor, year]) => ({ tenor, year }));
  if (candidates.length < 2) return null;

  const nearest = (target: number, exclude?: string): string | null => {
    let best: { tenor: string; distance: number } | null = null;
    for (const c of candidates) {
      if (c.tenor === exclude) continue;
      const distance = Math.abs(c.year - target);
      if (!best || distance < best.distance) best = { tenor: c.tenor, distance };
    }
    return best?.tenor ?? null;
  };

  let longTenor = years.has("10Y") ? "10Y" : nearest(10);
  const shortTenor = years.has("2Y") ? "2Y" : nearest(2);
  if (longTenor && shortTenor && longTenor === shortTenor) {
    // Nearest-maturity fallback can collapse both legs onto one tenor
    // (e.g. only 5Y/30Y present) — re-pick the long leg away from the short.
    longTenor = nearest(10, shortTenor);
  }
  if (!longTenor || !shortTenor || longTenor === shortTenor) return null;

  const points = spreadTrack(surface, longTenor, shortTenor).map((p) => ({
    date: p.date,
    slope: p.value,
  }));
  if (!points.length) return null;
  return { shortTenor, longTenor, points };
}

const toTs = (track: TrackPoint[], id: string, label: string, color?: string): TsSeries => ({
  id,
  label,
  color,
  kind: "line",
  points: track.map((p) => ({ t: Date.parse(`${p.date}T00:00:00Z`), v: p.value })),
});

export function GC3DPane({ code, symbol }: FunctionPaneProps) {
  const [days, setDays] = usePersistentOption<number>("showme.gc3d.days", LOOKBACK_IDS, DEFAULT_LOOKBACK);
  const [dataset, setDataset] = usePersistentOption<GC3DDataset>(
    "showme.gc3d.dataset",
    DATASET_IDS,
    "nominal",
  );
  // Optional custom range (FRED is keyless, so the date path is real). Both dates are needed.
  const [rangeStart, setRangeStart] = usePersistentString("showme.gc3d.start", "");
  const [rangeEnd, setRangeEnd] = usePersistentString("showme.gc3d.end", "");
  const [tab, setTab] = useState<"surface" | "tracks">("surface");
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY", "BOND"]);
  const customRange = rangeStart && rangeEnd ? { start: rangeStart, end: rangeEnd } : {};
  const { state, data, error, refetch } = useFunction<GC3DData>({
    code,
    symbol: effectiveSymbol,
    params: { dataset, days, ...customRange },
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const surface: SurfacePoint[] = useMemo(
    () => (payload?.surface && payload.surface.length ? payload.surface : payload?.rows ?? []),
    [payload],
  );
  const activeDataset: GC3DDataset = (DATASET_IDS as string[]).includes(payload?.dataset ?? "")
    ? (payload?.dataset as GC3DDataset)
    : dataset;
  const unit = datasetUnit(activeDataset);
  const unavailable = payload?.status === "provider_unavailable" || payload?.status === "input_error";
  const grid = useMemo(() => buildSurfaceData(surface, activeDataset), [surface, activeDataset]);
  const surfaceCap = useMemo(() => surfaceCapabilities(grid), [grid]);
  const summary = payload?.summary;
  const asOf = summary?.as_of ?? null;
  const seriesLabel = Object.values(payload?.series_ids ?? {}).join(", ");
  const sourceLine = `FRED ${seriesLabel || ""}`.trim();
  const datasetTitle = GC3D_DATASETS.find((d) => d.value === activeDataset)?.title ?? "";
  const methodNote = payload?.methodology ?? datasetTitle;
  const crosscheck = payload?.crosscheck;
  const exportBase = fileSlug("gc3d", activeDataset, `${days}d`);
  const dataReady = !!grid && !unavailable && state !== "error" && state !== "loading" && state !== "idle";
  // "FRED live" only once FRED data is on screen; a loading or failed request is not live.
  const liveOk = dataReady && (state === "ok" || state === "refreshing");
  // The published-breakeven cross-check names its FRED series (e.g. T5YIE (5Y)).
  const crosscheckIds = Object.entries(crosscheck?.series ?? {})
    .map(([tenor, sid]) => `${sid} (${tenor})`)
    .join(", ");

  const tracks: TsSeries[] = useMemo(() => {
    if (activeDataset === "nominal") {
      const slopes: TsSeries[] = [];
      const twoTen = spreadTrack(surface, "10Y", "2Y");
      const fiveThirty = spreadTrack(surface, "30Y", "5Y");
      if (twoTen.length) slopes.push(toTs(twoTen, "2s10s", "10Y − 2Y (2s10s)", "var(--accent)"));
      if (fiveThirty.length) slopes.push(toTs(fiveThirty, "5s30s", "30Y − 5Y (5s30s)", "var(--text-mute)"));
      return slopes;
    }
    return (grid?.xTickLabels ?? []).map((tenor) =>
      toTs(tenorTrack(surface, tenor), `tenor-${tenor}`, tenor),
    );
  }, [activeDataset, surface, grid]);

  const exportLong = () => {
    const csv = longCsv(surface, activeDataset);
    downloadCsv(exportBase, csv.header, csv.rows, {
      source: sourceLine || "FRED",
      asOf,
      note: `${datasetTitle}. Units: ${unit}. Gaps are not rows.`,
    });
  };

  const body =
    state === "loading" || state === "idle" ? (
      <div className="u-grid-gap-8">
        <Skeleton height={56} />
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
    ) : unavailable ? (
      <>
        <Empty
          title={`${datasetTitle.split(" (")[0] || "Surface"} unavailable`}
          body={payload?.reason ?? "The backend returned no surface for this selection."}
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
            exportName: exportBase,
            testId: "gc3d-unavailable",
            lineage: lineageFromEnvelope({
              sources: data?.sources,
              sourceLabel: sourceLine || "FRED",
              asOf,
              ok: false,
              reason: payload?.reason ?? null,
              elapsedMs: data?.elapsed_ms ?? null,
              grid: null,
            }),
            summary: [
              { label: "Dataset", value: activeDataset },
              { label: "Source", value: sourceLine || "FRED" },
              { label: "As of", value: asOf ?? "—" },
            ],
          }}
        />
      </>
    ) : !grid ? (
      <>
        <Empty
          title="No surface returned"
          body="FRED returned no date-by-tenor observations for this selection — retry or widen the look-back window."
          icon="∅"
          action={
            <button onClick={refetch} className="btn">
              Retry
            </button>
          }
        />
        {/* An empty answer stays inspectable too: the Log shows whether the provider was asked and how long it took. */}
        <SurfaceInspectorToggle
          inspector={{
            payload,
            grid: null,
            exportName: exportBase,
            testId: "gc3d-empty",
            lineage: lineageFromEnvelope({
              sources: data?.sources,
              sourceLabel: sourceLine || "FRED",
              asOf,
              ok: true,
              reason: payload?.reason ?? null,
              elapsedMs: data?.elapsed_ms ?? null,
              grid: null,
            }),
            summary: [
              { label: "Dataset", value: activeDataset },
              { label: "Source", value: sourceLine || "FRED" },
              { label: "As of", value: asOf ?? "—" },
            ],
          }}
        />
      </>
    ) : (
      <div className="u-grid-gap-14">
        <SurfaceMetricsStrip
          z={grid.z}
          unit={unit}
          leading={
            <StatCard
              label="Snapshots"
              value={String(grid.y.length)}
              caption={
                payload?.window?.mode === "custom"
                  ? `RANGE ${payload.window.start ?? ""} → ${payload.window.end ?? ""}`
                  : `LOOK-BACK ${summary?.days ?? days}D`
              }
              tone="neutral"
            />
          }
        />
        {crosscheck && activeDataset === "breakeven" ? (
          <p style={noteStyle} role="note">
            Cross-check against FRED published breakeven{crosscheckIds ? ` ${crosscheckIds}` : ""}:{" "}
            {crosscheck.n && crosscheck.n > 0
              ? `${crosscheck.n} shared observations, max |difference| ${fmt(crosscheck.max_abs_diff_bp)} bp, mean ${fmt(crosscheck.mean_abs_diff_bp)} bp.`
              : "no shared dates with the published series in this window."}
          </p>
        ) : null}
        {payload?.missing_tenors?.length ? (
          <p style={noteStyle} role="note">
            Not shown (FRED returned no data or the dataset has no series here):{" "}
            {payload.missing_tenors.join(", ")}.
          </p>
        ) : null}
        <Tabs
          variant="segmented"
          ariaLabel="GC3D views"
          active={tab}
          onChange={(id) => setTab(id as "surface" | "tracks")}
          items={[
            { id: "surface", label: "Surface" },
            { id: "tracks", label: activeDataset === "nominal" ? "Slopes" : "Tenor tracks" },
          ]}
        />
        {tab === "surface" ? (
          <>
            <PersistentSurfaceView
              storageKey="showme.gc3d.surface-view"
              initialView="3d"
              data={grid}
              views={[...ALL_SURFACE_VIEWS]}
              unsupported={surfaceCap.unsupportedReason}
              height={320}
              source={sourceLine || "FRED"}
              asOf={asOf}
              note={[methodNote, unsupportedViewsNote(surfaceCap)].filter(Boolean).join(" ")}
              exportName={exportBase}
              testId="gc3d-surface"
            />
            <SurfaceInspectorToggle
              inspector={{
                payload,
                grid: inspectorGridFromSurfaceData(grid),
                exportName: exportBase,
                testId: "gc3d",
                lineage: lineageFromEnvelope({
                  sources: data?.sources,
                  sourceLabel: sourceLine || "FRED",
                  asOf,
                  ok: !!payload && !unavailable,
                  reason: unavailable ? (payload?.reason ?? null) : null,
                  elapsedMs: data?.elapsed_ms ?? null,
                  grid: inspectorGridFromSurfaceData(grid),
                }),
                summary: [
                  { label: "Dataset", value: activeDataset },
                  { label: "Source", value: sourceLine || "FRED" },
                  { label: "As of", value: asOf ?? "—" },
                ],
              }}
            />
            <details className="surf-csv-import" data-testid="gc3d-csv-import">
              <summary>Your CSV for this surface</summary>
              <CsvImportedSurface
                schema="gc3d"
                axes={{ xLabel: "Tenor", yLabel: "Date", zLabel: "Yield", unit: "%" }}
                title="Yield curve (your CSV)"
                testId="gc3d-csv"
              />
            </details>
          </>
        ) : tracks.length ? (
          <TimeSeriesChart
            series={tracks}
            height={260}
            valueFormat={{ suffix: unit === "pp" ? " pp" : "%", decimals: 3 }}
            source={sourceLine || "FRED"}
            asOf={asOf}
            exportName={fileSlug("gc3d-tracks", activeDataset, `${days}d`)}
            testId="gc3d-tracks"
            note={
              activeDataset === "nominal"
                ? "Slopes are derived from the same FRED par yields (longer tenor minus shorter tenor)."
                : "Each line is one tenor of the shown dataset."
            }
          />
        ) : (
          <Empty
            title="No slope track"
            body={
              activeDataset === "nominal"
                ? "2s10s needs the 2Y and 10Y tenors; 5s30s needs the 5Y and 30Y tenors. Select them to draw the slopes."
                : "No tenor has observations to draw."
            }
            icon="∅"
          />
        )}
        <div>
          <button type="button" className="btn" onClick={exportLong} disabled={!dataReady}>
            Export long CSV
          </button>
        </div>
      </div>
    );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Yield Curve Surface — ${GC3D_DATASETS.find((d) => d.value === activeDataset)?.label ?? activeDataset}`}
          subtitle={`${effectiveSymbol || "—"} · ${surface.length} points${asOf ? ` · as of ${asOf}` : ""}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {surface.length} pts
              </Pill>
              <Pill
                tone={unavailable ? "warn" : liveOk ? "positive" : "muted"}
                variant="soft"
                withDot={liveOk}
              >
                {unavailable ? "unavailable" : liveOk ? "FRED live" : "FRED"}
              </Pill>
              <SegmentedControl
                label="DATASET"
                value={dataset}
                options={DATASET_OPTIONS}
                onChange={setDataset}
              />
              <SegmentedControl
                label="LOOK-BACK"
                value={days}
                options={LOOKBACK_OPTIONS}
                onChange={setDays}
              />
              <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                <span className="u-text-mute">From</span>
                <input
                  type="date"
                  aria-label="Custom range start"
                  value={rangeStart}
                  max={rangeEnd || undefined}
                  onChange={(e) => setRangeStart(e.target.value)}
                />
              </label>
              <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                <span className="u-text-mute">To</span>
                <input
                  type="date"
                  aria-label="Custom range end"
                  value={rangeEnd}
                  min={rangeStart || undefined}
                  onChange={(e) => setRangeEnd(e.target.value)}
                />
              </label>
              {rangeStart || rangeEnd ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => {
                    setRangeStart("");
                    setRangeEnd("");
                  }}
                >
                  Clear range
                </button>
              ) : null}
              <LoadStatePill state={state} status={payload?.summary?.source_mode ?? "fred"} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "—"} />
          <StatusDivider />
          <StatusSection label="dataset" value={activeDataset} />
          <StatusDivider />
          <StatusSection label="as of" value={asOf ?? "—"} />
          <StatusDivider />
          <StatusSection label="elapsed" value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`} />
          <StatusDivider />
          <StatusSection label="days" value={summary?.days ?? days} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

function fmt(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? "—" : v.toFixed(3);
}

/* ── styles ────────────────────────────────────────────────────────── */

const noteStyle: CSSProperties = {
  margin: 0,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  fontVariantNumeric: "tabular-nums",
};
