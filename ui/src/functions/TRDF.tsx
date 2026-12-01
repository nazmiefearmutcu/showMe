/**
 * TRDF — Trade Flows (UN Comtrade public preview, keyless).
 *
 * One reporter country and year. Three views behind Tabs:
 *  - Flows: chord diagram of the reporter and its top partners (exports and
 *    imports as ribbons). Clicking a partner node selects that partner in the
 *    table.
 *  - Partners: ranked partner table in US$ millions with share and year-on-year
 *    change, CSV export with provenance lines.
 *  - Commodities: the reporter's World trade by HS 2-digit chapter.
 *
 * Gaps are shown as an em dash, never as zero. Every answer names its source
 * and data year; a rate-limited, unreachable or empty provider shows the reason
 * the backend returned instead of stand-in numbers.
 */
import { useCallback, useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  DataGrid,
  type DataGridColumn,
  type GridCsvColumn,
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  StatusSection,
  Tabs,
} from "@/design-system";
import {
  BarChart,
  ChordDiagram,
  fileSlug,
  formatCompact,
  formatPct,
  type BarSeries,
} from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { CountryPicker } from "@/design-system";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

export type TrdfFlow = "both" | "exports" | "imports";

export interface TrdfPartner {
  partner_code: number;
  partner?: string | null;
  iso3?: string | null;
  exports_usd?: number | null;
  imports_usd?: number | null;
  total_usd?: number | null;
  balance_usd?: number | null;
  share?: number | null;
  yoy?: number | null;
  prior_total_usd?: number | null;
  /** WITS MFN simple-average tariff (percent) for this partner; null when unknown. */
  tariff_pct?: number | null;
}

export interface TrdfWits {
  status: "ok" | "no_data" | "provider_unavailable" | "unavailable" | "not_requested";
  reason?: string | null;
  source?: string | null;
  indicator_name?: string | null;
  rows?: { partner_iso3: string; tariff_pct: number | null }[];
}

export interface TrdfCommodity {
  code: string;
  name?: string | null;
  exports_usd?: number | null;
  imports_usd?: number | null;
  total_usd?: number | null;
}

export interface TrdfTotals {
  exports_usd?: number | null;
  imports_usd?: number | null;
  total_usd?: number | null;
  balance_usd?: number | null;
  prior_total_usd?: number | null;
}

export interface TrdfPayload {
  status?: "ok" | "no_data" | "provider_unavailable" | "input_error";
  reason?: string | null;
  source?: string;
  as_of?: string | null;
  fetched_at?: string | null;
  reporter?: { code: number; iso3?: string | null; name?: string | null } | null;
  year?: number | null;
  prior_year?: number | null;
  flow?: TrdfFlow;
  commodity?: string | null;
  commodity_name?: string | null;
  top_n?: number;
  partner_count?: number;
  partners?: TrdfPartner[];
  totals?: TrdfTotals | null;
  commodities?: TrdfCommodity[];
  commodity_status?: "ok" | "no_data" | "unavailable";
  yoy_status?: "ok" | "unavailable";
  cached?: boolean;
  wits?: TrdfWits | null;
}

type View = "flows" | "partners" | "commodities";

const FLOW_OPTIONS = [
  { value: "both", label: "Both" },
  { value: "exports", label: "Exports" },
  { value: "imports", label: "Imports" },
] as const;
const FLOW_IDS = FLOW_OPTIONS.map((o) => o.value) as TrdfFlow[];
/** Backend ceiling for "All": every partner the preview reports for the year. */
const ALL_PARTNERS_TOP_N = 300;
const TOP_OPTIONS: { value: number; label: string }[] = [
  { value: 10, label: "10" },
  { value: 15, label: "15" },
  { value: 25, label: "25" },
  { value: 50, label: "50" },
  { value: ALL_PARTNERS_TOP_N, label: "All" },
];
type OrderKey = "partner" | "exports" | "imports" | "total" | "balance" | "share" | "yoy";
/** Partner table ordering. Each option is also a sortable column header. */
const ORDER_OPTIONS: { value: OrderKey; label: string; defaultDir: "ascending" | "descending" }[] = [
  { value: "total", label: "Total", defaultDir: "descending" },
  { value: "exports", label: "Exports", defaultDir: "descending" },
  { value: "imports", label: "Imports", defaultDir: "descending" },
  { value: "balance", label: "Balance", defaultDir: "descending" },
  { value: "share", label: "Share", defaultDir: "descending" },
  { value: "yoy", label: "Change vs prior year", defaultDir: "descending" },
  { value: "partner", label: "Partner name", defaultDir: "ascending" },
];
const ORDER_IDS = ORDER_OPTIONS.map((o) => o.value);
/** Partners drawn on the chord; the rest stay in the table. */
const CHORD_PARTNERS = 12;
/** Commodity chapters drawn as bars; the full list stays in the CSV. */
const BAR_CHAPTERS = 15;
const REPORTER_STORAGE_KEY = "showme.trdf.reporter";
const DEFAULT_REPORTER = "USA";
const MILLION = 1_000_000;
const DASH = "—";

/* ── pure helpers (exported for tests) ──────────────────────────────── */

/** US$ value to millions with one decimal, or an em dash for a gap. */
export function usdMillions(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return DASH;
  return (value / MILLION).toLocaleString("en-US", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

/** Backend fetch time as a UTC stamp, or null when missing or unparsable. */
export function fetchedAtLabel(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Ratio (0.1 = 10%) as a signed percentage, or an em dash for a gap. */
export function ratioPct(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return DASH;
  return formatPct(value, 1, true);
}

export function partnerLabel(row: TrdfPartner): string {
  return row.partner?.trim() || `Code ${row.partner_code}`;
}

export interface ChordModel {
  labels: string[];
  /** Partner code for each label index, null for the reporter (index 0). */
  codes: (number | null)[];
  matrix: (number | null)[][];
}

/**
 * Reporter at index 0, then the top partners. matrix[0][j] is the reporter's
 * exports to partner j and matrix[j][0] its imports from partner j. Partner to
 * partner flows are not in the data, so they stay null.
 */
export function buildChordModel(
  reporterLabel: string,
  partners: TrdfPartner[],
  flow: TrdfFlow,
  limit: number = CHORD_PARTNERS,
): ChordModel {
  const shown = partners.slice(0, limit);
  const n = shown.length + 1;
  const labels = [reporterLabel, ...shown.map(partnerLabel)];
  const codes: (number | null)[] = [null, ...shown.map((p) => p.partner_code)];
  const matrix: (number | null)[][] = Array.from({ length: n }, () =>
    Array<number | null>(n).fill(null),
  );
  shown.forEach((p, idx) => {
    const j = idx + 1;
    matrix[0][j] = flow === "imports" ? null : (p.exports_usd ?? null);
    matrix[j][0] = flow === "exports" ? null : (p.imports_usd ?? null);
  });
  return { labels, codes, matrix };
}

/**
 * Which way the reporter's trade with one partner leans, from the two reported directions:
 * "exports" when exports are above imports, "imports" when imports are above exports, "balanced" when
 * equal, and null when either direction is missing (a gap, never a guessed sign). The chord ribbon for
 * the reporter-to-partner pair takes its colour from this tone (--positive / --negative).
 */
export type BalanceTone = "exports" | "imports" | "balanced";

export function balanceTone(
  row: Pick<TrdfPartner, "exports_usd" | "imports_usd">,
): BalanceTone | null {
  const exports = row.exports_usd;
  const imports = row.imports_usd;
  if (exports == null || imports == null || !Number.isFinite(exports) || !Number.isFinite(imports)) {
    return null;
  }
  if (exports > imports) return "exports";
  if (imports > exports) return "imports";
  return "balanced";
}

/**
 * Ribbon colour for the chord ribbon between groups `from` and `to`. Index 0 is the reporter and `codes`
 * maps each index to its partner code; only a reporter-partner ribbon (either direction) takes that partner's
 * balance colour, and a partner-to-partner ribbon (never reported) keeps the default.
 */
export function chordPairRibbonColor(
  codes: readonly (number | null)[],
  partners: readonly TrdfPartner[],
  from: number,
  to: number,
): string | null {
  const index = from === 0 ? to : to === 0 ? from : -1;
  if (index <= 0) return null;
  const row = partners.find((p) => p.partner_code === codes[index]);
  return row ? balanceRibbonColor(row) : null;
}

/**
 * Ribbon colour for one partner row: the theme's positive token where the reporter exports more, the negative
 * token where it imports more, and null (the default series colour) when balanced or a side is missing.
 */
export function balanceRibbonColor(row: Pick<TrdfPartner, "exports_usd" | "imports_usd">): string | null {
  const tone = balanceTone(row);
  if (tone === "exports") return "var(--positive)";
  if (tone === "imports") return "var(--negative)";
  return null;
}

/** The value a partner row is ordered by; null sorts last whichever way the order runs. */
export function orderValue(
  row: TrdfPartner,
  key: OrderKey,
  absoluteBalance: boolean,
): number | string | null {
  switch (key) {
    case "partner":
      return partnerLabel(row).toLocaleLowerCase("en-US");
    case "exports":
      return row.exports_usd ?? null;
    case "imports":
      return row.imports_usd ?? null;
    case "total":
      return row.total_usd ?? null;
    case "balance":
      if (row.balance_usd == null) return null;
      return absoluteBalance ? Math.abs(row.balance_usd) : row.balance_usd;
    case "share":
      return row.share ?? null;
    case "yoy":
      return row.yoy ?? null;
  }
}

/** Stable ordering of partner rows; gaps stay last in both directions. */
export function orderPartners(
  rows: TrdfPartner[],
  key: OrderKey,
  dir: "ascending" | "descending",
  absoluteBalance: boolean,
): TrdfPartner[] {
  const sign = dir === "ascending" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, value: orderValue(row, key, absoluteBalance) }))
    .sort((a, b) => {
      if (a.value == null || b.value == null) {
        if (a.value == null && b.value == null) return a.index - b.index;
        return a.value == null ? 1 : -1;
      }
      const cmp =
        typeof a.value === "string" && typeof b.value === "string"
          ? a.value.localeCompare(b.value, "en-US")
          : Number(a.value) - Number(b.value);
      return cmp * sign || a.index - b.index;
    })
    .map((entry) => entry.row);
}

function csvNumber(value: number | null | undefined): number | string {
  return value == null || !Number.isFinite(value) ? "" : value;
}

/** Partner-table CSV columns, in the order of the export header. Raw USD values, gaps as empty cells. */
export const TRDF_CSV_COLUMNS: GridCsvColumn<TrdfPartner>[] = [
  { key: "partner_code", header: "partner_code" },
  { key: "partner", header: "partner", value: (p) => p.partner ?? "" },
  { key: "iso3", header: "iso3", value: (p) => p.iso3 ?? "" },
  { key: "exports_usd", header: "exports_usd", value: (p) => csvNumber(p.exports_usd) },
  { key: "imports_usd", header: "imports_usd", value: (p) => csvNumber(p.imports_usd) },
  { key: "total_usd", header: "total_usd", value: (p) => csvNumber(p.total_usd) },
  { key: "balance_usd", header: "balance_usd", value: (p) => csvNumber(p.balance_usd) },
  { key: "share", header: "share", value: (p) => csvNumber(p.share) },
  { key: "yoy", header: "yoy", value: (p) => csvNumber(p.yoy) },
  { key: "prior_total_usd", header: "prior_total_usd", value: (p) => csvNumber(p.prior_total_usd) },
];

export interface TrdfCsvProvenance {
  source: string;
  asOf: string | null;
  note: string;
  exportedAt?: Date;
}

/**
 * CSV of the partner rows, in the order given (the grid order). Provenance lines start with "#"
 * and name the source, data year, units and export time; the table itself is built by buildGridCsv.
 */
export function buildTrdfPartnerCsv(rows: TrdfPartner[], provenance: TrdfCsvProvenance): string {
  const exportedAt = provenance.exportedAt ?? new Date();
  const lines = [
    "# source: " + provenance.source,
    provenance.asOf ? "# as_of: " + provenance.asOf : null,
    "# note: " + provenance.note,
    "# exported: " + exportedAt.toISOString(),
  ].filter((line): line is string => line !== null);
  return lines.join("\n") + "\n" + buildGridCsv(TRDF_CSV_COLUMNS, rows) + "\n";
}

/* ── local storage (best effort; a blocked store falls back to defaults) ── */

function readStoredReporter(): string {
  try {
    const raw =
      typeof localStorage === "undefined"
        ? null
        : localStorage.getItem(REPORTER_STORAGE_KEY);
    return raw && /^[A-Za-z]{3}$|^\d{1,3}$/.test(raw)
      ? raw.toUpperCase()
      : DEFAULT_REPORTER;
  } catch {
    return DEFAULT_REPORTER;
  }
}

function storeReporter(value: string): void {
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(REPORTER_STORAGE_KEY, value);
  } catch {
    /* private window or blocked storage: the choice simply is not remembered */
  }
}

/* ── pane ───────────────────────────────────────────────────────────── */

const VIEW_TABS: { id: View; label: string }[] = [
  { id: "flows", label: "Flows" },
  { id: "partners", label: "Partners" },
  { id: "commodities", label: "Commodities" },
];

const STATUS_TITLE: Record<string, string> = {
  provider_unavailable: "UN Comtrade is unavailable",
  no_data: "No trade rows for this selection",
  input_error: "Check the inputs",
};

/** WITS partner tariffs beside the chord: the ranked partners with their MFN tariff, or why none. */
export function WitsTariffPanel({
  wits,
  partners,
  year,
  reporterLabel,
  selectedCode,
  onSelectPartner,
}: {
  wits: TrdfWits | null;
  partners: TrdfPartner[];
  year: number | null | undefined;
  reporterLabel: string;
  selectedCode: number | null;
  onSelectPartner: (code: number) => void;
}) {
  const status = wits?.status ?? "not_requested";
  const columns = useMemo<DataGridColumn<TrdfPartner>[]>(
    () => [
      {
        key: "partner",
        header: "Partner",
        width: "46%",
        sortable: true,
        sortValue: (r) => partnerLabel(r),
        render: (r) => partnerLabel(r),
      },
      {
        key: "tariff",
        header: "MFN tariff",
        width: "28%",
        align: "right",
        sortable: true,
        sortValue: (r) => r.tariff_pct ?? Number.NEGATIVE_INFINITY,
        render: (r) =>
          typeof r.tariff_pct === "number" && Number.isFinite(r.tariff_pct)
            ? <span style={numericStyle}>{`${r.tariff_pct.toFixed(1)}%`}</span>
            : DASH,
      },
      {
        key: "total",
        header: "Total $M",
        width: "26%",
        align: "right",
        sortable: true,
        sortValue: (r) => r.total_usd ?? Number.NEGATIVE_INFINITY,
        render: (r) => <span style={numericStyle}>{usdMillions(r.total_usd)}</span>,
      },
    ],
    [],
  );
  return (
    <div className="u-grid-gap-14" data-testid="trdf-wits">
      <p className="u-text-mute" style={noteStyle} role="status">
        {status === "ok"
          ? `WITS MFN simple-average tariff on ${reporterLabel}'s imports, ${year ?? "—"}. Source: ${wits?.source ?? "World Bank WITS"}. Missing tariffs are dashes.`
          : status === "not_requested"
            ? "Tariff rates were not requested for this view."
            : status === "no_data"
              ? `${wits?.reason ?? "WITS has no tariff rows for these partners."} Trade values are unaffected.`
              : `WITS tariffs unavailable: ${wits?.reason ?? "the provider did not answer"}. Trade values are unaffected.`}
      </p>
      {status === "ok" && partners.length > 0 ? (
        <DataGrid
          columns={columns}
          rows={partners}
          rowKey={(r) => r.partner_code}
          density="compact"
          ariaLabel={`WITS partner tariffs for ${reporterLabel}`}
          defaultSortKey="tariff"
          defaultSortDir="descending"
          onRowClick={(r) => onSelectPartner(r.partner_code)}
          rowClassName={(r) => (r.partner_code === selectedCode ? "is-selected" : undefined)}
        />
      ) : null}
    </div>
  );
}

export function TRDFPane({ code }: FunctionPaneProps) {
  const currentYear = new Date().getFullYear();
  const [reporter, setReporter] = useState<string>(readStoredReporter);
  const [flow, setFlow] = usePersistentOption<TrdfFlow>(
    "showme.trdf.flow",
    FLOW_IDS,
    "both",
  );
  const [yearOverride, setYearOverride] = useState<number | null>(null);
  const [commodity, setCommodity] = useState<string>("TOTAL");
  const [commodityDraft, setCommodityDraft] = useState<string>("TOTAL");
  const [topN, setTopN] = useState<number>(15);
  const [orderBy, setOrderBy] = usePersistentOption<OrderKey>(
    "showme.trdf.order",
    ORDER_IDS,
    "total",
  );
  // A restored order starts in its own natural direction (partner name A to Z, the rest largest first).
  const [orderDir, setOrderDir] = useState<"ascending" | "descending">(
    () => ORDER_OPTIONS.find((o) => o.value === orderBy)?.defaultDir ?? "descending",
  );
  const [absoluteBalance, setAbsoluteBalance] = useState(false);
  const [view, setView] = useState<View>("flows");
  const [selectedCode, setSelectedCode] = useState<number | null>(null);

  const params: Record<string, unknown> = { reporter, flow, commodity, top_n: topN };
  if (yearOverride != null) params.year = yearOverride;

  const { state, data, error, refetch } = useFunction<TrdfPayload>({ code, params });
  const payload: TrdfPayload = data?.data ?? {};
  const status = payload.status ?? "ok";
  const partners = useMemo(() => payload.partners ?? [], [payload.partners]);
  const orderedPartners = useMemo(
    () => orderPartners(partners, orderBy, orderDir, absoluteBalance),
    [partners, orderBy, orderDir, absoluteBalance],
  );
  const isOk = status === "ok" && partners.length > 0;
  const showAll = (payload.top_n ?? topN) >= ALL_PARTNERS_TOP_N;

  const year = payload.year ?? yearOverride ?? currentYear - 2;
  const reporterLabel = payload.reporter?.iso3 ?? payload.reporter?.name ?? reporter;
  const commodityLabel =
    payload.commodity === "TOTAL" || !payload.commodity
      ? "all commodities"
      : `HS ${payload.commodity}${payload.commodity_name ? ` ${payload.commodity_name}` : ""}`;
  const asOfLabel = payload.as_of ? `data year ${payload.as_of}` : "no data year";
  const fetchedLabel = fetchedAtLabel(payload.fetched_at);
  const scopeLabel =
    payload.commodity && payload.commodity !== "TOTAL" ? `HS ${payload.commodity}` : "World";
  const sourceLabel = payload.source ?? "UN Comtrade public preview (keyless)";
  const reporterName = payload.reporter?.name ?? payload.reporter?.iso3 ?? reporter;
  const fileBase = fileSlug(
    "trdf",
    reporterLabel,
    year,
    payload.flow ?? flow,
    payload.commodity ?? commodity,
  );

  const chord = useMemo(
    () => buildChordModel(reporterName, partners, payload.flow ?? flow),
    [reporterName, partners, payload.flow, flow],
  );

  /** Both ribbons of a reporter-partner pair take that partner's balance colour. */
  const chordRibbonColor = useCallback(
    (from: number, to: number) => chordPairRibbonColor(chord.codes, partners, from, to),
    [chord, partners],
  );

  const pillTone = isOk ? (payload.cached ? "muted" : "positive") : "warn";
  const pillText = isOk ? (payload.cached ? "cached" : "live") : status.replace("_", " ");

  const tableColumns = useMemo<DataGridColumn<TrdfPartner>[]>(
    () => [
      {
        key: "partner",
        header: "Partner",
        width: 220,
        sortable: true,
        sortValue: (r) => partnerLabel(r),
        render: (r) => (
          <span>
            <span>{partnerLabel(r)}</span>
            {r.iso3 ? <span className="u-text-mute">{` ${r.iso3}`}</span> : null}
          </span>
        ),
      },
      {
        key: "exports",
        header: "Exports $M",
        numeric: true,
        width: 120,
        sortable: true,
        sortValue: (r) => r.exports_usd ?? null,
        render: (r) => <span style={numericStyle}>{usdMillions(r.exports_usd)}</span>,
      },
      {
        key: "imports",
        header: "Imports $M",
        numeric: true,
        width: 120,
        sortable: true,
        sortValue: (r) => r.imports_usd ?? null,
        render: (r) => <span style={numericStyle}>{usdMillions(r.imports_usd)}</span>,
      },
      {
        key: "total",
        header: "Total $M",
        numeric: true,
        width: 120,
        sortable: true,
        sortValue: (r) => r.total_usd ?? null,
        render: (r) => <span style={numericStyle}>{usdMillions(r.total_usd)}</span>,
      },
      {
        key: "balance",
        header: "Balance $M",
        numeric: true,
        width: 120,
        sortable: true,
        sortValue: (r) => r.balance_usd ?? null,
        render: (r) => (
          <span
            style={{
              ...numericStyle,
              color:
                r.balance_usd == null
                  ? undefined
                  : r.balance_usd >= 0
                    ? "var(--positive)"
                    : "var(--negative)",
            }}
          >
            {usdMillions(r.balance_usd)}
          </span>
        ),
      },
      {
        key: "share",
        header: "Share",
        numeric: true,
        width: 90,
        sortable: true,
        sortValue: (r) => r.share ?? null,
        render: (r) => (
          <span style={numericStyle}>
            {r.share == null ? DASH : formatPct(r.share, 1, false)}
          </span>
        ),
      },
      {
        key: "yoy",
        header: `YoY vs ${payload.prior_year ?? year - 1}`,
        numeric: true,
        width: 120,
        sortable: true,
        sortValue: (r) => r.yoy ?? null,
        render: (r) => <span style={numericStyle}>{ratioPct(r.yoy)}</span>,
      },
    ],
    [payload.prior_year, year],
  );

  function chooseOrder(next: OrderKey) {
    const option = ORDER_OPTIONS.find((o) => o.value === next);
    setOrderBy(next);
    setOrderDir(option?.defaultDir ?? "descending");
  }

  function handleSort(key: string) {
    const next = key as OrderKey;
    if (next === orderBy) {
      setOrderDir((dir) => (dir === "descending" ? "ascending" : "descending"));
    } else {
      chooseOrder(next);
    }
  }

  function exportCsv() {
    // The CSV follows the grid: same order, same rows.
    const csv = buildTrdfPartnerCsv(orderedPartners, {
      source: sourceLabel,
      asOf: payload.as_of ?? null,
      note: "US dollars as reported; empty cells are gaps, not zeros." +
        (fetchedLabel ? " Fetched " + fetchedLabel + "." : ""),
    });
    downloadGridCsv(gridCsvFilename(fileBase), csv);
  }

  const commodityRows = useMemo(
    () => (payload.commodities ?? []).slice(0, BAR_CHAPTERS),
    [payload.commodities],
  );
  const barSeries: BarSeries[] = useMemo(
    () => [
      {
        id: "exports",
        label: "Exports",
        values: commodityRows.map((c) =>
          c.exports_usd == null ? null : c.exports_usd / MILLION,
        ),
      },
      {
        id: "imports",
        label: "Imports",
        values: commodityRows.map((c) =>
          c.imports_usd == null ? null : c.imports_usd / MILLION,
        ),
      },
    ],
    [commodityRows],
  );

  function applyReporter(next: string) {
    const code = next.trim().toUpperCase();
    if (!code || code === reporter) return;
    setReporter(code);
    storeReporter(code);
    setYearOverride(null);
    setSelectedCode(null);
  }

  function submitCommodity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = commodityDraft.trim().toUpperCase() || "TOTAL";
    setCommodity(next);
  }

  function stepYear(delta: number) {
    const next = Math.min(currentYear, Math.max(1988, year + delta));
    setYearOverride(next);
  }

  function selectPartnerFromChord(index: number) {
    const code = chord.codes[index] ?? null;
    setSelectedCode((prev) => (code == null || prev === code ? null : code));
  }

  const selectedPartner = partners.find((p) => p.partner_code === selectedCode) ?? null;

  const totals = payload.totals;
  const views: Record<View, ReactNode> = {
    flows: (
      <div className="u-grid-gap-14" data-testid="trdf-flows">
        <div style={flowsGridStyle}>
          <div className="u-grid-gap-14">
            <ChordDiagram
              labels={chord.labels}
              matrix={chord.matrix}
              focus={0}
              ribbonColor={chordRibbonColor}
              note="Ribbon colour is the reporter's balance with each partner: positive where it exports more, negative where it imports more, neutral when balanced or a side is missing."
              valueFormat={(v) => `$${formatCompact(v)}`}
              onSelect={selectPartnerFromChord}
              title={`${reporterLabel} trade with its top partners`}
              subtitle={`${payload.flow ?? flow} · ${commodityLabel}`}
              height={420}
              source={sourceLabel}
              asOf={asOfLabel}
              exportName={fileBase}
              emptyText="No partner flows to draw for this selection."
              testId="trdf-chord"
            />
            {selectedPartner ? (
              <p role="status" className="u-text-mute" style={noteStyle}>
                Selected {partnerLabel(selectedPartner)}: total{" "}
                {usdMillions(selectedPartner.total_usd)} $M, balance{" "}
                {usdMillions(selectedPartner.balance_usd)} $M. Click the node again to clear.
              </p>
            ) : null}
          </div>
          <WitsTariffPanel
            wits={payload.wits ?? null}
            partners={partners}
            year={year}
            reporterLabel={reporterLabel}
            selectedCode={selectedCode}
            onSelectPartner={(code) =>
              setSelectedCode((prev) => (prev === code ? null : code))
            }
          />
        </div>
      </div>
    ),
    partners: (
      <div className="u-grid-gap-14" data-testid="trdf-partners">
        <div style={summaryStyle} role="group" aria-label="Reporter totals for the selection">
          <span>{scopeLabel} exports {usdMillions(totals?.exports_usd)} $M</span>
          <span>{scopeLabel} imports {usdMillions(totals?.imports_usd)} $M</span>
          <span>Balance {usdMillions(totals?.balance_usd)} $M</span>
          <span>
            {showAll && partners.length >= (payload.partner_count ?? partners.length)
              ? `Showing all ${partners.length} partners`
              : `Showing top ${partners.length} of ${payload.partner_count ?? partners.length} partners`}
          </span>
        </div>
        <DataGrid
          columns={tableColumns}
          rows={orderedPartners}
          rowKey={(r) => r.partner_code}
          density="compact"
          ariaLabel={`Trade partners of ${reporterLabel} in ${year}`}
          sortBy={orderBy}
          sortDir={orderDir}
          onSort={handleSort}
          onRowClick={(r) =>
            setSelectedCode((prev) => (prev === r.partner_code ? null : r.partner_code))
          }
          rowClassName={(r) =>
            r.partner_code === selectedCode ? "is-selected" : undefined
          }
        />
        <p className="u-text-mute" style={noteStyle}>
          Yearly values are US dollars as reported. A dash means the source did not report
          that flow or the prior year. Balance is exports minus imports.
        </p>
      </div>
    ),
    commodities: (
      <div className="u-grid-gap-14" data-testid="trdf-commodities">
        {payload.commodity_status === "ok" && commodityRows.length > 0 ? (
          <BarChart
            categories={commodityRows.map((c) =>
              c.name ? `${c.code} ${c.name}` : `HS ${c.code}`,
            )}
            series={barSeries}
            mode="grouped"
            orientation="horizontal"
            valueFormat={{ decimals: 0, suffix: " $M" }}
            height={Math.max(260, commodityRows.length * 26 + 80)}
            title={`${reporterLabel} trade by HS chapter`}
            subtitle={`Top ${commodityRows.length} chapters by total trade, $M`}
            source={sourceLabel}
            asOf={asOfLabel}
            exportName={`${fileBase}-chapters`}
            emptyText="No chapter values for this year."
            testId="trdf-chapters"
          />
        ) : (
          <p role="status" className="u-text-mute" style={noteStyle}>
            {payload.commodity_status === "unavailable"
              ? "The HS chapter breakdown is unavailable from UN Comtrade right now."
              : "No HS chapter rows were returned for this year."}
          </p>
        )}
      </div>
    ),
  };

  const body = (
    <PaneState
      state={state}
      error={error}
      empty={!isOk}
      emptyTitle={STATUS_TITLE[status] ?? "No trade rows"}
      emptyBody={
        payload.reason ??
        `No partner rows came back for ${reporterLabel} in ${year}. Try another year or reporter.`
      }
      emptyIcon="⇄"
      onRetry={refetch}
    >
      <div className="u-grid-gap-14">
        <Tabs
          items={VIEW_TABS}
          active={view}
          onChange={(id) => setView(id as View)}
          variant="segmented"
          ariaLabel="Trade views"
        />
        {views[view]}
      </div>
    </PaneState>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Trade Flows"
          subtitle={`${reporterName} · ${year} · ${commodityLabel} · ${sourceLabel}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone={pillTone} variant="soft">
                {pillText}
              </Pill>
              <div role="group" aria-label="Reporter" style={inlineFormStyle}>
                <CountryPicker
                  label="REPORTER"
                  value={reporter}
                  onChange={applyReporter}
                />
              </div>
              <div role="group" aria-label="Year" style={inlineFormStyle}>
                <button
                  type="button"
                  className="btn"
                  onClick={() => stepYear(-1)}
                  disabled={year <= 1988}
                  aria-label={`Previous year, ${year - 1}`}
                >
                  ‹
                </button>
                <span style={numericStyle} aria-live="polite">
                  {year}
                </span>
                <button
                  type="button"
                  className="btn"
                  onClick={() => stepYear(1)}
                  disabled={year >= currentYear}
                  aria-label={`Next year, ${year + 1}`}
                >
                  ›
                </button>
              </div>
              <SegmentedControl
                label="FLOW"
                value={flow}
                options={FLOW_OPTIONS}
                onChange={setFlow}
              />
              <form
                onSubmit={submitCommodity}
                aria-label="Commodity"
                style={inlineFormStyle}
              >
                <label htmlFor="trdf-commodity" style={labelStyle}>
                  HS
                </label>
                <input
                  id="trdf-commodity"
                  className="input"
                  value={commodityDraft}
                  onChange={(e) => setCommodityDraft(e.target.value)}
                  maxLength={6}
                  size={6}
                  aria-describedby="trdf-commodity-hint"
                />
                <span id="trdf-commodity-hint" className="u-text-mute" style={hintStyle}>
                  TOTAL or 2-digit
                </span>
                <button type="submit" className="btn">
                  Apply
                </button>
              </form>
              <label style={labelStyle}>
                <span>ORDER</span>
                <select
                  className="input"
                  value={orderBy}
                  onChange={(e) => chooseOrder(e.target.value as OrderKey)}
                  aria-label="Order partners by"
                >
                  {ORDER_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <label
                style={labelStyle}
                title="Rank by the size of the balance, ignoring its sign"
              >
                <input
                  type="checkbox"
                  checked={absoluteBalance}
                  disabled={orderBy !== "balance"}
                  onChange={(e) => setAbsoluteBalance(e.target.checked)}
                />
                <span>Balance by size</span>
              </label>
              <label style={labelStyle}>
                <span>TOP</span>
                <select
                  className="input"
                  value={topN}
                  onChange={(e) => setTopN(Number(e.target.value))}
                  aria-label="Number of partners"
                >
                  {TOP_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="btn"
                onClick={exportCsv}
                disabled={!isOk}
                title="Download partner table as CSV"
                aria-label={`Download ${partners.length} partners as CSV`}
              >
                CSV
              </button>
              <LoadStatePill state={state} status={isOk ? "ok" : status} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          {payload.yoy_status === "unavailable" && isOk ? (
            <p role="note" className="u-text-mute" style={noteStyle}>
              Year-on-year change is unavailable for {payload.prior_year ?? year - 1}; those
              cells show a dash.
            </p>
          ) : null}
          {body}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="source" value={sourceLabel} tone="accent" />
          <StatusSection label="data" value={asOfLabel} tone="accent" />
          <StatusSection label="flow" value={payload.flow ?? flow} tone="accent" />
          {fetchedLabel ? (
            <StatusSection label="fetched" value={fetchedLabel} tone="accent" />
          ) : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── styles ─────────────────────────────────────────────────────────── */

const numericStyle = { fontVariantNumeric: "tabular-nums", textAlign: "right" } as const;
const noteStyle = { margin: 0, fontSize: 12, lineHeight: 1.5 } as const;
const flowsGridStyle = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 320px), 1fr))",
  gap: 14,
  alignItems: "start",
} as const;
const summaryStyle = {
  display: "flex",
  flexWrap: "wrap",
  gap: "6px 18px",
  fontSize: 12,
  fontVariantNumeric: "tabular-nums",
} as const;
const inlineFormStyle = { display: "inline-flex", alignItems: "center", gap: 6 } as const;
const labelStyle = {
  fontSize: 11,
  letterSpacing: "0.04em",
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
} as const;
const hintStyle = { fontSize: 11 } as const;
