/**
 * TEYC: Trading Economics country data and government yield curve (API key required).
 *
 * Two datasets behind one pair of selectors:
 *  - Country data: the latest and previous value of each indicator for one country,
 *    each row naming the Trading Economics country and indicator it came from.
 *  - Yield curve: government bond yields by tenor for the chosen country, drawn as a
 *    two-date overlay (latest against the previous close).
 *
 * Without a Trading Economics key the pane shows a key-required state that names the
 * variable to set; no numbers are drawn. A missing value is an em dash, never zero.
 */
import { useMemo, useState, type FormEvent } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  Tabs,
} from "@/design-system";
import { BarChart, downloadCsv, fileSlug, type BarSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, SegmentedControl } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

export const TEYC_DATASETS = ["country", "yield_curve"] as const;
export type TeycDataset = (typeof TEYC_DATASETS)[number];
const DATASET_OPTIONS: readonly { value: TeycDataset; label: string }[] = [
  { value: "country", label: "Country data" },
  { value: "yield_curve", label: "Yield curve" },
];
const VIEW_TABS = [
  { id: "chart", label: "Chart" },
  { id: "table", label: "Table" },
];
const DEFAULT_COUNTRY = "united states";
const DASH = "—";
const KEY_ENV = "TRADINGECONOMICS_API_KEY";

export interface TeycCountryRow {
  te_country: string;
  te_indicator: string;
  indicator_query?: string | null;
  latest: number | null;
  as_of: string | null;
  previous: number | null;
  previous_as_of: string | null;
  change: number | null;
  frequency?: string | null;
  unit?: string | null;
  reason?: string | null;
}

export interface TeycCurvePoint {
  tenor: string;
  tenor_years: number;
  te_country: string;
  te_indicator: string;
  symbol?: string | null;
  latest: number | null;
  latest_as_of: string | null;
  previous: number | null;
}

export interface TeycPayload {
  status?: string;
  data_state?: string;
  reason?: string | null;
  dataset?: string;
  country?: string | null;
  indicators?: string[];
  rows?: TeycCountryRow[];
  curve?: TeycCurvePoint[];
  key_env?: string;
  source?: string;
  as_of?: string | null;
  fetched_at?: string | null;
  next_actions?: string[];
}

/** Gap-aware number text: a missing value reads as an em dash, never zero. */
export function teycNumber(value: number | null | undefined, digits = 3): string {
  if (value == null || !Number.isFinite(value)) return DASH;
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}

export function teycSigned(value: number | null | undefined, digits = 3): string {
  if (value == null || !Number.isFinite(value)) return DASH;
  const text = teycNumber(Math.abs(value), digits);
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${text}`;
}

/** Map a backend status onto the header pill. */
export function teycPill(
  status: string | undefined,
  hasData: boolean,
): { tone: "positive" | "warn" | "muted"; text: string } {
  if (status === "not_configured") return { tone: "warn", text: "key required" };
  if (hasData) return { tone: "positive", text: "live" };
  return { tone: "warn", text: (status ?? "empty").replace(/_/g, " ") };
}

export function TEYCPane({ code }: FunctionPaneProps) {
  const [dataset, setDataset] = usePersistentOption<TeycDataset>(
    "showme.teyc.dataset",
    TEYC_DATASETS,
    "country",
  );
  const [countryStored, setCountryStored] = usePersistentString(
    "showme.teyc.country",
    DEFAULT_COUNTRY,
  );
  const [countryDraft, setCountryDraft] = useState<string>(countryStored);
  const [indicatorStored, setIndicatorStored] = usePersistentString(
    "showme.teyc.indicator",
    "",
  );
  const [indicatorDraft, setIndicatorDraft] = useState<string>(indicatorStored);
  const [view, setView] = useState<string>("chart");

  const country = countryStored.trim().toLowerCase();
  const params: Record<string, unknown> = { dataset };
  if (country) params.country = country;
  if (dataset === "country" && indicatorStored.trim())
    params.indicator = indicatorStored.trim();

  const { state, data, error, refetch } = useFunction<TeycPayload>({ code, params });
  const payload: TeycPayload = data?.data ?? {};
  const status = payload.status ?? "ok";
  const rows = useMemo(() => payload.rows ?? [], [payload.rows]);
  const curve = useMemo(() => payload.curve ?? [], [payload.curve]);
  const hasData =
    dataset === "country" ? rows.some((r) => r.latest != null) : curve.length > 0;
  const pill = teycPill(status, hasData);
  const sourceLabel = payload.source ?? "Trading Economics API (key required)";
  const asOf = payload.as_of ?? null;
  const countryLabel = payload.country ?? (country || DEFAULT_COUNTRY);
  const fileBase = fileSlug("teyc", dataset, countryLabel);

  const submitCountry = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = countryDraft.trim().toLowerCase().replace(/\s+/g, " ");
    if (next && next !== countryStored) setCountryStored(next);
    const nextIndicator = indicatorDraft.trim().toLowerCase();
    if (nextIndicator !== indicatorStored) setIndicatorStored(nextIndicator);
  };

  const columns = useMemo<DataGridColumn<TeycCountryRow>[]>(
    () => [
      {
        key: "te_country",
        header: "TE country",
        sortable: true,
        width: 150,
        sortValue: (r) => r.te_country,
        render: (r) => r.te_country,
      },
      {
        key: "te_indicator",
        header: "TE indicator",
        sortable: true,
        width: 200,
        sortValue: (r) => r.te_indicator,
        render: (r) => r.te_indicator,
      },
      {
        key: "latest",
        header: "Latest",
        numeric: true,
        sortable: true,
        width: 110,
        sortValue: (r) => r.latest,
        render: (r) => <span style={numericStyle}>{teycNumber(r.latest)}</span>,
      },
      {
        key: "as_of",
        header: "As of",
        sortable: true,
        width: 110,
        sortValue: (r) => r.as_of,
        render: (r) => r.as_of ?? DASH,
      },
      {
        key: "previous",
        header: "Previous",
        numeric: true,
        sortable: true,
        width: 110,
        sortValue: (r) => r.previous,
        render: (r) => <span style={numericStyle}>{teycNumber(r.previous)}</span>,
      },
      {
        key: "change",
        header: "Change",
        numeric: true,
        sortable: true,
        width: 110,
        sortValue: (r) => r.change,
        render: (r) => <span style={numericStyle}>{teycSigned(r.change)}</span>,
      },
    ],
    [],
  );

  const curveSeries: BarSeries[] = useMemo(
    () => [
      {
        id: "latest",
        label: payload.as_of ? `Latest (${payload.as_of})` : "Latest",
        values: curve.map((p) => p.latest),
      },
      {
        id: "previous",
        label: "Previous close",
        values: curve.map((p) => p.previous),
      },
    ],
    [curve, payload.as_of],
  );

  const exportCsv = () => {
    if (dataset === "country") {
      downloadCsv(
        fileBase,
        [
          "te_country",
          "te_indicator",
          "latest",
          "as_of",
          "previous",
          "previous_as_of",
          "change",
        ],
        rows.map((r) => [
          r.te_country,
          r.te_indicator,
          r.latest ?? "",
          r.as_of ?? "",
          r.previous ?? "",
          r.previous_as_of ?? "",
          r.change ?? "",
        ]),
        { source: sourceLabel, asOf, note: "Empty cells are gaps, not zeros." },
      );
      return;
    }
    downloadCsv(
      fileBase,
      ["tenor", "te_indicator", "latest", "latest_as_of", "previous"],
      curve.map((p) => [
        p.tenor,
        p.te_indicator,
        p.latest ?? "",
        p.latest_as_of ?? "",
        p.previous ?? "",
      ]),
      {
        source: sourceLabel,
        asOf,
        note: "Yields in percent; previous is the previous close.",
      },
    );
  };

  const keyRequired = status === "not_configured";
  const emptyTitle = keyRequired
    ? "Trading Economics key required"
    : status === "input_error"
      ? "Choose a country"
      : "No Trading Economics data";
  const emptyBody = keyRequired
    ? `Set ${payload.key_env ?? KEY_ENV} to a Trading Economics account key to load this view. Nothing is shown until it is set.`
    : (payload.reason ?? "Trading Economics returned nothing for this selection.");

  const body = (
    <PaneState
      state={state}
      error={error}
      empty={!hasData}
      emptyTitle={emptyTitle}
      emptyBody={emptyBody}
      emptyIcon="%"
      onRetry={refetch}
    >
      {dataset === "country" ? (
        <div className="u-grid-gap-14">
          <DataGrid
            columns={columns}
            rows={rows}
            rowKey={(r, i) => `${r.te_country}-${r.te_indicator}-${i}`}
            density="compact"
            ariaLabel={`Trading Economics indicators for ${countryLabel}`}
            defaultSortKey="te_indicator"
            defaultSortDir="ascending"
          />
          <p className="u-text-mute" style={noteStyle}>
            Each row names the Trading Economics country and indicator it came from. Change
            is latest minus previous; a dash means Trading Economics has no value for that
            point.
          </p>
        </div>
      ) : (
        <div className="u-grid-gap-14">
          <Tabs
            items={VIEW_TABS}
            active={view}
            onChange={setView}
            variant="segmented"
            ariaLabel="Curve views"
          />
          {view === "chart" ? (
            <BarChart
              categories={curve.map((p) => p.tenor)}
              series={curveSeries}
              mode="grouped"
              orientation="vertical"
              valueFormat={{ decimals: 2, suffix: "%" }}
              title={`Government yield curve, ${countryLabel}`}
              subtitle={`Two dates: latest against previous close · ${curve.length} tenors`}
              height={300}
              source={sourceLabel}
              asOf={asOf}
              exportName={fileBase}
              emptyText="No tenors to draw for this country."
              testId="teyc-curve"
            />
          ) : (
            <DataGrid
              columns={[
                {
                  key: "tenor",
                  header: "Tenor",
                  sortable: true,
                  width: 90,
                  sortValue: (p: TeycCurvePoint) => p.tenor_years,
                  render: (p: TeycCurvePoint) => p.tenor,
                },
                {
                  key: "latest",
                  header: "Latest %",
                  numeric: true,
                  sortable: true,
                  width: 110,
                  sortValue: (p: TeycCurvePoint) => p.latest,
                  render: (p: TeycCurvePoint) => (
                    <span style={numericStyle}>{teycNumber(p.latest, 2)}</span>
                  ),
                },
                {
                  key: "latest_as_of",
                  header: "As of",
                  sortable: true,
                  width: 110,
                  sortValue: (p: TeycCurvePoint) => p.latest_as_of,
                  render: (p: TeycCurvePoint) => p.latest_as_of ?? DASH,
                },
                {
                  key: "previous",
                  header: "Previous close %",
                  numeric: true,
                  sortable: true,
                  width: 140,
                  sortValue: (p: TeycCurvePoint) => p.previous,
                  render: (p: TeycCurvePoint) => (
                    <span style={numericStyle}>{teycNumber(p.previous, 2)}</span>
                  ),
                },
                {
                  key: "change",
                  header: "Change, bp",
                  numeric: true,
                  sortable: true,
                  width: 120,
                  sortValue: (p: TeycCurvePoint) =>
                    p.latest == null || p.previous == null
                      ? null
                      : (p.latest - p.previous) * 100,
                  render: (p: TeycCurvePoint) => (
                    <span style={numericStyle}>
                      {p.latest == null || p.previous == null
                        ? DASH
                        : teycSigned((p.latest - p.previous) * 100, 1)}
                    </span>
                  ),
                },
              ]}
              rows={curve}
              rowKey={(p) => p.tenor}
              density="compact"
              ariaLabel={`Yield curve points for ${countryLabel}`}
              defaultSortKey="tenor"
              defaultSortDir="ascending"
            />
          )}
          <p className="u-text-mute" style={noteStyle}>
            Yields in percent. Tenors come from the bond names Trading Economics lists for{" "}
            {countryLabel}. Latest and previous close are Trading Economics values; a dash
            means no value.
          </p>
        </div>
      )}
    </PaneState>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Trading Economics"
          subtitle={`${countryLabel} · ${dataset === "country" ? "country indicators" : "yield curve"} · ${sourceLabel}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone={pill.tone} variant="soft">
                {pill.text}
              </Pill>
              <SegmentedControl
                label="DATASET"
                options={DATASET_OPTIONS}
                value={dataset}
                onChange={setDataset}
              />
              <form onSubmit={submitCountry} aria-label="Country" style={inlineFormStyle}>
                <label htmlFor="teyc-country" style={labelStyle}>
                  COUNTRY
                </label>
                <input
                  id="teyc-country"
                  className="input"
                  value={countryDraft}
                  onChange={(e) => setCountryDraft(e.target.value)}
                  size={14}
                  aria-describedby="teyc-country-hint"
                />
                <span id="teyc-country-hint" className="u-text-mute" style={hintStyle}>
                  {dataset === "yield_curve"
                    ? "required for the curve"
                    : "Trading Economics name"}
                </span>
                {dataset === "country" ? (
                  <input
                    className="input"
                    value={indicatorDraft}
                    onChange={(e) => setIndicatorDraft(e.target.value)}
                    size={22}
                    placeholder="indicators, comma separated"
                    aria-label="Indicators"
                  />
                ) : null}
                <button type="submit" className="btn">
                  Apply
                </button>
              </form>
            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <span className="u-text-mute" style={footerStyle}>
            {payload.source ? `Source: ${payload.source}` : `Source: ${sourceLabel}`}
            {asOf ? ` · as of ${asOf}` : ""}
            {payload.fetched_at
              ? ` · fetched ${new Date(payload.fetched_at).toLocaleString("en-US")}`
              : ""}
          </span>
          <button type="button" className="btn" onClick={exportCsv} disabled={!hasData}>
            Export CSV
          </button>
        </PaneFooter>
      </Pane>
    </div>
  );
}

const numericStyle = {
  fontVariantNumeric: "tabular-nums",
  textAlign: "right" as const,
};
const noteStyle = { fontSize: 12, margin: 0 };
const footerStyle = { fontSize: 12 };
const inlineFormStyle = { display: "inline-flex", alignItems: "center", gap: 6 };
const labelStyle = { fontSize: 11, letterSpacing: 0.4 };
const hintStyle = { fontSize: 11 };
