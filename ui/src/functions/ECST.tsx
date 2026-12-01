/**
 * ECST — Economic statistics.
 *
 * FRED-backed series viewer. Header controls pick the series, one compare series
 * (`compare_with`), up to four overlay series (`compare_series`), the window, the
 * transform, the frequency and the recession shading. The body shows six stat cards
 * (latest, change, year-on-year, five-year min / max / percentile), a TimeSeriesChart
 * with Line / Area / Bar / Scatter, normalisation and CSV / PNG export, and a sortable
 * observation table with a provenance-stamped CSV export.
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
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
import { downloadCsv, fileSlug, TimeSeriesChart } from "@/viz";
import { buildTsvRow, copyTextToClipboard } from "@/design-system/clipboard";
import {
  OfflineBanner,
  ProvenanceLine,
  isCachedPayload,
  useLastGood,
  withCellSource,
} from "./macro-panel-kit";
import { useFunction } from "@/lib/useFunction";
import { openFunctionTarget } from "@/lib/palette-actions";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  buildChartSeries,
  chooseNormalize,
  computeStats,
  exportTable,
  numeric,
  lastRecession,
  recessionBands,
  type EcstStats,
  type ObsPoint,
} from "./ECST-model";
import {
  activeOverlayIds,
  isOverlayFull,
  overlayCandidates,
  toggleOverlayId,
} from "./series-overlays";

// The Fed H.15 rates (DFF, DGS2, DGS5, DGS10, DGS30) are keyless FRED series; DFF is the
// policy rate and links to the WIRP meeting-probability pane.
const SERIES = [
  { value: "CPIAUCSL", label: "CPI" },
  { value: "GDPC1", label: "GDP" },
  { value: "UNRATE", label: "UNRATE" },
  { value: "DFF", label: "FFR" },
  { value: "DGS2", label: "2Y" },
  { value: "DGS5", label: "5Y" },
  { value: "DGS10", label: "10Y" },
  { value: "DGS30", label: "30Y" },
] as const;
const SERIES_IDS = SERIES.map((s) => s.value);
const POLICY_RATE_SERIES = "DFF";
// H.15 series whose level the Fed's meeting path drives: the policy rate and the 2-year yield.
// Longer tenors carry term premium that WIRP does not price, so they get no WIRP link.
const WIRP_LINKED_SERIES: ReadonlySet<string> = new Set([POLICY_RATE_SERIES, "DGS2"]);

// `compare_with` is the backend's exact param (ecst.py:33). "off" = no
// compare series sent; every other value is a FRED series id.
const COMPARE_OFF = "off";
const COMPARE_OPTIONS: { value: string; label: string; title: string }[] = [
  { value: COMPARE_OFF, label: "—", title: "No compare series" },
  ...SERIES.map((s) => ({
    value: s.value,
    label: s.label,
    title: `Compare with ${s.label} (${s.value})`,
  })),
];
const COMPARE_IDS = COMPARE_OPTIONS.map((o) => o.value);

// Overlays: `compare_series` takes up to four extra FRED ids, comma separated.
const MAX_OVERLAYS = 4;

// `date_range` and `transform` are the backend's exact params (ecst.py). Only the
// non-default values go on the wire, so the default request stays unchanged.
const RANGE_DEFAULT = "10Y";
const RANGE_OPTIONS = [
  { value: "1Y", label: "1Y", title: "Last 1 year" },
  { value: "3Y", label: "3Y", title: "Last 3 years" },
  { value: "5Y", label: "5Y", title: "Last 5 years" },
  { value: "10Y", label: "10Y", title: "Last 10 years" },
  { value: "20Y", label: "20Y", title: "Last 20 years" },
  { value: "MAX", label: "MAX", title: "Full history" },
] as const;
const RANGE_IDS = RANGE_OPTIONS.map((o) => o.value);
const TRANSFORM_LEVEL = "level";
const TRANSFORM_OPTIONS = [
  { value: TRANSFORM_LEVEL, label: "Level", title: "Series as published" },
  {
    value: "yoy",
    label: "Y/Y %",
    title: "Percent change vs the same date one year earlier",
  },
] as const;
const TRANSFORM_IDS = TRANSFORM_OPTIONS.map((o) => o.value);
// `frequency` is the backend's exact param (ecst.py _frequency_request). "native" is the
// default and is not sent; the other values resample the FRED series when the keyed
// adapter serves it, otherwise the backend reports them as not applied.
const FREQUENCY_NATIVE = "native";
const FREQUENCY_OPTIONS = [
  { value: FREQUENCY_NATIVE, label: "Native", title: "Series at its published frequency" },
  { value: "daily", label: "Daily", title: "Resample to daily" },
  { value: "weekly", label: "Weekly", title: "Resample to weekly" },
  { value: "monthly", label: "Monthly", title: "Resample to monthly" },
  { value: "quarterly", label: "Quarterly", title: "Resample to quarterly" },
  { value: "annual", label: "Annual", title: "Resample to annual" },
] as const;
const FREQUENCY_IDS = FREQUENCY_OPTIONS.map((o) => o.value);

const RECESSION_ON = "on";
const RECESSION_OPTIONS = [
  { value: RECESSION_ON, label: "On", title: "Shade US recession periods (FRED USREC)" },
  { value: "off", label: "Off", title: "Hide recession shading" },
] as const;
const RECESSION_IDS = RECESSION_OPTIONS.map((o) => o.value);

interface EcstRow {
  date?: string;
  series_id?: string;
  series_name?: string;
  value?: number | string | null;
  unit?: string;
  frequency?: string;
  source_mode?: string;
  compare_value?: number | string | null;
}

interface EcstCard {
  label?: string;
  value?: number | string | null;
}

interface EcstComparison {
  series_id: string;
  series_name?: string;
  unit?: string;
  status?: string;
  reason?: string | null;
  rows?: { date: string; value: number | string | null }[];
}

interface EcstRecessions {
  status?: string;
  as_of?: string | null;
  reason?: string | null;
  periods?: { start: string; end: string }[];
}

interface EcstPayload {
  series_id?: string;
  series_name?: string;
  unit?: string;
  frequency?: string;
  transform?: string;
  rows?: EcstRow[];
  history?: EcstRow[];
  cards?: EcstCard[];
  methodology?: string;
  field_dictionary?: Record<string, string>;
  source_mode?: string;
  compare_series_id?: string;
  compare_series_name?: string;
  compare_source_mode?: string;
  compare_unit?: string;
  comparisons?: EcstComparison[];
  recessions?: EcstRecessions;
  status?: string;
  reason?: string;
  unhonoured_params?: string[];
  // ECST#5: true only when the keyed FRED adapter served the requested frequency / vintage
  // (or the request was native / latest). false names a request the backend did not apply.
  frequency_applied?: boolean;
  vintage_applied?: boolean;
  // Observations the provider returned before the backend's row limit cut them.
  observations_total?: number;
  // Seasonal-adjustment status of the published series, and the release that publishes it.
  seasonal_adjustment?: string;
  release?: string | null;
}

export function ECSTPane({ code }: FunctionPaneProps) {
  const [seriesId, setSeriesId] = usePersistentOption(
    "showme.ecst.series",
    SERIES_IDS,
    "CPIAUCSL",
  );
  const [compareWith, setCompareWith] = usePersistentOption<string>(
    "showme.ecst.compare",
    COMPARE_IDS,
    COMPARE_OFF,
  );
  const [recessionChoice, setRecessionChoice] = usePersistentOption<string>(
    "showme.ecst.recessions",
    RECESSION_IDS,
    RECESSION_ON,
  );
  // Overlays are a per-visit choice: not persisted, so a reload starts from one series.
  const [overlays, setOverlays] = useState<string[]>([]);

  const [dateRange, setDateRange] = usePersistentOption<string>(
    "showme.ecst.range",
    RANGE_IDS,
    RANGE_DEFAULT,
  );
  const [transform, setTransform] = usePersistentOption<string>(
    "showme.ecst.transform",
    TRANSFORM_IDS,
    TRANSFORM_LEVEL,
  );

  const [requestFrequency, setRequestFrequency] = usePersistentOption<string>(
    "showme.ecst.frequency",
    FREQUENCY_IDS,
    FREQUENCY_NATIVE,
  );

  // A series is never compared with itself: when the main series is also the stored
  // compare choice, the compare leg is off (and is not offered in the picker).
  const compareSel = compareWith === seriesId ? COMPARE_OFF : compareWith;
  const compareOptions = COMPARE_OPTIONS.filter(
    (o) => o.value === COMPARE_OFF || o.value !== seriesId,
  );

  // Overlays exclude the main series and the compare series: each id is plotted once.
  const overlayOptions = overlayCandidates(SERIES, [seriesId, compareSel]);
  const activeOverlays = activeOverlayIds(
    overlays,
    overlayOptions.map((c) => c.value),
    MAX_OVERLAYS,
  );
  const overlayKey = activeOverlays.join(",");

  const toggleOverlay = (id: string) =>
    setOverlays((prev) => toggleOverlayId(prev, id, MAX_OVERLAYS));

  const params = useMemo(
    () => ({
      series_id: seriesId,
      ...(compareSel !== COMPARE_OFF ? { compare_with: compareSel } : {}),
      ...(overlayKey ? { compare_series: overlayKey } : {}),
      ...(dateRange !== RANGE_DEFAULT ? { date_range: dateRange } : {}),
      ...(transform !== TRANSFORM_LEVEL ? { transform } : {}),
      ...(requestFrequency !== FREQUENCY_NATIVE ? { frequency: requestFrequency } : {}),
      // Shading off is sent so the backend skips the USREC read; on is the backend default.
      ...(recessionChoice !== RECESSION_ON ? { recessions: "off" } : {}),
    }),
    [seriesId, compareSel, overlayKey, dateRange, transform, requestFrequency, recessionChoice],
  );

  const { state, data, error, refetch } = useFunction<EcstPayload>({
    code,
    params,
  });

  // Last good copy for the same request: an outage shows it labelled as a cached copy
  // with a retry, never a blank pane and never silently stale numbers.
  const good = useLastGood<EcstPayload>(
    state,
    data?.data,
    data?.fetched_at,
    JSON.stringify(params),
  );
  const shownState = good.usingStoredCopy ? "ok" : state;
  const payload = good.shown ?? {};
  // ECST#5: the backend's own reason for a frequency it did not apply, shown verbatim.
  const notApplied =
    payload.frequency_applied === false
      ? (data?.warnings ?? []).filter((w) => w.startsWith("ECST: frequency"))
      : [];
  const rows = useMemo<EcstRow[]>(
    () => normalizeRows(payload.rows ?? payload.history),
    [payload.rows, payload.history],
  );

  // Ascending dates: the chart and the statistics read oldest to newest.
  const sortedRows = useMemo(() => {
    return [...rows].sort((a, b) => {
      const ta = new Date(String(a.date ?? "")).getTime();
      const tb = new Date(String(b.date ?? "")).getTime();
      if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
      return ta - tb;
    });
  }, [rows]);

  const obs = useMemo<ObsPoint[]>(
    () =>
      sortedRows.map((r) => ({
        date: String(r.date ?? "").slice(0, 10),
        value: numeric(r.value),
      })),
    [sortedRows],
  );
  const stats = useMemo<EcstStats>(
    () => computeStats(obs, { yoyMeaningful: payload.transform !== "yoy" }),
    [obs, payload.transform],
  );

  const unit = payload.unit ?? rows[0]?.unit ?? "";
  const frequency = payload.frequency ?? rows[0]?.frequency ?? "—";
  // Seasonal-adjustment label on the chart: the status the backend took from the FRED
  // title or the catalogue, never assumed by the pane.
  const seasonalLabel = `seasonal adjustment: ${payload.seasonal_adjustment ?? "not stated"}`;
  const seriesName = payload.series_name ?? seriesId;
  const sourceMode = payload.source_mode ?? data?.sources?.[0] ?? "—";
  const compareName = payload.compare_series_name ?? null;
  const compareMode = payload.compare_source_mode ?? null;
  // The backend only emits compare fields when the pane sent `compare_with`,
  // so the payload is the source of truth for what is on screen.
  const compareId = payload.compare_series_id ?? null;

  const comparisons = useMemo<EcstComparison[]>(
    () => (Array.isArray(payload.comparisons) ? payload.comparisons : []),
    [payload.comparisons],
  );
  const readableOverlays = useMemo(
    () => comparisons.filter((c) => c.status === "ok" && (c.rows ?? []).length > 0),
    [comparisons],
  );
  const unavailableOverlays = useMemo(
    () => comparisons.filter((c) => !(c.status === "ok" && (c.rows ?? []).length > 0)),
    [comparisons],
  );

  const compareUnit = payload.compare_unit ?? "";
  const chartSeries = useMemo(
    () =>
      buildChartSeries({
        main: { id: seriesId, label: seriesName, unit, rows: obs },
        compareWith: compareId
          ? {
              id: compareId,
              label: compareName ?? compareId,
              unit: compareUnit,
              rows: sortedRows.map((r) => ({
                date: String(r.date ?? ""),
                compare_value: r.compare_value,
              })),
            }
          : null,
        overlays: readableOverlays.map((c) => ({
          id: c.series_id,
          label: c.series_name ?? c.series_id,
          unit: c.unit ?? "",
          rows: c.rows ?? [],
        })),
      }),
    [seriesId, seriesName, unit, obs, compareId, compareName, compareUnit, sortedRows, readableOverlays],
  );

  const recessionsOn = recessionChoice === RECESSION_ON;
  const recession = payload.recessions;
  const bands = useMemo(
    () =>
      recessionsOn && recession?.status === "ok" ? recessionBands(recession.periods) : [],
    [recessionsOn, recession],
  );
  const lastRecessionLabel = useMemo(
    () =>
      recessionsOn && recession?.status === "ok"
        ? lastRecession(recession.periods, recession.as_of)
        : null,
    [recessionsOn, recession],
  );

  // Levels by default (exact tooltips); rebased to 100 only when the right axis would
  // carry two or more series (see chooseNormalize). The header switch can change it.
  const normalize = chooseNormalize(chartSeries);
  const chartKey = `${seriesId}|${compareSel}|${overlayKey}`;

  const noteParts: string[] = [];
  if (normalize === "index100") noteParts.push("index 100 = first value of each series in view");
  const observationsTotal =
    typeof payload.observations_total === "number" ? payload.observations_total : sortedRows.length;
  if (observationsTotal > sortedRows.length) {
    noteParts.push(`showing the latest ${sortedRows.length} of ${observationsTotal} observations`);
  }
  if (payload.release) noteParts.push(`release: ${payload.release}`);
  if (compareMode === "macro_series_baseline") noteParts.push("compare: labelled baseline (not live)");
  if (compareMode === "provider_unavailable") noteParts.push("compare series unavailable: overlay omitted");
  for (const c of unavailableOverlays) {
    noteParts.push(`${c.series_id} unavailable${c.reason ? `: ${c.reason}` : ""}`);
  }
  if (!recessionsOn) {
    noteParts.push("recession shading off");
  } else if (recession?.status === "ok") {
    noteParts.push(`US recessions (NBER dates, FRED USREC) through ${recession.as_of ?? "—"}`);
    if (lastRecessionLabel) {
      noteParts.push("peak is the month before the first recession month, trough is the last recession month");
    }
  } else {
    noteParts.push(`recession dates unavailable${recession?.reason ? `: ${recession.reason}` : ""}`);
  }

  const sourceIds = [seriesId, ...(compareId ? [compareId] : []), ...readableOverlays.map((c) => c.series_id)];
  const provenance = {
    source: `${sourceMode} · ${sourceIds.join(", ")}`,
    asOf: stats.latest?.date ?? null,
  };
  const provenanceSource = provenance.source;
  const fetchedAt = good.usingStoredCopy ? good.storedAt : (data?.fetched_at ?? null);
  const cachedCopy = good.usingStoredCopy || isCachedPayload(payload, data?.metadata);

  const copyTable = () => {
    const { header, rows: tableRows } = exportTable(chartSeries);
    const tsv = [header.join("\t"), ...tableRows.map((r) => buildTsvRow(r))].join("\n");
    copyTextToClipboard(tsv);
  };
  const exportCsv = () => {
    const { header, rows: tableRows } = exportTable(chartSeries);
    downloadCsv(fileSlug("ecst", seriesId, "table"), header, tableRows, {
      ...provenance,
      note: `raw values as published; transform ${payload.transform ?? "level"}; frequency ${frequency}; blank cell = no observation`,
    });
  };

  // F4 fix (A1-ECST-M): the backend can serve the labelled
  // `macro_series_baseline` fallback; a green "live" pill over it contradicts
  // the muted source pill next to it. Only real providers are live.
  const LIVE_SOURCE_MODES = new Set(["fred", "worldbank"]);
  const isLive = state === "ok" && LIVE_SOURCE_MODES.has(sourceMode);
  // Backend status `provider_unavailable`: no provider returned observations.
  // Shown as an explicit outage with the reason, never as a reference series.
  const unavailable =
    payload.status === "provider_unavailable" ||
    sourceMode === "provider_unavailable";

  const COLS: DataGridColumn<EcstRow>[] = useMemo(
    () => withCellSource<EcstRow>([
      {
        key: "date",
        header: "Date",
        width: 124,
        sortable: true,
        sortValue: (row) => String(row.date ?? ""),
        render: (row) => (
          <span style={dateCellStyle}>{String(row.date ?? "—").slice(0, 10)}</span>
        ),
      },
      {
        key: "value",
        header: "Value",
        width: 160,
        numeric: true,
        sortable: true,
        sortValue: (row) => numeric(row.value) ?? Number.NEGATIVE_INFINITY,
        render: (row) => {
          const n = numeric(row.value);
          if (n == null) return <span style={primaryNumStyle}>—</span>;
          return (
            <span style={primaryNumStyle}>
              {n.toLocaleString("en-US", { maximumFractionDigits: 4 })}
              {unit ? <span style={unitStyle}> {unit}</span> : null}
            </span>
          );
        },
      },
      {
        key: "source_mode",
        header: "Source",
        width: 220,
        sortable: true,
        render: (row) => (
          <Pill
            tone={row.source_mode === "fred" ? "positive" : "muted"}
            variant="soft"
            withDot={false}
          >
            {row.source_mode ?? "—"}
          </Pill>
        ),
      },
    ], (row) => ({ source: provenanceSource, asOf: row.date }), ["date"]),
    [unit, provenanceSource],
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Economic statistics"
          subtitle={`${seriesId} · ${frequency} · last ${sortedRows.length} obs`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {unit || "—"}
              </Pill>
              <Pill tone="muted" variant="soft" withDot={false}>
                {frequency}
              </Pill>
              <Pill
                tone={LIVE_SOURCE_MODES.has(sourceMode) ? "positive" : "muted"}
                variant="soft"
                withDot={false}
              >
                {sourceMode}
              </Pill>
              <span data-testid="ecst-mode-pill">
                <Pill tone={isLive ? "positive" : "warn"} variant="soft">
                  {isLive
                    ? "live"
                    : unavailable
                      ? "unavailable"
                      : state === "ok"
                        ? "reference"
                        : state}
                </Pill>
              </span>
              {compareId ? (
                <span data-testid="ecst-compare-pill">
                  <Pill
                    tone={
                      compareMode === "macro_series_baseline" ||
                      compareMode === "provider_unavailable"
                        ? "warn"
                        : "muted"
                    }
                    variant="soft"
                    withDot={false}
                  >
                    {`vs ${compareName ?? compareWith}${
                      compareMode === "macro_series_baseline"
                        ? " · baseline"
                        : compareMode === "provider_unavailable"
                          ? " · unavailable"
                          : ""
                    }`}
                  </Pill>
                </span>
              ) : null}
              <SegmentedControl
                label="SERIES"
                value={seriesId}
                options={SERIES}
                onChange={setSeriesId}
              />
              <SegmentedControl
                label="COMPARE"
                value={compareSel}
                options={compareOptions}
                onChange={(next) => setCompareWith(next)}
                title="Compare with another series"
              />
              <OverlayPicker
                candidates={overlayOptions}
                active={activeOverlays}
                onToggle={toggleOverlay}
              />
              <SegmentedControl
                label="RANGE"
                value={dateRange}
                options={RANGE_OPTIONS}
                onChange={(next) => setDateRange(next)}
                title="Observation window"
              />
              <SegmentedControl
                label="TRANSFORM"
                value={transform}
                options={TRANSFORM_OPTIONS}
                onChange={(next) => setTransform(next)}
                title="Level or year-over-year percent change"
              />
              <SegmentedControl
                label="FREQ"
                value={requestFrequency}
                options={FREQUENCY_OPTIONS}
                onChange={(next) => setRequestFrequency(next)}
                title="Resampling frequency"
              />
              <SegmentedControl
                label="RECESSIONS"
                value={recessionChoice}
                options={RECESSION_OPTIONS}
                onChange={(next) => setRecessionChoice(next)}
                title="Recession shading"
              />
              <LoadStatePill state={state} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <OfflineBanner
            active={good.usingStoredCopy}
            storedAt={good.storedAt}
            hasStoredCopy={good.shown !== undefined}
            onRetry={refetch}
            testId="ecst-offline-banner"
          />
          {shownState === "loading" || shownState === "idle" ? (
            <div className="u-grid-gap-12">
              <Skeleton height={88} />
              <Skeleton height={120} />
              <Skeleton height={200} />
            </div>
          ) : shownState === "error" ? (
            <Empty
              title="Series load failed"
              body={error?.message ?? "—"}
              icon="!"
              action={
                <button onClick={refetch} className="btn btn--accent">
                  Retry
                </button>
              }
            />
          ) : sortedRows.length === 0 ? (
            <Empty
              title={
                payload.status === "input_error"
                  ? "Invalid request"
                  : unavailable
                    ? "Series unavailable"
                    : "No observations"
              }
              body={
                unavailable || payload.status === "input_error"
                  ? (payload.reason ?? `${seriesId} has no live source right now.`)
                  : `${seriesId} returned no rows.`
              }
              action={
                null
              }
            />
          ) : (
            <div className="u-grid-gap-14">
              {notApplied.length > 0 ? (
                <div role="note" aria-label="ECST frequency not applied" style={{ padding: 8, fontSize: "var(--font-size-sm)" }}>
                  {notApplied.join(" ")}
                </div>
              ) : null}
              {payload.unhonoured_params && payload.unhonoured_params.length > 0 ? (
                <div role="note" aria-label="ECST request not applied" style={{ padding: 8, fontSize: "var(--font-size-sm)" }}>
                  {payload.unhonoured_params.join(", ")} not applied: the keyless
                  FRED source serves native frequency and latest vintage only.
                  Showing {seriesId} at its native frequency ({frequency}).
                </div>
              ) : null}
              <StatCards stats={stats} unit={unit} transform={payload.transform} />
              <TimeSeriesChart
                key={chartKey}
                series={chartSeries}
                bands={bands}
                title={seriesName}
                subtitle={
                  `${sortedRows.length} observations · unit ${unit || "not stated"} · ${frequency} · ${seasonalLabel}` +
                  (lastRecessionLabel
                    ? lastRecessionLabel.trough
                      ? ` · Last peak: ${lastRecessionLabel.peak} · Last trough: ${lastRecessionLabel.trough}`
                      : ` · Recession since ${lastRecessionLabel.peak}, ongoing (no trough yet)`
                    : "")
                }
                height={260}
                normalize={normalize}
                allowTypeSwitch
                valueFormat={unit === "%" ? { suffix: "%" } : undefined}
                source={provenance.source}
                asOf={provenance.asOf}
                note={noteParts.join(" · ")}
                exportName={`ecst-${seriesId.toLowerCase()}`}
                testId="ecst-chart"
              />
              <div style={tableToolbarStyle}>
                <span style={chartHintStyle}>
                  {sortedRows.length} observations · sort any column · as of {provenance.asOf ?? "—"}
                </span>
                <ProvenanceLine
                  source={provenance.source}
                  asOf={provenance.asOf}
                  fetchedAt={fetchedAt}
                  cached={cachedCopy}
                  testId="ecst-provenance"
                />
                <span style={toolbarActionsStyle}>
                  {WIRP_LINKED_SERIES.has(seriesId) ? (
                    <button
                      type="button"
                      className="btn"
                      data-testid="ecst-wirp-link"
                      onClick={() => openFunctionTarget("WIRP")}
                      title={
                        seriesId === POLICY_RATE_SERIES
                          ? "Open the WIRP pane: FedWatch meeting probabilities for the policy rate"
                          : "Open the WIRP pane: FedWatch meeting probabilities that price this yield's policy path"
                      }
                    >
                      Meeting probabilities (WIRP)
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn"
                    onClick={exportCsv}
                    disabled={sortedRows.length === 0}
                  >
                    Export CSV
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={copyTable}
                    disabled={sortedRows.length === 0}
                  >
                    Copy table
                  </button>
                </span>
              </div>
              <DataGrid
                columns={COLS}
                rows={sortedRows}
                rowKey={(row, i) => `${row.date ?? ""}-${i}`}
                density="compact"
                pageSize={25}
                ariaLabel="ECST observations"
                defaultSortKey="date"
                defaultSortDir="descending"
              />
            </div>
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection
            label="sources"
            value={data?.sources?.join(", ") || sourceMode}
          />
          <StatusDivider />
          <StatusSection label="series" value={seriesId} tone="accent" />
          <StatusDivider />
          <StatusSection label="frequency" value={frequency} />
          <StatusDivider />
          <StatusSection label="rows" value={sortedRows.length} />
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

function OverlayPicker({
  candidates,
  active,
  onToggle,
}: {
  candidates: readonly { value: string; label: string }[];
  active: readonly string[];
  onToggle: (id: string) => void;
}) {
  const full = isOverlayFull(active, MAX_OVERLAYS);
  return (
    <div role="group" aria-label="Overlay series" className="fn-segmented" title="Overlay up to four more series">
      <span style={overlayLabelStyle}>OVERLAY</span>
      {candidates.map((c) => {
        const on = active.includes(c.value);
        return (
          <button
            key={c.value}
            type="button"
            aria-pressed={on}
            disabled={!on && full}
            onClick={() => onToggle(c.value)}
            title={`${on ? "Remove" : "Overlay"} ${c.value}`}
            className={`fn-segmented__opt${on ? " fn-segmented__opt--active" : ""}`}
          >
            {c.label}
          </button>
        );
      })}
    </div>
  );
}

function StatCards({
  stats,
  unit,
  transform,
}: {
  stats: EcstStats;
  unit: string;
  transform: string | undefined;
}) {
  const fmt = (v: number | null) =>
    v == null ? "—" : v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  const signed = (v: number | null) =>
    v == null ? "—" : `${v > 0 ? "+" : ""}${v.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
  const pct = (v: number | null) =>
    v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
  const yoyCaption =
    stats.yoyBase != null
      ? `vs ${stats.yoyBase}`
      : transform === "yoy"
        ? "series is already y/y"
        : "needs a prior-year value";
  const cards: { label: string; value: ReactNode; caption: ReactNode }[] = [
    {
      label: "Latest",
      value: fmt(stats.latest?.value ?? null),
      caption: stats.latest ? `${unit || "value"} · ${stats.latest.date}` : "no observation",
    },
    {
      label: "Change vs prev",
      value: signed(stats.change),
      caption: stats.prev ? `${pct(stats.changePct)} vs ${stats.prev.date}` : "needs two observations",
    },
    {
      label: "Year over year",
      value: pct(stats.yoy),
      caption: yoyCaption,
    },
    {
      label: "5Y min",
      value: fmt(stats.min5y),
      caption: stats.n5y > 0 ? `${stats.n5y} obs in 5Y` : "no obs in 5Y",
    },
    {
      label: "5Y max",
      value: fmt(stats.max5y),
      caption: stats.n5y > 0 ? `${stats.n5y} obs in 5Y` : "no obs in 5Y",
    },
    {
      label: "5Y percentile",
      value: stats.pct5y == null ? "—" : `${Math.round(stats.pct5y)}%`,
      caption: "obs at or below latest",
    },
  ];
  return (
    <section style={kpiGridStyle} aria-label="ECST statistics">
      {cards.map((c) => (
        <StatCard key={c.label} label={c.label} value={c.value} caption={c.caption} tone="neutral" />
      ))}
    </section>
  );
}

function normalizeRows(payload: unknown): EcstRow[] {
  if (Array.isArray(payload)) {
    return payload.filter((item): item is EcstRow => typeof item === "object" && item !== null);
  }
  return [];
}

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
};

const toolbarActionsStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
};

const tableToolbarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  flexWrap: "wrap",
};

const chartHintStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.04em",
};

const overlayLabelStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.08em",
};

const dateCellStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
};

const primaryNumStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  fontWeight: 600,
  display: "inline-flex",
  alignItems: "baseline",
  gap: 4,
};

const unitStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
};
