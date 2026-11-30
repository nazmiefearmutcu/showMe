/**
 * CHMA — China macro (NBS): CPI, PPI, GDP growth and the official PMI.
 *
 * Data: the CHMA function returns five NBS series on a full calendar axis. A
 * period the report does not carry is a gap and is drawn as a break, never as
 * zero. Each series states its basis: CPI and PPI are year-on-year rates, GDP is
 * the cumulative year-to-date rate, and PMI is an index level where 50 separates
 * expansion from contraction (the 50 reference line is drawn for PMI).
 *
 * The pane shows one series on the shared time chart, or PMI and CPI overlaid on
 * one chart with CPI on the right axis. The table lists the chosen series, newest
 * first, with its basis. The source and as-of date are shown in the footer.
 *
 * Honesty: a failed report is named with its reason; a series with no figures says
 * Release dates come from the NBS release list (keyless), matched by title. A month the
 * list does not name, or a list that was only partly read, says so in its cell rather
 * than showing an estimate. Updates arrive automatically; there is no refresh control.
 */
import { useMemo, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { formatMissing } from "@/lib/format";
import { TimeSeriesChart, Segmented, fileSlug, type TsRefLine, type TsSeries } from "@/viz";
import type { GridCsvColumn } from "@/design-system/grid-csv";
import { ExportButtons, withCellSource } from "./macro-panel-kit";
import {
  releaseCalendarNote,
  releaseCell,
  type ChmaReleaseCalendar,
} from "./CHMA-math";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

const SERIES_IDS = [
  "cpi",
  "ppi",
  "gdp",
  "pmi_manufacturing",
  "pmi_non_manufacturing",
] as const;
type ChmaSeriesId = (typeof SERIES_IDS)[number];
const OVERLAY_IDS = ["on", "off"] as const;
type OverlayMode = (typeof OVERLAY_IDS)[number];
const PMI_REFERENCE = 50;
const INDEX_FORMAT = { decimals: 1 } as const;
const PERCENT_FORMAT = { decimals: 1, suffix: "%" } as const;

const SERIES_OPTIONS: { id: ChmaSeriesId; label: string; title: string }[] = [
  { id: "cpi", label: "CPI", title: "CPI, national, year on year" },
  { id: "ppi", label: "PPI", title: "PPI, year on year" },
  { id: "gdp", label: "GDP", title: "GDP growth, cumulative year to date, year on year" },
  {
    id: "pmi_manufacturing",
    label: "PMI mfg",
    title: "Official manufacturing PMI, index level",
  },
  {
    id: "pmi_non_manufacturing",
    label: "PMI non-mfg",
    title: "Official non-manufacturing PMI, index level",
  },
];
const OVERLAY_OPTIONS: { id: OverlayMode; label: string; title: string }[] = [
  { id: "off", label: "One series", title: "Show the chosen series alone" },
  {
    id: "on",
    label: "PMI and CPI",
    title: "Overlay manufacturing PMI and CPI on one chart",
  },
];

interface ChmaObservation {
  date: string;
  period: string;
  value: number | null;
  /** NBS release date named by the release list; null where the list does not name it. */
  release_date?: string | null;
  /** Why a month has or lacks a release date (dated, not_listed, list_incomplete, ...). */
  release_date_state?: string | null;
}

interface ChmaSeries {
  key: string;
  label: string;
  basis: string;
  unit: string;
  frequency: string;
  source: string;
  status: string;
  reason: string | null;
  as_of: string | null;
  pmi_expansion_level: number | null;
  observations: ChmaObservation[];
}

interface ChmaPayload {
  status: string;
  reason: string | null;
  source: string | null;
  as_of: string | null;
  series: ChmaSeries[];
  release_calendar?: ChmaReleaseCalendar | null;
  row_count?: number;
}

interface TableRow {
  period: string;
  value: number | null;
  /** First day of the reference period (YYYY-MM-01). */
  date: string;
  unit: string;
  basis: string;
  source: string;
  /** NBS release date named by the release list; empty where it is not named. */
  releaseDate: string;
  /** Release-date cell text: the date, or why there is none. */
  release: string;
  /** Why the release date is empty (dated, not_listed, ...), for the CSV. */
  releaseState: string;
}

/** CSV carries the provenance of every row: basis, unit, source and release date with its state. */
const CHMA_CSV_COLUMNS: GridCsvColumn<TableRow>[] = [
  { key: "period", header: "Period" },
  { key: "date", header: "Reference date (first day of period)" },
  { key: "value", header: "Value" },
  { key: "unit", header: "Unit" },
  { key: "basis", header: "Basis" },
  { key: "releaseDate", header: "Release date" },
  { key: "releaseState", header: "Release date state" },
  { key: "source", header: "Source" },
];

const STATUS_TITLE: Record<string, string> = {
  provider_unavailable: "NBS data unavailable",
  no_data: "No figures for this series",
  input_error: "Request not accepted",
};

function toMs(date: string): number | null {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

function seriesPoints(series: ChmaSeries | undefined): TsSeries["points"] {
  if (!series || series.status !== "ok") return [];
  const out: TsSeries["points"] = [];
  for (const obs of series.observations) {
    const t = toMs(obs.date);
    if (t === null) continue;
    out.push({
      t,
      v: typeof obs.value === "number" && Number.isFinite(obs.value) ? obs.value : null,
    });
  }
  return out;
}

function formatValue(value: number | null): string {
  return value === null ? formatMissing : value.toFixed(1);
}

export function CHMAPane({ code }: FunctionPaneProps) {
  const [seriesChoice, setSeriesChoice] = usePersistentOption<ChmaSeriesId>(
    "showme.chma.series",
    SERIES_IDS,
    "cpi",
  );
  const [overlay, setOverlay] = usePersistentOption<OverlayMode>(
    "showme.chma.overlay",
    OVERLAY_IDS,
    "off",
  );

  const main = useFunction<ChmaPayload>({ code, params: { series: "all" } });
  const payload = main.data?.data;
  const byKey = useMemo(() => {
    const map = new Map<string, ChmaSeries>();
    for (const item of payload?.series ?? []) map.set(item.key, item);
    return map;
  }, [payload]);

  const overlayOn = overlay === "on";
  const shown: ChmaSeriesId[] = overlayOn ? ["pmi_manufacturing", "cpi"] : [seriesChoice];
  const chartSeries: TsSeries[] = shown
    .map((id): TsSeries | null => {
      const item = byKey.get(id);
      if (!item || item.status !== "ok") return null;
      return {
        id,
        label: `${item.label} (${item.basis})`,
        points: seriesPoints(item),
        axis: overlayOn && id === "cpi" ? "right" : "left",
      };
    })
    .filter((s): s is TsSeries => s !== null);
  const pmiShown = shown.some((id) => id.startsWith("pmi"));
  const refLines: TsRefLine[] = pmiShown
    ? [{ value: PMI_REFERENCE, label: "PMI 50: no change", axis: "left" }]
    : [];

  const focus = byKey.get(seriesChoice);
  const tableRows: TableRow[] = useMemo(() => {
    const item = byKey.get(seriesChoice);
    return [...(item?.observations ?? [])].reverse().map((obs) => ({
      period: obs.period,
      value: obs.value,
      date: obs.date,
      unit: item?.unit ?? "",
      basis: item?.basis ?? "",
      source: item?.source ?? "",
      releaseDate: obs.release_date ?? "",
      release: releaseCell(obs.release_date, obs.release_date_state),
      releaseState: obs.release_date ? "dated" : (obs.release_date_state ?? ""),
    }));
  }, [byKey, seriesChoice]);

  const columns: DataGridColumn<TableRow>[] = withCellSource<TableRow>(
    [
      { key: "period", header: "Period", render: (row) => row.period, sortable: false },
      {
        key: "value",
        header: focus?.unit ?? "Value",
        align: "right",
        numeric: true,
        render: (row) => <span style={numericStyle}>{formatValue(row.value)}</span>,
      },
      {
        key: "release",
        header: "Release date",
        render: (row) => <span style={numericStyle}>{row.release}</span>,
        sortable: false,
      },
    ],
    (row) => ({ source: focus?.source ?? null, asOf: row.period }),
    ["period"],
  );

  const sourceLabel = payload?.source ?? focus?.source ?? "—";
  const asOf = payload?.as_of ?? null;
  const exportName = fileSlug("chma", seriesChoice, overlayOn ? "overlay" : "single");
  const chartSubtitle = focus
    ? `${focus.basis} · ${focus.frequency} · unit ${focus.unit}`
    : "Choose a series";

  // PMI is an index (no suffix); CPI, PPI and GDP are percentages on their own axis.
  const leftFormat = overlayOn || focus?.unit === "index" ? INDEX_FORMAT : PERCENT_FORMAT;

  const emptyBody = payload?.reason ?? "The NBS reports did not answer.";
  const body = (
    <PaneState
      state={main.state}
      error={main.error}
      empty={!payload || payload.status !== "ok"}
      emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? "No data yet"}
      emptyBody={emptyBody}
      emptyIcon="◎"
      onRetry={main.refetch}
    >
      <div style={layoutStyle}>
        <div style={chartStyle}>
          <TimeSeriesChart
            series={chartSeries}
            refLines={refLines}
            title={
              overlayOn ? "PMI (manufacturing) and CPI" : (focus?.label ?? "China macro")
            }
            subtitle={chartSubtitle}
            height={300}
            valueFormat={leftFormat}
            rightValueFormat={PERCENT_FORMAT}
            hidePresets
            hideValueModes
            exportName={exportName}
            source={sourceLabel}
            asOf={asOf}
            testId="chma-chart"
          />
          {focus && focus.status !== "ok" ? (
            <p role="status" style={noteStyle}>
              {focus.label}: {focus.reason ?? "no figures"}
            </p>
          ) : null}
        </div>
        <div style={tableStyle}>
          {focus && focus.status === "ok" ? (
            <>
              <div style={exportRowStyle}>
                <ExportButtons
                  base={`chma-${seriesChoice}`}
                  columns={CHMA_CSV_COLUMNS}
                  rows={tableRows}
                />
              </div>
              <DataGrid<TableRow>
                columns={columns}
                rows={tableRows}
                rowKey={(row) => row.date}
                ariaLabel={`${focus.label} observations`}
                density="compact"
                empty={
                  <Empty
                    title="No periods"
                    body="The report has no periods for this series."
                    icon="∅"
                  />
                }
              />
            </>
          ) : (
            <Empty
              title={
                focus
                  ? (STATUS_TITLE[focus.status] ?? "Series unavailable")
                  : "No series selected"
              }
              body={focus?.reason ?? "Choose a series above."}
              icon="∅"
            />
          )}
        </div>
      </div>
    </PaneState>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="China Macro (NBS)"
          subtitle="CPI, PPI, GDP growth and PMI from the National Bureau of Statistics"
          trailing={
            <Segmented<OverlayMode>
              options={OVERLAY_OPTIONS}
              value={overlay}
              onChange={setOverlay}
              ariaLabel="Chart view"
            />
          }
        />
        <PaneBody>
          <div role="group" aria-label="Series" style={pickerStyle}>
            <Segmented<ChmaSeriesId>
              options={SERIES_OPTIONS}
              value={seriesChoice}
              onChange={setSeriesChoice}
              ariaLabel="NBS series"
            />
          </div>
          {body}
          <p className="u-text-mute" style={noteStyle}>
            CPI and PPI are year-on-year rates. GDP is the cumulative year-to-date rate at
            each quarter end. PMI is an index level; 50 separates expansion from
            contraction. A month without a figure is a gap. {releaseCalendarNote(payload?.release_calendar)}
          </p>
        </PaneBody>
        <PaneFooter>
          <StatusSection label="source" value={sourceLabel} tone="accent" />
          <StatusSection label="as of" value={asOf ?? "—"} tone="accent" />
          <StatusSection
            label="rows"
            value={payload?.row_count != null ? String(payload.row_count) : "—"}
            tone="neutral"
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── styles ─────────────────────────────────────────────────────────── */

const numericStyle = { fontVariantNumeric: "tabular-nums", textAlign: "right" } as const;
const noteStyle = { margin: "6px 0 0", fontSize: 12, lineHeight: 1.5 } as const;
const pickerStyle = { marginBottom: 10 } as const;
const layoutStyle = {
  display: "flex",
  flexWrap: "wrap",
  gap: 16,
  alignItems: "flex-start",
} as const;
const chartStyle = { flex: "2 1 420px", minWidth: 0 } as const;
const tableStyle = {
  flex: "1 1 220px",
  minWidth: 200,
  maxHeight: 360,
  overflow: "auto",
} as const;

const exportRowStyle: CSSProperties = { display: "flex", justifyContent: "flex-end", marginBottom: 6 };
