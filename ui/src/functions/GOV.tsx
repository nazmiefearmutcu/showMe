/**
 * GOV — Open Government Data.
 *
 * One pane, four sources behind a SOURCE switch:
 *  - Catalogues: CKAN dataset search on a curated portal (data.gov, data.gov.uk,
 *    open.canada.ca, HDX) or a custom https CKAN base, publisher list, a resource
 *    table for the chosen dataset and a CSV/JSON preview of one resource.
 *  - Treasury: US Treasury Fiscal Data (keyless) average interest rates or Debt
 *    to the Penny, as a time-series chart and a dated table.
 *  - Census: three presets. ACS 5-year state estimates for one variable; County
 *    Business Patterns by NAICS sector and metric (state bars and table); and
 *    monthly all-country US exports, imports and balance (a chart and table).
 *  - Congress: Congress.gov bills. Without CONGRESS_API_KEY the pane states the
 *    key is required and shows no rows.
 *
 * Honesty: a missing value is an em dash, never zero; every panel names its
 * source and as-of date; a provider that is down or a key that is missing is
 * stated with the reason the backend returned.
 */
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  Skeleton,
  StatusSection,
} from "@/design-system";
import {
  BarChart,
  formatCompact,
  TimeSeriesChart,
  type BarSeries,
  type TsSeries,
} from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

export type GovSource = "ckan" | "treasury" | "census" | "congress";

interface GovResource {
  id?: string | null;
  name?: string | null;
  format?: string;
  size_bytes?: number | null;
  url?: string | null;
  last_modified?: string | null;
}

interface GovDataset {
  id?: string | null;
  name: string;
  title?: string | null;
  organization?: string | null;
  modified?: string | null;
  tags?: string[];
  resource_count?: number;
  formats?: string[];
  resources?: GovResource[];
  url?: string | null;
  notes?: string | null;
}

interface GovOrganization {
  name?: string | null;
  title?: string | null;
  package_count?: number | null;
  description?: string | null;
}

interface GovPreview {
  format: "CSV" | "JSON";
  columns: string[];
  rows: Record<string, unknown>[];
  row_count_seen: number;
  truncated: boolean;
}

interface GovTreasuryRow {
  date?: string | null;
  unit?: string;
  group?: string | null;
  [field: string]: unknown;
}

interface GovState {
  name?: string | null;
  fips?: string | null;
  value: number | null;
}

interface GovBill {
  congress?: number | null;
  type?: string | null;
  number?: string | null;
  title?: string | null;
  origin_chamber?: string | null;
  latest_action_date?: string | null;
  latest_action?: string | null;
  update_date?: string | null;
  url?: string | null;
}

interface GovHdxCountry {
  code?: string | null;
  name?: string | null;
  dataset_count?: number | null;
}

interface GovHdxTheme {
  term: string;
  label: string;
  dataset_count?: number | null;
  gap_reason?: string | null;
}

interface GovCuratedGroup {
  key: string;
  label: string;
  members: string[];
  note?: string | null;
  dataset_count?: number | null;
  gap_reason?: string | null;
}

interface GovData {
  countries?: GovHdxCountry[];
  themes?: GovHdxTheme[];
  curated_groups?: GovCuratedGroup[];
  dataset_count?: number | null;
  country?: string | null;
  group?: string | null;
  theme?: string | null;
  section_notes?: Record<string, string>;
  status?: "ok" | "no_data" | "provider_unavailable" | "input_error" | "needs_key";
  reason?: string | null;
  source?: string;
  as_of?: string | null;
  fetched_at?: string | null;
  source_mode?: string;
  view?: string | null;
  count?: number | null;
  datasets?: GovDataset[];
  organizations?: GovOrganization[];
  preview?: GovPreview | null;
  value_field?: string;
  unit?: string;
  rows?: GovTreasuryRow[];
  variable?: string;
  variable_label?: string;
  key_note?: string;
  states?: GovState[];
  bills?: GovBill[];
  type_summary?: { type: string; count: number }[];
  total_count?: number | null;
  preset?: string;
  naics_label?: string | null;
  year?: number;
  partial_reason?: string | null;
  window?: { start: string; end: string } | null;
}

interface GovTradeRow {
  period: string;
  exports: number | null;
  imports: number | null;
  balance: number | null;
}

const SOURCE_OPTIONS: { value: GovSource; label: string }[] = [
  { value: "ckan", label: "Catalogues" },
  { value: "treasury", label: "Treasury" },
  { value: "census", label: "Census ACS" },
  { value: "congress", label: "Congress" },
];
const SOURCE_IDS = SOURCE_OPTIONS.map((o) => o.value);

type PortalId = "data_gov" | "data_gov_uk" | "open_canada" | "hdx" | "custom";
type CkanViewId = "datasets" | "organizations" | "humanitarian";
type TreasuryId = "avg_interest_rates" | "debt_to_the_penny";
type CensusVariableId = "B01003_001E" | "B19013_001E" | "B25001_001E";

const PORTAL_OPTIONS: { value: PortalId; label: string }[] = [
  { value: "data_gov", label: "data.gov" },
  { value: "data_gov_uk", label: "data.gov.uk" },
  { value: "open_canada", label: "open.canada.ca" },
  { value: "hdx", label: "HDX" },
  { value: "custom", label: "Custom" },
];
const PORTAL_IDS: readonly PortalId[] = PORTAL_OPTIONS.map((o) => o.value);

const CKAN_VIEW_OPTIONS: { value: CkanViewId; label: string }[] = [
  { value: "datasets", label: "Datasets" },
  { value: "organizations", label: "Publishers" },
  { value: "humanitarian", label: "Humanitarian" },
];
const CKAN_VIEW_IDS: readonly CkanViewId[] = CKAN_VIEW_OPTIONS.map((o) => o.value);

const TREASURY_OPTIONS: { value: TreasuryId; label: string }[] = [
  { value: "avg_interest_rates", label: "Average interest rates" },
  { value: "debt_to_the_penny", label: "Debt to the Penny" },
];
const TREASURY_IDS: readonly TreasuryId[] = TREASURY_OPTIONS.map((o) => o.value);

const CENSUS_VARIABLE_OPTIONS: { value: CensusVariableId; label: string }[] = [
  { value: "B01003_001E", label: "Population" },
  { value: "B19013_001E", label: "Median income" },
  { value: "B25001_001E", label: "Housing units" },
];
const CENSUS_VARIABLE_IDS: readonly CensusVariableId[] = CENSUS_VARIABLE_OPTIONS.map(
  (o) => o.value,
);
const CENSUS_YEARS = [2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017, 2016, 2015] as const;
type CensusPresetId = "acs" | "business" | "trade";
type CensusMetricId = "ESTAB" | "EMP" | "PAYANN";
type CensusNaicsId = "23" | "31-33" | "44-45" | "52" | "54" | "62" | "72";

const CENSUS_PRESET_OPTIONS: { value: CensusPresetId; label: string }[] = [
  { value: "acs", label: "ACS" },
  { value: "business", label: "NAICS" },
  { value: "trade", label: "Trade" },
];
const CENSUS_PRESET_IDS: readonly CensusPresetId[] = CENSUS_PRESET_OPTIONS.map((o) => o.value);
const CBP_METRIC_OPTIONS: { value: CensusMetricId; label: string }[] = [
  { value: "ESTAB", label: "Establishments" },
  { value: "EMP", label: "Employees" },
  { value: "PAYANN", label: "Payroll" },
];
const CBP_METRIC_IDS: readonly CensusMetricId[] = CBP_METRIC_OPTIONS.map((o) => o.value);
const CBP_NAICS_OPTIONS: { value: CensusNaicsId; label: string }[] = [
  { value: "23", label: "23 Construction" },
  { value: "31-33", label: "31-33 Manufacturing" },
  { value: "44-45", label: "44-45 Retail trade" },
  { value: "52", label: "52 Finance and insurance" },
  { value: "54", label: "54 Professional services" },
  { value: "62", label: "62 Health care" },
  { value: "72", label: "72 Accommodation and food" },
];
const CBP_NAICS_IDS: readonly CensusNaicsId[] = CBP_NAICS_OPTIONS.map((o) => o.value);
const CBP_YEARS = [2022, 2021, 2020, 2019, 2018, 2017] as const;
const TRADE_MONTHS = [6, 12, 24, 36] as const;
const CHART_STATES = 15;

const STATUS_TITLE: Record<string, string> = {
  no_data: "No rows",
  provider_unavailable: "Source unavailable",
  input_error: "Check the input",
  needs_key: "Key required",
};

export function GOVPane({ code }: FunctionPaneProps) {
  const [source, setSource] = usePersistentOption<GovSource>(
    "showme.gov.source",
    SOURCE_IDS,
    "ckan",
  );
  const onSource = (next: GovSource) => setSource(next);
  switch (source) {
    case "treasury":
      return <TreasuryView code={code} source={source} onSource={onSource} />;
    case "census":
      return <CensusView code={code} source={source} onSource={onSource} />;
    case "congress":
      return <CongressView code={code} source={source} onSource={onSource} />;
    default:
      return <CkanView code={code} source={source} onSource={onSource} />;
  }
}

interface FrameProps {
  code: string;
  source: GovSource;
  onSource: (next: GovSource) => void;
  subtitle: string;
  trailing?: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}

function GovFrame({
  code,
  source,
  onSource,
  subtitle,
  trailing,
  footer,
  children,
}: FrameProps) {
  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Open Government Data"
          subtitle={subtitle}
          trailing={
            <FunctionControlGroup>
              <SegmentedControl
                label="SOURCE"
                value={source}
                options={SOURCE_OPTIONS}
                onChange={onSource}
              />
              {trailing}
            </FunctionControlGroup>
          }
        />
        <PaneBody>{children}</PaneBody>
        <PaneFooter>{footer}</PaneFooter>
      </Pane>
    </div>
  );
}

function footerFor(
  source: string | undefined,
  asOf: string | null | undefined,
  fetchedAt?: string | null,
) {
  return (
    <>
      <StatusSection label="source" value={source ?? "—"} tone="accent" />
      <StatusSection label="as of" value={asOf ?? "—"} tone="accent" />
      {fetchedAt ? (
        <StatusSection
          label="fetched"
          value={fetchedAt.slice(0, 19).replace("T", " ")}
          tone="accent"
        />
      ) : null}
    </>
  );
}

function ratioCell(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number")
    return Number.isFinite(value)
      ? value.toLocaleString("en-US", { maximumFractionDigits: 4 })
      : "—";
  return String(value);
}

function bytesLabel(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} kB`;
  return `${bytes} B`;
}

function dayPart(iso: string | null | undefined): string {
  return iso ? iso.slice(0, 10) : "—";
}

/** Only http(s) links reach an href; a portal-supplied javascript: or data: link is dropped. */
function safeHref(url: string | null | undefined): string | null {
  const trimmed = url?.trim() ?? "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function isPreviewable(format: string | undefined): boolean {
  return format === "CSV" || format === "JSON";
}

/* ── Catalogues (CKAN) ───────────────────────────────────────────────── */

function CkanView({
  code,
  source,
  onSource,
}: Omit<FrameProps, "subtitle" | "trailing" | "footer" | "children">) {
  const [portal, setPortal] = usePersistentOption<PortalId>(
    "showme.gov.ckan.portal",
    PORTAL_IDS,
    "data_gov",
  );
  const [view, setView] = usePersistentOption<CkanViewId>(
    "showme.gov.ckan.view",
    CKAN_VIEW_IDS,
    "datasets",
  );
  const [draftQuery, setDraftQuery] = useState("");
  const [query, setQuery] = useState("");
  const [draftBase, setDraftBase] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const main = useFunction<GovData>({
    code,
    params: {
      source: "ckan",
      portal,
      base_url: portal === "custom" ? baseUrl : "",
      view,
      query,
      rows: 20,
    },
    enabled: view !== "humanitarian",
  });
  const payload = main.data?.data;
  const isOk = main.state === "ok" && payload?.status === "ok";
  const datasets = useMemo(() => payload?.datasets ?? [], [payload]);
  const selected = useMemo(
    () => datasets.find((d) => (d.id ?? d.name) === selectedId) ?? null,
    [datasets, selectedId],
  );

  const preview = useFunction<GovData>({
    code,
    params: { source: "ckan", resource_url: previewUrl ?? "" },
    enabled: previewUrl !== null,
  });
  const previewPayload = preview.data?.data;

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    setQuery(draftQuery.trim());
    setBaseUrl(draftBase.trim());
    setSelectedId(null);
    setPreviewUrl(null);
  };

  const datasetColumns = useMemo<DataGridColumn<GovDataset>[]>(
    () => [
      {
        key: "title",
        header: "Dataset",
        width: 300,
        render: (d) => <span>{d.title ?? d.name}</span>,
      },
      {
        key: "organization",
        header: "Publisher",
        width: 200,
        render: (d) => <span className="u-text-mute">{d.organization ?? "—"}</span>,
      },
      {
        key: "modified",
        header: "Modified",
        width: 110,
        render: (d) => <span style={numericStyle}>{dayPart(d.modified)}</span>,
      },
      {
        key: "resources",
        header: "Resources",
        numeric: true,
        width: 90,
        render: (d) => <span style={numericStyle}>{d.resource_count ?? "—"}</span>,
      },
      {
        key: "formats",
        header: "Formats",
        width: 140,
        render: (d) => (
          <span className="u-text-mute">{(d.formats ?? []).join(", ") || "—"}</span>
        ),
      },
    ],
    [],
  );

  const orgColumns = useMemo<DataGridColumn<GovOrganization>[]>(
    () => [
      {
        key: "title",
        header: "Publisher",
        width: 320,
        render: (o) => <span>{o.title ?? o.name ?? "—"}</span>,
      },
      {
        key: "package_count",
        header: "Datasets",
        numeric: true,
        width: 110,
        render: (o) => <span style={numericStyle}>{o.package_count ?? "—"}</span>,
      },
      {
        key: "description",
        header: "About",
        render: (o) => <span className="u-text-mute">{o.description ?? "—"}</span>,
      },
    ],
    [],
  );

  const previewColumns = useMemo<DataGridColumn<Record<string, unknown>>[]>(
    () =>
      (previewPayload?.preview?.columns ?? []).map((column) => ({
        key: column,
        header: column,
        render: (row: Record<string, unknown>) => (
          <span style={numericStyle}>{ratioCell(row[column])}</span>
        ),
      })),
    [previewPayload],
  );

  const subtitle = `${payload?.source ?? "CKAN catalogue"} · ${payload?.as_of ? `fetched ${payload.as_of.slice(0, 16).replace("T", " ")}` : "live search"}`;

  const trailing = (
    <>
      <SegmentedControl
        label="PORTAL"
        value={portal}
        options={PORTAL_OPTIONS}
        onChange={setPortal}
      />
      <SegmentedControl
        label="VIEW"
        value={view}
        options={CKAN_VIEW_OPTIONS}
        onChange={setView}
      />
      <form onSubmit={submitSearch} aria-label="CKAN search" className="u-inline-form">
        {portal === "custom" ? (
          <input
            className="input"
            aria-label="Custom CKAN base URL"
            placeholder="https://portal.example.org"
            value={draftBase}
            onChange={(e) => setDraftBase(e.target.value)}
            size={22}
          />
        ) : null}
        <input
          className="input"
          aria-label="Search datasets"
          placeholder="Search datasets"
          value={draftQuery}
          onChange={(e) => setDraftQuery(e.target.value)}
          size={18}
        />
        <button type="submit" className="btn">
          Search
        </button>
      </form>
    </>
  );

  if (view === "humanitarian") {
    return (
      <HumanitarianView
        code={code}
        source={source}
        onSource={onSource}
        trailing={
          <SegmentedControl
            label="VIEW"
            value={view}
            options={CKAN_VIEW_OPTIONS}
            onChange={setView}
          />
        }
      />
    );
  }

  let body: ReactNode;
  if (view === "organizations") {
    const orgs = payload?.organizations ?? [];
    body = (
      <PaneState
        state={main.state}
        error={main.error}
        empty={!(main.state === "ok" && payload?.status === "ok" && orgs.length > 0)}
        emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? "No publishers"}
        emptyBody={payload?.reason ?? "This portal returned no publisher list."}
        emptyIcon="⌗"
        onRetry={main.refetch}
      >
        <DataGrid<GovOrganization>
          columns={orgColumns}
          rows={orgs}
          rowKey={(o, i) => o.name ?? i}
          ariaLabel="CKAN publishers"
          empty={<span className="u-text-mute">No publishers.</span>}
        />
      </PaneState>
    );
  } else {
    body = (
      <PaneState
        state={main.state}
        error={main.error}
        empty={!isOk || datasets.length === 0}
        emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? "No datasets"}
        emptyBody={payload?.reason ?? "The portal returned no datasets for this search."}
        emptyIcon="⌗"
        onRetry={main.refetch}
      >
        <div className="u-grid-gap-14">
          <p className="u-text-mute" style={noteStyle} role="status">
            {payload?.count != null
              ? `${payload.count} datasets match on ${payload?.source?.replace(/^(CKAN|Catalog) · /, "") ?? ""} · showing ${datasets.length}`
              : `Top ${datasets.length} matches on ${payload?.source?.replace(/^(CKAN|Catalog) · /, "") ?? ""} (the catalog does not report a total)`}
          </p>
          <DataGrid<GovDataset>
            columns={datasetColumns}
            rows={datasets}
            rowKey={(d, i) => d.id ?? d.name ?? i}
            ariaLabel="CKAN datasets"
            onRowClick={(d) => {
              setSelectedId(d.id ?? d.name);
              setPreviewUrl(null);
            }}
          />
          {selected ? (
            <section aria-label="Dataset resources" className="u-grid-gap-8">
              <div className="u-text-mute" style={noteStyle}>
                {selected.organization ?? "Unknown publisher"} · modified{" "}
                {dayPart(selected.modified)}
                {safeHref(selected.url) ? (
                  <>
                    {" · "}
                    <a href={safeHref(selected.url) ?? undefined} target="_blank" rel="noopener noreferrer">
                      Open dataset page
                    </a>
                  </>
                ) : null}
              </div>
              {selected.notes ? <p style={noteStyle}>{selected.notes}</p> : null}
              {(selected.resources ?? []).length === 0 ? (
                <p className="u-text-mute" style={noteStyle}>
                  This dataset lists no resources.
                </p>
              ) : (
                <ul style={listStyle} aria-label="Resources">
                  {(selected.resources ?? []).map((res, index) => (
                    <li key={res.id ?? index} style={resourceRowStyle}>
                      <span>{res.name ?? "Unnamed resource"}</span>
                      <span className="u-text-mute" style={numericStyle}>
                        {res.format || "—"} · {bytesLabel(res.size_bytes)}
                      </span>
                      <span style={{ display: "flex", gap: 8 }}>
                        {isPreviewable(res.format) && safeHref(res.url) ? (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => setPreviewUrl(res.url ?? null)}
                            aria-label={`Preview ${res.name ?? "resource"}`}
                          >
                            Preview
                          </button>
                        ) : null}
                        {safeHref(res.url) ? (
                          <a
                            href={safeHref(res.url) ?? undefined}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Open raw ${res.name ?? "resource"}`}
                          >
                            Raw
                          </a>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {previewUrl ? (
                <CkanPreview
                  state={preview.state}
                  error={preview.error}
                  payload={previewPayload}
                  columns={previewColumns}
                />
              ) : null}
            </section>
          ) : null}
        </div>
      </PaneState>
    );
  }

  return (
    <GovFrame
      code={code}
      source={source}
      onSource={onSource}
      subtitle={subtitle}
      trailing={trailing}
      footer={footerFor(payload?.source, payload?.as_of, payload?.fetched_at)}
    >
      {body}
    </GovFrame>
  );
}

function CkanPreview({
  state,
  error,
  payload,
  columns,
}: {
  state: string;
  error: unknown;
  payload: GovData | undefined;
  columns: DataGridColumn<Record<string, unknown>>[];
}) {
  if (state === "loading" || state === "idle") return <Skeleton height={48} />;
  const preview = payload?.preview;
  if (state === "error" || !preview) {
    const reason =
      payload?.reason ??
      (error instanceof Error ? error.message : "The resource could not be previewed.");
    return (
      <p role="status" className="u-text-mute" style={noteStyle}>
        Preview unavailable: {reason}
      </p>
    );
  }
  return (
    <div className="u-grid-gap-8">
      <p className="u-text-mute" style={noteStyle} role="status">
        {preview.format} preview · {preview.rows.length} of {preview.row_count_seen} rows
        {preview.truncated ? " · file truncated at 2 MB, the last rows may be missing" : ""}
      </p>
      <DataGrid<Record<string, unknown>>
        columns={columns}
        rows={preview.rows}
        rowKey={(_r, i) => i}
        ariaLabel="Resource preview"
        empty={<span className="u-text-mute">No rows in this resource.</span>}
      />
    </div>
  );
}

/* ── Humanitarian preset (HDX) ───────────────────────────────────────── */

function countText(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "—";
}

const hdxChipRowStyle = { display: "flex", flexWrap: "wrap", gap: 6 } as const;
const HDX_PAGE_SIZE = 20;
// The backend accepts offsets up to its Solr window (HDX_MAX_START); Next stops before passing it.
const HDX_MAX_OFFSET = 10000;
const hdxPagerStyle = { display: "flex", alignItems: "center", gap: 8 } as const;

function HumanitarianView({
  code,
  source,
  onSource,
  trailing,
}: {
  code: string;
  source: GovSource;
  onSource: (next: GovSource) => void;
  trailing: ReactNode;
}) {
  const [country, setCountry] = useState("");
  // A curated group is an alternative to a location: choosing one clears the location and the reverse.
  const [group, setGroup] = useState("");
  const [theme, setTheme] = useState("");
  // Offset into the location's newest-first dataset list. Any change of location or topic starts again at 0.
  const [start, setStart] = useState(0);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const main = useFunction<GovData>({
    code,
    params: { source: "ckan", view: "humanitarian", country, group, theme, rows: HDX_PAGE_SIZE, start },
  });
  const payload = main.data?.data;
  const countries = useMemo(() => payload?.countries ?? [], [payload]);
  const themes = useMemo(() => payload?.themes ?? [], [payload]);
  const curatedGroups = useMemo(() => payload?.curated_groups ?? [], [payload]);
  const publishers = useMemo(() => payload?.organizations ?? [], [payload]);
  const datasets = useMemo(() => payload?.datasets ?? [], [payload]);
  const notes = payload?.section_notes ?? {};
  const countryName =
    countries.find((c) => c.code === country)?.name ?? country.toUpperCase();
  const groupName = curatedGroups.find((g) => g.key === group)?.label ?? group;
  const scopeName = country ? countryName : groupName;

  const preview = useFunction<GovData>({
    code,
    params: { source: "ckan", resource_url: previewUrl ?? "" },
    enabled: previewUrl !== null,
  });
  const previewPayload = preview.data?.data;
  const previewColumns = useMemo<DataGridColumn<Record<string, unknown>>[]>(
    () =>
      (previewPayload?.preview?.columns ?? []).map((column) => ({
        key: column,
        header: column,
        render: (row: Record<string, unknown>) => (
          <span style={numericStyle}>{ratioCell(row[column])}</span>
        ),
      })),
    [previewPayload],
  );

  const countryColumns = useMemo<DataGridColumn<GovHdxCountry>[]>(
    () => [
      {
        key: "name",
        header: "Location",
        width: 260,
        render: (c) => (
          <button
            type="button"
            className="btn"
            aria-pressed={country === c.code}
            onClick={() => {
              setCountry(country === c.code ? "" : (c.code ?? ""));
              setGroup("");
              setStart(0);
            }}
          >
            {c.name ?? c.code ?? "—"}
          </button>
        ),
      },
      {
        key: "count",
        header: "Datasets",
        numeric: true,
        width: 110,
        sortable: true,
        sortValue: (c) => c.dataset_count ?? null,
        render: (c) => <span style={numericStyle}>{countText(c.dataset_count)}</span>,
      },
    ],
    [country],
  );

  const datasetColumns = useMemo<DataGridColumn<GovDataset>[]>(
    () => [
      {
        key: "title",
        header: "Dataset",
        width: 300,
        render: (d) => {
          const href = safeHref(d.url);
          const label = d.title ?? d.name;
          return href ? (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {label}
            </a>
          ) : (
            <span>{label}</span>
          );
        },
      },
      {
        key: "organization",
        header: "Publisher",
        width: 200,
        render: (d) => <span className="u-text-mute">{d.organization ?? "—"}</span>,
      },
      {
        key: "modified",
        header: "Modified",
        width: 110,
        render: (d) => <span style={numericStyle}>{dayPart(d.modified)}</span>,
      },
      {
        key: "formats",
        header: "Formats",
        width: 130,
        render: (d) => <span className="u-text-mute">{(d.formats ?? []).join(", ") || "—"}</span>,
      },
      {
        key: "resources",
        header: "Resources",
        numeric: true,
        width: 100,
        render: (d) => <span style={numericStyle}>{countText(d.resource_count)}</span>,
      },
      {
        key: "preview",
        header: "Preview",
        width: 120,
        render: (d) => {
          const previewable = (d.resources ?? []).filter(
            (r) => isPreviewable(r.format) && safeHref(r.url) !== null,
          );
          if (previewable.length === 0) return <span className="u-text-mute">—</span>;
          return (
            <span className="u-grid-gap-8">
              {previewable.map((r) => (
                <button
                  key={r.id ?? r.url ?? r.name ?? "resource"}
                  type="button"
                  className="btn"
                  aria-label={`Preview ${r.name ?? "resource"}`}
                  onClick={() => setPreviewUrl(r.url ?? null)}
                >
                  {r.format}
                </button>
              ))}
            </span>
          );
        },
      },
    ],
    [],
  );

  const publisherColumns = useMemo<DataGridColumn<GovOrganization>[]>(
    () => [
      {
        key: "title",
        header: "Publisher",
        width: 340,
        render: (o) => <span>{o.title ?? o.name ?? "—"}</span>,
      },
      {
        key: "package_count",
        header: "Datasets",
        numeric: true,
        width: 110,
        render: (o) => <span style={numericStyle}>{countText(o.package_count)}</span>,
      },
    ],
    [],
  );

  const subtitle = `${payload?.source ?? "HDX humanitarian"} · ${
    payload?.as_of ? `fetched ${payload.as_of.slice(0, 16).replace("T", " ")}` : "live"
  }`;

  const totalDatasets = payload?.dataset_count ?? null;
  const pageFrom = start + 1;
  const pageTo = start + datasets.length;
  const canPrevious = start > 0;
  const canNext =
    totalDatasets !== null && pageTo < totalDatasets && start + HDX_PAGE_SIZE <= HDX_MAX_OFFSET;
  const rangeText =
    start === 0
      ? `Showing the newest ${datasets.length}.`
      : `Showing ${pageFrom} to ${pageTo}, newest first.`;

  const content = (
    <div className="u-grid-gap-14">
      <div className="u-grid-gap-8">
        <div role="group" aria-label="HDX topics" style={hdxChipRowStyle}>
          {themes.map((t) => (
            <button
              key={t.term}
              type="button"
              className="btn"
              aria-pressed={theme === t.term}
              title={t.gap_reason ?? `HDX text matches for "${t.term}"`}
              onClick={() => {
                setTheme(theme === t.term ? "" : t.term);
                setStart(0);
              }}
            >
              {t.label} <span className="u-text-mute">{countText(t.dataset_count)}</span>
            </button>
          ))}
        </div>
        <p role="note" className="u-text-mute" style={noteStyle}>
          Topic counts are HDX text matches for each word at fetch time. A chosen topic filters the
          datasets of the selected location or group.
        </p>
        <div role="group" aria-label="Curated location groups" style={hdxChipRowStyle}>
          {curatedGroups.map((g) => (
            <button
              key={g.key}
              type="button"
              className="btn"
              aria-pressed={group === g.key}
              title={[g.note, g.gap_reason ? `Count unavailable: ${g.gap_reason}` : null]
                .filter(Boolean)
                .join(" ")}
              onClick={() => {
                setGroup(group === g.key ? "" : g.key);
                setCountry("");
                setStart(0);
              }}
            >
              {g.label} <span className="u-text-mute">{countText(g.dataset_count)}</span>
            </button>
          ))}
        </div>
        <p role="note" className="u-text-mute" style={noteStyle}>
          Curated groups are location selections made by showMe. Each count is the HDX dataset count
          for those locations.
        </p>
      </div>
      <DataGrid<GovHdxCountry>
        columns={countryColumns}
        rows={countries}
        rowKey={(c, i) => c.code ?? i}
        ariaLabel="HDX locations by dataset count"
        density="compact"
        defaultSortKey="count"
        defaultSortDir="descending"
        empty={<span className="u-text-mute">HDX returned no locations.</span>}
      />
      {country || group ? (
        <div className="u-grid-gap-8">
          <p role="note" className="u-text-mute" style={noteStyle}>
            {scopeName}: {countText(totalDatasets)} datasets in HDX
            {theme ? `, filtered by "${theme}"` : ""}. {rangeText}
          </p>
          <DataGrid<GovDataset>
            columns={datasetColumns}
            rows={datasets}
            rowKey={(d, i) => d.id ?? d.name ?? i}
            ariaLabel="HDX datasets for the selected location"
            density="compact"
            empty={<span className="u-text-mute">No datasets for this location and topic.</span>}
          />
          {totalDatasets !== null && totalDatasets > HDX_PAGE_SIZE ? (
            <div role="group" aria-label="Dataset pages" style={hdxPagerStyle}>
              <button
                type="button"
                className="btn"
                disabled={!canPrevious}
                onClick={() => setStart(Math.max(0, start - HDX_PAGE_SIZE))}
              >
                Previous
              </button>
              <button
                type="button"
                className="btn"
                disabled={!canNext}
                onClick={() => setStart(start + HDX_PAGE_SIZE)}
              >
                Next
              </button>
            </div>
          ) : null}
          {previewUrl ? (
            <div className="u-grid-gap-8">
              <p className="u-text-mute" style={noteStyle}>
                Resource preview (first rows, read from the publisher file).
              </p>
              <CkanPreview
                state={preview.state}
                error={preview.error}
                payload={previewPayload}
                columns={previewColumns}
              />
            </div>
          ) : null}
        </div>
      ) : (
        <p role="note" className="u-text-mute" style={noteStyle}>
          Choose a location or a curated group to list its datasets and preview a CSV or JSON resource.
        </p>
      )}
      {publishers.length > 0 ? (
        <DataGrid<GovOrganization>
          columns={publisherColumns}
          rows={publishers}
          rowKey={(o, i) => o.name ?? i}
          ariaLabel="HDX publishers"
          density="compact"
        />
      ) : null}
      {Object.values(notes).map((text) => (
        <p key={text} role="status" className="u-text-mute" style={noteStyle}>
          {text}
        </p>
      ))}
      <p role="note" className="u-text-mute" style={noteStyle}>
        Source: Humanitarian Data Exchange (data.humdata.org). Each dataset keeps its own licence.
      </p>
    </div>
  );

  return (
    <GovFrame
      code={code}
      source={source}
      onSource={onSource}
      subtitle={subtitle}
      trailing={trailing}
      footer={footerFor(payload?.source, payload?.as_of, payload?.fetched_at)}
    >
      <PaneState
        state={main.state}
        error={main.error}
        empty={!payload || payload.status !== "ok"}
        emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? "No HDX answer"}
        emptyBody={payload?.reason ?? "HDX did not answer."}
        emptyIcon="◎"
        onRetry={main.refetch}
      >
        {content}
      </PaneState>
    </GovFrame>
  );
}

/* ── Treasury (Fiscal Data) ──────────────────────────────────────────── */

function TreasuryView({
  code,
  source,
  onSource,
}: Omit<FrameProps, "subtitle" | "trailing" | "footer" | "children">) {
  const [dataset, setDataset] = usePersistentOption<TreasuryId>(
    "showme.gov.treasury.dataset",
    TREASURY_IDS,
    "avg_interest_rates",
  );
  const main = useFunction<GovData>({
    code,
    params: { source: "treasury", dataset, limit: 120 },
  });
  const payload = main.data?.data;
  const isOk = main.state === "ok" && payload?.status === "ok";
  const rows = useMemo(() => payload?.rows ?? [], [payload]);
  const field = payload?.value_field ?? "";

  const series = useMemo<TsSeries[]>(() => {
    if (!field) return [];
    const groups = new Map<string, { t: number; v: number | null }[]>();
    for (const row of rows) {
      if (!row.date) continue;
      const t = Date.parse(`${row.date}T00:00:00Z`);
      if (!Number.isFinite(t)) continue;
      const raw = row[field];
      const v = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
      const key = row.group ?? "Total";
      const bucket = groups.get(key) ?? [];
      bucket.push({ t, v });
      groups.set(key, bucket);
    }
    return [...groups.entries()].map(([label, points], index) => ({
      id: `gov-${index}`,
      label,
      points: points.sort((a, b) => a.t - b.t),
    }));
  }, [rows, field]);

  const isDebt = dataset === "debt_to_the_penny";
  const subtitle = `${payload?.source ?? "US Treasury Fiscal Data"} · ${payload?.as_of ? `data to ${payload.as_of}` : "data date pending"}`;

  const trailing = (
    <SegmentedControl
      label="DATASET"
      value={dataset}
      options={TREASURY_OPTIONS}
      onChange={setDataset}
    />
  );

  const columns = useMemo<DataGridColumn<GovTreasuryRow>[]>(
    () => [
      {
        key: "date",
        header: "Date",
        width: 110,
        render: (r) => <span style={numericStyle}>{r.date ?? "—"}</span>,
      },
      {
        key: "group",
        header: "Series",
        width: 260,
        render: (r) => <span>{r.group ?? "Total public debt"}</span>,
      },
      {
        key: "value",
        header: isDebt ? "Debt (USD)" : "Rate (%)",
        numeric: true,
        width: 150,
        render: (r) => {
          const raw = field ? r[field] : null;
          return (
            <span style={numericStyle}>
              {typeof raw === "number"
                ? isDebt
                  ? formatCompact(raw)
                  : raw.toFixed(3)
                : "—"}
            </span>
          );
        },
      },
    ],
    [field, isDebt],
  );

  return (
    <GovFrame
      code={code}
      source={source}
      onSource={onSource}
      subtitle={subtitle}
      trailing={trailing}
      footer={footerFor(payload?.source, payload?.as_of, payload?.fetched_at)}
    >
      <PaneState
        state={main.state}
        error={main.error}
        empty={!isOk || rows.length === 0}
        emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? "No rows"}
        emptyBody={payload?.reason ?? "Fiscal Data returned no observations."}
        emptyIcon="$"
        onRetry={main.refetch}
      >
        <div className="u-grid-gap-14">
          <TimeSeriesChart
            series={series}
            height={260}
            title={
              isDebt
                ? "Total public debt outstanding"
                : "Average interest rate on Treasury securities"
            }
            valueFormat={
              isDebt
                ? { multiplier: 1e-12, decimals: 2, suffix: " T" }
                : { decimals: 3, suffix: "%" }
            }
            source={payload?.source ?? null}
            asOf={payload?.as_of ?? null}
            exportName={`gov-treasury-${dataset}`}
            hideValueModes
            emptyText="No observations"
          />
          <DataGrid<GovTreasuryRow>
            columns={columns}
            rows={rows}
            rowKey={(r, i) => `${r.date ?? ""}-${r.group ?? ""}-${i}`}
            ariaLabel="Treasury observations"
            density="compact"
          />
        </div>
      </PaneState>
    </GovFrame>
  );
}

/* ── Census (ACS, County Business Patterns, trade) ──────────────────── */

function CensusView({
  code,
  source,
  onSource,
}: Omit<FrameProps, "subtitle" | "trailing" | "footer" | "children">) {
  const [preset, setPreset] = usePersistentOption<CensusPresetId>(
    "showme.gov.census.preset",
    CENSUS_PRESET_IDS,
    "acs",
  );
  const [variable, setVariable] = usePersistentOption<CensusVariableId>(
    "showme.gov.census.variable",
    CENSUS_VARIABLE_IDS,
    "B01003_001E",
  );
  const [year, setYear] = useState<number>(2023);
  const [naics, setNaics] = usePersistentOption<CensusNaicsId>(
    "showme.gov.census.naics",
    CBP_NAICS_IDS,
    "72",
  );
  const [metric, setMetric] = usePersistentOption<CensusMetricId>(
    "showme.gov.census.metric",
    CBP_METRIC_IDS,
    "ESTAB",
  );
  const [cbpYear, setCbpYear] = useState<number>(2022);
  const [tradeMonths, setTradeMonths] = useState<number>(12);

  const params =
    preset === "business"
      ? { source: "census", preset, naics, metric, year: cbpYear }
      : preset === "trade"
        ? { source: "census", preset, months: tradeMonths }
        : { source: "census", variable, year };
  const main = useFunction<GovData>({ code, params });
  const payload = main.data?.data;
  const isOk = main.state === "ok" && payload?.status === "ok";
  const isTrade = preset === "trade";
  const states = useMemo(() => (isTrade ? [] : payload?.states ?? []), [payload, isTrade]);
  const tradeRows = useMemo<GovTradeRow[]>(
    () => (isTrade ? ((payload?.rows ?? []) as unknown as GovTradeRow[]) : []),
    [payload, isTrade],
  );
  const hasData = isTrade ? tradeRows.length > 0 : states.length > 0;

  const chart = useMemo(() => {
    const ranked = states.filter((s) => s.value !== null).slice(0, CHART_STATES);
    const series: BarSeries[] = [
      {
        id: "acs",
        label: payload?.variable_label ?? "Estimate",
        values: ranked.map((s) => s.value),
      },
    ];
    return { categories: ranked.map((s) => s.name ?? s.fips ?? "—"), series };
  }, [states, payload]);

  const tradeSeries = useMemo<TsSeries[]>(() => {
    const points = (key: "exports" | "imports") =>
      tradeRows
        .map((r) => ({ t: Date.parse(`${r.period}-01T00:00:00Z`), v: r[key] }))
        .filter((p) => Number.isFinite(p.t));
    return [
      { id: "exports", label: "Exports", points: points("exports") },
      { id: "imports", label: "Imports", points: points("imports") },
    ];
  }, [tradeRows]);

  const stateColumns = useMemo<DataGridColumn<GovState>[]>(
    () => [
      {
        key: "name",
        header: "State",
        width: 240,
        render: (s) => <span>{s.name ?? "—"}</span>,
      },
      {
        key: "fips",
        header: "FIPS",
        width: 80,
        render: (s) => <span className="u-text-mute">{s.fips ?? "—"}</span>,
      },
      {
        key: "value",
        header: payload?.unit ? `Value (${payload.unit})` : "Value",
        numeric: true,
        width: 170,
        render: (s) => (
          <span style={numericStyle}>
            {s.value === null
              ? "—"
              : s.value.toLocaleString("en-US", { maximumFractionDigits: 0 })}
          </span>
        ),
      },
    ],
    [payload],
  );

  const tradeColumns = useMemo<DataGridColumn<GovTradeRow>[]>(() => {
    const money = (v: number | null) => (v === null ? "—" : formatCompact(v));
    return [
      {
        key: "period",
        header: "Month",
        width: 120,
        render: (r) => <span style={numericStyle}>{r.period}</span>,
      },
      {
        key: "exports",
        header: "Exports (USD)",
        numeric: true,
        width: 160,
        render: (r) => <span style={numericStyle}>{money(r.exports)}</span>,
      },
      {
        key: "imports",
        header: "Imports (USD)",
        numeric: true,
        width: 160,
        render: (r) => <span style={numericStyle}>{money(r.imports)}</span>,
      },
      {
        key: "balance",
        header: "Balance (USD)",
        numeric: true,
        width: 160,
        render: (r) => <span style={numericStyle}>{money(r.balance)}</span>,
      },
    ];
  }, []);

  const yearOptions = preset === "business" ? CBP_YEARS : CENSUS_YEARS;
  const yearValue = preset === "business" ? cbpYear : year;
  const onYear = (next: number) => (preset === "business" ? setCbpYear(next) : setYear(next));

  const trailing = (
    <>
      <SegmentedControl
        label="DATASET"
        value={preset}
        options={CENSUS_PRESET_OPTIONS}
        onChange={setPreset}
      />
      {preset === "acs" ? (
        <SegmentedControl
          label="VARIABLE"
          value={variable}
          options={CENSUS_VARIABLE_OPTIONS}
          onChange={setVariable}
        />
      ) : null}
      {preset === "business" ? (
        <>
          <label className="u-inline-form">
            <span className="u-text-mute">SECTOR</span>
            <select
              className="input"
              aria-label="NAICS sector"
              value={naics}
              onChange={(e) => setNaics(e.target.value as CensusNaicsId)}
            >
              {CBP_NAICS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <SegmentedControl
            label="METRIC"
            value={metric}
            options={CBP_METRIC_OPTIONS}
            onChange={setMetric}
          />
        </>
      ) : null}
      {preset === "trade" ? (
        <label className="u-inline-form">
          <span className="u-text-mute">MONTHS</span>
          <select
            className="input"
            aria-label="Trade window months"
            value={tradeMonths}
            onChange={(e) => setTradeMonths(Number(e.target.value))}
          >
            {TRADE_MONTHS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <label className="u-inline-form">
          <span className="u-text-mute">{preset === "business" ? "YEAR" : "VINTAGE"}</span>
          <select
            className="input"
            aria-label={preset === "business" ? "County Business Patterns year" : "ACS 5-year vintage"}
            value={yearValue}
            onChange={(e) => onYear(Number(e.target.value))}
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );

  const subtitle = isTrade
    ? `US trade, USD, monthly · ${payload?.source ?? "US Census"}`
    : `${payload?.variable_label ?? (preset === "business" ? "County Business Patterns" : "ACS 5-year estimates")} · ${payload?.source ?? "US Census"}`;

  return (
    <GovFrame
      code={code}
      source={source}
      onSource={onSource}
      subtitle={subtitle}
      trailing={trailing}
      footer={footerFor(payload?.source, payload?.as_of, payload?.fetched_at)}
    >
      <PaneState
        state={main.state}
        error={main.error}
        empty={!isOk || !hasData}
        emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? (isTrade ? "No trade values" : "No state values")}
        emptyBody={
          payload?.reason ??
          (isTrade
            ? "The Census trade API returned no monthly values for this window."
            : "The Census API returned no state rows for this variable.")
        }
        emptyIcon="⌂"
        onRetry={main.refetch}
      >
        {isTrade ? (
          <div className="u-grid-gap-14">
            <p className="u-text-mute" style={noteStyle} role="note">
              Monthly all-country totals, not seasonally adjusted. Balance is exports minus imports; a
              month with a missing side shows a dash.
              {payload?.partial_reason ? ` ${payload.partial_reason}.` : ""}
            </p>
            <TimeSeriesChart
              series={tradeSeries}
              height={260}
              title="US exports and imports (USD billions)"
              valueFormat={{ multiplier: 1e-9, decimals: 1, suffix: " B" }}
              source={payload?.source ?? null}
              asOf={payload?.as_of ?? null}
              exportName={`gov-census-trade-${payload?.window?.end ?? "latest"}`}
              hideValueModes
              emptyText="No monthly values"
            />
            <DataGrid<GovTradeRow>
              columns={tradeColumns}
              rows={tradeRows}
              rowKey={(r) => r.period}
              ariaLabel="US trade by month"
              density="compact"
            />
          </div>
        ) : (
          <div className="u-grid-gap-14">
            {payload?.key_note ? (
              <p className="u-text-mute" style={noteStyle} role="note">
                {payload.key_note}. Suppressed cells show a dash.
              </p>
            ) : null}
            <BarChart
              categories={chart.categories}
              series={chart.series}
              orientation="horizontal"
              valueFormat={{ decimals: 0 }}
              height={Math.max(180, chart.categories.length * 22 + 40)}
              title={`Top ${chart.categories.length} states`}
              source={payload?.source ?? null}
              asOf={payload?.as_of ?? null}
              exportName={`gov-census-${preset}-${preset === "business" ? `${naics}-${metric}-${cbpYear}` : `${variable}-${year}`}`}
            />
            <DataGrid<GovState>
              columns={stateColumns}
              rows={states}
              rowKey={(s, i) => s.fips ?? i}
              ariaLabel="Census state values"
              density="compact"
            />
          </div>
        )}
      </PaneState>
    </GovFrame>
  );
}

/* ── Congress.gov ────────────────────────────────────────────────────── */

function CongressView({
  code,
  source,
  onSource,
}: Omit<FrameProps, "subtitle" | "trailing" | "footer" | "children">) {
  const main = useFunction<GovData>({ code, params: { source: "congress", limit: 20 } });
  const payload = main.data?.data;
  const isOk = main.state === "ok" && payload?.status === "ok";
  const bills = useMemo(() => payload?.bills ?? [], [payload]);
  const summary = payload?.type_summary ?? [];

  const columns = useMemo<DataGridColumn<GovBill>[]>(
    () => [
      {
        key: "bill",
        header: "Bill",
        width: 130,
        render: (b) => {
          const label = `${b.type ?? "?"} ${b.number ?? "—"}`;
          return b.url ? (
            <a href={b.url} target="_blank" rel="noopener noreferrer">
              {label}
            </a>
          ) : (
            <span>{label}</span>
          );
        },
      },
      { key: "title", header: "Title", render: (b) => <span>{b.title ?? "—"}</span> },
      {
        key: "latest",
        header: "Latest action",
        width: 260,
        render: (b) => (
          <span className="u-text-mute">
            <span style={numericStyle}>{dayPart(b.latest_action_date)}</span>{" "}
            {b.latest_action ?? ""}
          </span>
        ),
      },
    ],
    [],
  );

  const summarySeries: BarSeries[] = [
    { id: "count", label: "Bills", values: summary.map((s) => s.count) },
  ];

  const keyMissing = payload?.status === "needs_key";
  return (
    <GovFrame
      code={code}
      source={source}
      onSource={onSource}
      subtitle="Congress.gov bills · requires a free API key"
      trailing={
        <Pill tone={isOk ? "positive" : "warn"} variant="soft">
          {isOk ? "key set" : keyMissing ? "key missing" : "no key data"}
        </Pill>
      }
      footer={footerFor(payload?.source, payload?.as_of, payload?.fetched_at)}
    >
      <PaneState
        state={main.state}
        error={main.error}
        empty={!isOk || bills.length === 0}
        emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? "No bills"}
        emptyBody={payload?.reason ?? "Congress.gov returned no bills."}
        emptyIcon="§"
        onRetry={main.refetch}
      >
        <div className="u-grid-gap-14">
          <p className="u-text-mute" style={noteStyle} role="note">
            {payload?.total_count != null
              ? `Showing ${bills.length} of ${payload.total_count.toLocaleString("en-US")} bills, most recently updated first.`
              : `Showing ${bills.length} bills, most recently updated first.`}
          </p>
          {summary.length > 0 ? (
            <BarChart
              categories={summary.map((s) => s.type)}
              series={summarySeries}
              orientation="horizontal"
              valueFormat={{ decimals: 0 }}
              height={Math.max(140, summary.length * 24 + 40)}
              title="Bills by type"
              source={payload?.source ?? null}
              asOf={payload?.as_of ?? null}
              exportName="gov-congress-types"
            />
          ) : null}
          <DataGrid<GovBill>
            columns={columns}
            rows={bills}
            rowKey={(b, i) => `${b.type ?? ""}-${b.number ?? ""}-${b.congress ?? ""}-${i}`}
            ariaLabel="Congress bills"
            density="compact"
          />
        </div>
      </PaneState>
    </GovFrame>
  );
}

/* ── styles ─────────────────────────────────────────────────────────── */

const numericStyle = { fontVariantNumeric: "tabular-nums", textAlign: "right" } as const;
const noteStyle = { margin: 0, fontSize: 12, lineHeight: 1.5 } as const;
const listStyle = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "grid",
  gap: 6,
} as const;
const resourceRowStyle = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) auto auto",
  gap: 12,
  alignItems: "center",
  fontSize: 13,
} as const;
