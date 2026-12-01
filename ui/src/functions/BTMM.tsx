/**
 * BTMM — central-bank policy-rate monitor.
 *
 * Dedicated native pane for the BIS CBPOL-backed policy-rate matrix. KPI
 * ribbon for hike/cut/hold tally, full-width policy-rate history chart,
 * sparkline column, sectioned filter strip, hover-lift rows.
 */
import { foldSearchText } from "@/lib/search-fold";
import { useMemo, type CSSProperties, type ReactNode } from "react";
import {
  DataGrid,
  type DataGridColumn,
  DeltaChip,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  ResizableChartFrame,
  Skeleton,
  Sparkline,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { isText, usePaneState } from "@/lib/workspace";
import { useUtcStamp } from "@/lib/useUtcStamp";
import { openFunctionTarget } from "@/lib/palette-actions";
import { queueExplorerSeries } from "@/lib/explorer-handoff";
import { maxOf, minOf } from "@/lib/maxOf";
import { formatPercent, formatNumber, formatMissing } from "@/lib/format";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import type { ObsPoint } from "./ECST-model";
import {
  ExportButtons,
  LatestChangeCards,
  OfflineBanner,
  ProvenanceLine,
  isCachedPayload,
  useLastGood,
  withCellSource,
} from "./macro-panel-kit";
import type { GridCsvColumn } from "@/design-system/grid-csv";

interface BTMMRow {
  country_code?: string;
  bis_ref_area?: string;
  country?: string;
  central_bank?: string;
  currency?: string;
  region?: string;
  policy_rate?: number;
  as_of?: string;
  freshness?: "fresh" | "stale" | "undated" | string;
  previous_rate?: number | null;
  previous_date?: string | null;
  change_bp?: number | null;
  last_move?: "hike" | "cut" | "hold" | string;
  trend_3m_bp?: number | null;
  history?: Array<{ date?: string; policy_rate?: number; country_code?: string }>;
  source?: string;
}

interface BTMMSummary {
  rows?: number;
  universe?: number;
  average_policy_rate?: number | null;
  max_policy_rate?: number | null;
  min_policy_rate?: number | null;
  hikes?: number;
  cuts?: number;
  holds?: number;
  largest_last_move?: BTMMRow | null;
  range_basis?: string;
  range_is_stale?: boolean;
}

interface BTMMPayload {
  country?: string;
  region?: string;
  rows: BTMMRow[];
  summary?: BTMMSummary;
  as_of?: string;
  stale_seconds?: number | null;
}

const COUNTRIES = [
  { value: "ALL", label: "All" },
  { value: "US", label: "US" },
  { value: "EU", label: "EU" },
  { value: "GB", label: "UK" },
  { value: "JP", label: "JP" },
  { value: "TR", label: "TR" },
] as const;
type CountryId = (typeof COUNTRIES)[number]["value"];
const COUNTRY_IDS = COUNTRIES.map((c) => c.value) as CountryId[];

const REGIONS = [
  { value: "all", label: "All" },
  { value: "g10", label: "G10" },
  { value: "em", label: "EM" },
  { value: "americas", label: "Americas" },
  { value: "europe", label: "Europe" },
  { value: "asia_pacific", label: "APAC" },
  { value: "mea", label: "MEA" },
] as const;
type RegionId = (typeof REGIONS)[number]["value"];
const REGION_IDS = REGIONS.map((r) => r.value) as RegionId[];

/**
 * Currency picker: each currency maps to its central bank's row in the BIS CBPOL
 * matrix (the BIS `country_code`). Each currency with a keyless FRED series also
 * names it for the Data Explorer hand-off: USD the Fed effective funds rate (DFF,
 * which ECST plots), GBP the SONIA overnight rate (tracks the Bank Rate, not the
 * Bank Rate itself), JPY and TRY the OECD/IMF central-bank rates on FRED. EUR opens
 * ECBS instead.
 */
const CURRENCIES = [
  { value: "all", label: "All" },
  { value: "USD", label: "USD" },
  { value: "EUR", label: "EUR" },
  { value: "GBP", label: "GBP" },
  { value: "JPY", label: "JPY" },
  { value: "TRY", label: "TRY" },
] as const;
type CurrencyId = (typeof CURRENCIES)[number]["value"];
const CURRENCY_IDS = CURRENCIES.map((c) => c.value) as CurrencyId[];
/** A keyless FRED series the Data Explorer can plot for a currency's central bank. */
interface CentralBankSeries {
  seriesId: string;
  label: string;
  unit: string;
  /** Where else the series is shown, if anywhere (for the strip text). */
  plottedIn?: string;
}
const CURRENCY_CENTRAL_BANK: Record<
  Exclude<CurrencyId, "all">,
  { countryCode: string; explorerSeries?: CentralBankSeries }
> = {
  USD: {
    countryCode: "US",
    explorerSeries: {
      seriesId: "DFF",
      label: "Effective federal funds rate",
      unit: "%",
      plottedIn: "ECST",
    },
  },
  EUR: { countryCode: "EU" },
  GBP: {
    countryCode: "GB",
    explorerSeries: {
      seriesId: "IUDSOIA",
      label: "SONIA overnight rate (tracks the Bank Rate)",
      unit: "%",
    },
  },
  JPY: {
    countryCode: "JP",
    explorerSeries: {
      seriesId: "IRSTCB01JPM156N",
      label: "Bank of Japan policy rate (OECD via FRED, monthly)",
      unit: "%",
    },
  },
  TRY: {
    countryCode: "TR",
    explorerSeries: {
      seriesId: "INTDSRTRM193N",
      label: "Turkey central bank discount rate (IMF via FRED, monthly)",
      unit: "%",
    },
  },
};
// WIRP (FedWatch meeting probabilities) covers the Federal Reserve only.
const WIRP_CURRENCY: CurrencyId = "USD";
// The euro area's central bank opens the ECB Data Portal pane (ECBS) for its policy rates.
const ECB_CURRENCY: CurrencyId = "EUR";

const COLS: DataGridColumn<BTMMRow>[] = withCellSource<BTMMRow>([
  {
    key: "country",
    header: "Country",
    width: 168,
    render: (row) => (
      <span style={countryCellStyle}>
        <span style={countryCodeStyle}>{row.country_code ?? "—"}</span>
        <span style={countryNameStyle}>
          {row.country ?? row.bis_ref_area ?? "—"}
        </span>
      </span>
    ),
  },
  {
    key: "central_bank",
    header: "Central bank",
    width: 220,
    render: (row) => (
      <span className="u-text-secondary">
        {row.central_bank ?? "—"}
      </span>
    ),
  },
  {
    key: "currency",
    header: "Ccy",
    width: 64,
    render: (row) =>
      row.currency ? (
        <Pill tone="muted" variant="soft" withDot={false}>
          {row.currency}
        </Pill>
      ) : (
        "—"
      ),
  },
  {
    key: "policy_rate",
    header: "Rate",
    numeric: true,
    width: 96,
    render: (row) => (
      <span className="terminal-grid-numeric" style={primaryNumStyle}>
        {fmtPct(row.policy_rate)}
      </span>
    ),
  },
  {
    key: "trend",
    // P2.6: clarify the ambiguous "12m" header for hover/AT.
    header: (
      <span title="12-month policy-rate trend (real history only)">12m</span>
    ),
    width: 84,
    render: (row) => {
      const series = realTrendSeries(row);
      // P1.1: no fabricated trend. With < 4 real observations show a muted
      // em-dash placeholder (data-synthetic) instead of a procedural line.
      if (series.length < 4) {
        return (
          <span
            className="btmm-spark btmm-spark--empty"
            data-synthetic="true"
            aria-label="insufficient history for a trend"
            title="Insufficient history — no trend available"
          >
            {formatMissing}
          </span>
        );
      }
      // Fixed-income convention is inverted vs equities: a rate CUT (negative
      // bp) is "easing"/bullish → green/positive; a HIKE (positive bp) is
      // tightening → red/negative. A 0-bp / null "hold" carries no direction,
      // so it is NEUTRAL (gray) — consistent with bpDirection(0) → "flat".
      const bpVal = row.trend_3m_bp ?? row.change_bp ?? null;
      const dir: "negative" | "positive" | "neutral" =
        bpVal == null || bpVal === 0 ? "neutral" : bpVal > 0 ? "negative" : "positive";
      return (
        <span className="btmm-spark" data-synthetic="false">
          <Sparkline
            values={series}
            width={64}
            height={18}
            tone={dir}
            ariaLabel={`${row.country_code ?? "policy rate"} 12-month trend`}
          />
        </span>
      );
    },
  },
  {
    key: "change_bp",
    header: "Last move",
    numeric: true,
    width: 138,
    render: (row) => (
      <span className="u-inline-flex u-items-center u-gap-6 terminal-grid-numeric">
        {movePill(row.last_move)}
        {row.change_bp == null ? (
          formatMissing
        ) : (
          <DeltaChip
            value={row.change_bp}
            // INVERTED fixed-income convention: a HIKE (positive bp) tightens
            // policy → red/down; a CUT (negative bp) eases → green/up. This is
            // the opposite of the equity default (positive=green), so we drive
            // `direction` explicitly to keep the column consistent with the
            // hike/cut pill, KPI tilt, and sparkline tone.
            direction={bpDirection(row.change_bp)}
            format="raw"
            fractionDigits={0}
            ariaLabel={`change ${row.change_bp} basis points`}
          />
        )}
      </span>
    ),
  },
  {
    key: "trend_3m_bp",
    header: "3M bp",
    numeric: true,
    width: 92,
    render: (row) =>
      row.trend_3m_bp == null ? (
        formatMissing
      ) : (
        <span className="terminal-grid-numeric">
          {/* INVERTED convention — see "change_bp" above. */}
          <DeltaChip
            value={row.trend_3m_bp}
            direction={bpDirection(row.trend_3m_bp)}
            format="raw"
            fractionDigits={0}
          />
        </span>
      ),
  },
  {
    key: "as_of",
    // P2.6: clarify what "As of" dates.
    header: (
      <span title="Date of the latest BIS CBPOL observation for this rate">
        As of
      </span>
    ),
    width: 100,
    render: (row) => (
      <span className="terminal-grid-numeric" style={mutedNumStyle}>
        {row.as_of ?? formatMissing}
        {row.freshness === "stale" ? (
          <span className="u-text-warn" data-testid="btmm-stale-flag">
            {" "}stale
          </span>
        ) : null}
      </span>
    ),
  },
  {
    key: "source",
    header: "Source",
    width: 110,
    render: (row) => (
      <Pill tone="muted" variant="soft" withDot={false}>
        {row.source ?? "—"}
      </Pill>
    ),
  },
], (r) => ({ source: r.source ?? null, asOf: r.as_of ?? null }), ["source"]);

export function BTMMPane({ code }: FunctionPaneProps) {
  const [country, setCountry] = usePersistentOption<CountryId>(
    "showme.btmm-country",
    COUNTRY_IDS,
    "ALL",
  );
  const [region, setRegion] = usePersistentOption<RegionId>(
    "showme.btmm-region",
    REGION_IDS,
    "all",
  );
  const [currency, setCurrency] = usePersistentOption<CurrencyId>(
    "showme.btmm-ccy",
    CURRENCY_IDS,
    "all",
  );

  const { state, data, error, refetch } = useFunction<BTMMPayload>({
    code,
    params: { country, region, limit: 80 },
  });
  // Offline: the last good payload stays on screen, labelled, until a live answer arrives.
  const good = useLastGood<BTMMPayload>(state, data?.data, data?.fetched_at, JSON.stringify({ country, region }));
  const payload = useMemo(() => normalizePayload(good.shown), [good.shown]);
  const rawRows = payload.rows;
  const [search, setSearch] = usePaneState<string>("search", "", isText);
  const rows = useMemo(() => filterRows(rawRows, search), [rawRows, search]);
  const summary = payload.summary;
  const largestMove = summary?.largest_last_move;
  // The currency picker opens that central bank's row in the chart; "all" keeps the
  // first row of the filtered list.
  // A picked currency never falls back to another bank's row: when it is absent from the
  // universe the strip says so and the chart stays empty.
  const selectedRow =
    currency === "all"
      ? undefined
      : rawRows.find((r) => rowMatchesCurrency(r, currency));
  const chartRow =
    currency === "all" ? (rows[0] ?? rawRows[0]) : selectedRow;
  const policyObs = useMemo(() => policyObservations(chartRow), [chartRow]);
  // Wall-clock when the UI last polled (sticky to `data` so it doesn't
  // tick every render). Replaces the old single stamp.
  const utcStamp = useUtcStamp(data);
  // Bug #24 fix: surface the BIS data freshness as its own stamp. Previously
  // the header pill said `HH:MM UTC` from `new Date()` which made a 24-day
  // old fallback look freshly polled. We now display both.
  const dataAsOf = payload.as_of ?? null;
  // P1.2: the backend flips `sources` to ["local fallback"] (and stamps every
  // row's `source`) when it served the hardcoded snapshot. That is the clean
  // frontend signal — no backend change needed.
  const isFallback =
    (data?.sources?.some((s) => foldSearchText(s).includes("fallback")) ?? false) ||
    rawRows.some((r) => foldSearchText(String(r.source ?? "")).includes("fallback"));
  // P1.3 / P2.6: freshness honesty. "live" used to mean "the fetch succeeded"
  // even when serving a 6h cache or a 24-day-old fallback. Reflect REAL
  // freshness from `stale_seconds` (server-computed age of the freshest
  // observation in scope) so a clearly-stale snapshot reads "stale", not "live".
  const staleSeconds = payload.stale_seconds ?? null;
  // The backend `warnings` array is general-purpose; an informational warning
  // (not about freshness) must NOT flip the pill to "stale". Only treat
  // warnings that actually signal staleness/fallback as a freshness signal.
  const hasFreshnessWarning = (data?.warnings ?? []).some((w) =>
    /stale|fallback|outdated|unavailable/i.test(String(w)),
  );
  const isStale =
    isFallback ||
    hasFreshnessWarning ||
    (staleSeconds != null && staleSeconds > 24 * 3600);
  const isLive = state === "ok" && !isStale;
  const freshnessLabel = state !== "ok" ? "warn" : isLive ? "live" : "stale";

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Central-bank monitor"
          subtitle={`${rows.length}/${summary?.universe ?? rows.length} rates · ${country} · ${regionLabel(region)}`}
          help={<BTMMHelp />}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {rows.length} cb
              </Pill>
              <span data-testid="btmm-poll-stamp">
                <Pill tone="muted" variant="soft" withDot={false}>
                  Last poll {utcStamp} UTC
                </Pill>
              </span>
              <span data-testid="btmm-data-stamp">
                <Pill
                  tone={dataAsOf ? "accent" : "muted"}
                  variant="soft"
                  withDot={false}
                >
                  Data as of {dataAsOf ?? "—"}
                </Pill>
              </span>
              <span
                data-testid="btmm-live-pill"
                title={
                  state === "error"
                    ? "Policy-rate data could not be loaded"
                    : isLive
                      ? "Freshest BIS observation is current"
                      : isFallback
                        ? "Serving a stored fallback snapshot"
                        : "Serving a cached / stale snapshot"
                }
              >
                <Pill tone={isLive ? "positive" : "warn"} variant="soft">
                  {freshnessLabel}
                </Pill>
              </span>
              <LoadStatePill state={state} />

            </FunctionControlGroup>
          }
        />
        <div style={filterBarStyle}>
          <FunctionControlGroup>
            <label htmlFor="btmm-search" style={searchLabelStyle}>
              Search
              <input
                id="btmm-search"
                type="search"
                aria-label="Search central banks by country, bank, or currency"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="country, bank, ccy"
                className="btmm-search-input"
                style={searchInputStyle}
              />
            </label>
            <SegmentedControl
              label="COUNTRY"
              value={country}
              options={COUNTRIES}
              onChange={(next) => {
                setCountry(next);
                if (next !== "ALL") setRegion("all");
              }}
              disabled={state === "loading"}
            />
            <SegmentedControl
              label="REGION"
              value={region}
              options={REGIONS}
              onChange={(next) => {
                setRegion(next);
                if (next !== "all") setCountry("ALL");
              }}
              disabled={state === "loading"}
            />
            <SegmentedControl
              label="CCY"
              value={currency}
              options={CURRENCIES}
              title="Open the central bank for a currency"
              onChange={(next) => {
                setCurrency(next);
                // The picked bank must be in view: widen the filters to the full universe.
                if (next !== "all") {
                  setCountry("ALL");
                  setRegion("all");
                  setSearch("");
                }
              }}
              disabled={state === "loading"}
            />
          </FunctionControlGroup>
        </div>
        <PaneBody
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 14,
            minHeight: 0,
          }}
        >
          <OfflineBanner
            active={good.usingStoredCopy}
            storedAt={good.storedAt}
            hasStoredCopy={good.shown !== undefined}
            onRetry={refetch}
            testId="btmm-offline-banner"
          />
          {state === "loading" || state === "idle" ? (
            <Skeleton height={340} />
          ) : state === "error" && rawRows.length === 0 ? (
            <Empty
              title="BTMM failed"
              body={error?.message ?? "Policy-rate data could not be loaded."}
              icon="!"
              action={
                <button onClick={refetch} className="btn">
                  Retry
                </button>
              }
            />
          ) : rows.length === 0 ? (
            <Empty
              title="No matching central banks"
              body="Change the country or region filter."
            />
          ) : (
            <>
              {isFallback ? (
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="btmm-fallback-banner"
                  className="btmm-fallback-banner"
                >
                  <span className="btmm-fallback-banner__dot" aria-hidden />
                  <strong>Stored fallback snapshot</strong>
                  <span className="u-text-secondary">
                    Central-bank feed unavailable — showing a stored snapshot
                    {dataAsOf ? ` from ${dataAsOf}` : ""}. Rates may be stale.
                  </span>
                </div>
              ) : null}
              <LatestChangeCards
                obs={policyObs}
                title={`${chartRow?.country ?? "Policy"} policy rate`}
                options={policyCardOptions}
                testId="btmm-latest-change"
              />
              <KPIRibbon
                summary={summary}
                largestMove={largestMove}
                stamp={utcStamp}
              />
              <CentralBankStrip currency={currency} row={chartRow} />
              <PolicyRateHistory row={chartRow} />
              <div style={policyToolbarStyle}>
                <span className="u-text-mute" style={policyHintStyle}>
                  {rows.length} rates · every row exports, not only this page
                </span>
                <ExportButtons base={`btmm-${country.toLowerCase()}`} columns={BTMM_CSV_COLUMNS} rows={rows} />
              </div>
              <DataGrid
                columns={COLS}
                rows={rows}
                rowKey={(row, index) =>
                  `${row.country_code ?? row.bis_ref_area ?? "row"}-${index}`
                }
                density="compact"
                pageSize={25}
              />
              {data?.warnings?.length ? (
                <div style={warnStyle}>
                  <strong className="u-text-warn">warning</strong>
                  <span className="u-text-secondary">
                    {data.warnings.join(" | ")}
                  </span>
                </div>
              ) : null}
            </>
          )}
        </PaneBody>
        <PaneFooter>
          <ProvenanceLine
            source={data?.sources?.join(", ") || "BIS CBPOL"}
            asOf={dataAsOf}
            fetchedAt={data?.fetched_at ?? null}
            cached={isCachedPayload(payload, data?.metadata)}
          />
          <StatusDivider />
          <StatusSection
            label="provider"
            value={data?.sources?.join(", ") || "BIS CBPOL"}
          />
          <StatusDivider />
          <StatusSection label="rows" value={rows.length} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection label="filter" value={`${country}/${region}`} tone="accent" />
          <StatusDivider />
          <button
            type="button"
            onClick={() => openFunctionTarget("BISD")}
            aria-label="Open BIS datasets: credit, property prices and debt securities"
            style={{
              background: "none",
              border: "none",
              padding: 0,
              color: "var(--accent)",
              cursor: "pointer",
              font: "inherit",
            }}
          >
            BIS datasets →
          </button>
        </PaneFooter>
      </Pane>
    </div>
  );
}

function KPIRibbon({
  summary,
  largestMove,
  stamp,
}: {
  summary?: BTMMSummary;
  largestMove?: BTMMRow | null;
  stamp: string;
}) {
  const hikes = summary?.hikes ?? 0;
  const cuts = summary?.cuts ?? 0;
  const holds = summary?.holds ?? 0;
  const tilt = hikes - cuts;
  return (
    <section style={kpiGridStyle} aria-label="BTMM KPI ribbon">
      <StatCard
        label="Avg policy rate"
        value={fmtPct(summary?.average_policy_rate)}
        caption={`AS OF ${stamp} UTC · ${summary?.rows ?? 0} cb`}
        tone="neutral"
        trend={[]}
      />
      <StatCard
        label="Range"
        value={`${fmtPct(summary?.min_policy_rate)} – ${fmtPct(summary?.max_policy_rate)}`}
        caption={
          // BTMM#1 follow-up: when no row is fresh the backend falls back to the
          // full set and says so; the card must not read as a current range.
          summary?.range_is_stale ? (
            <span data-testid="btmm-range-basis" className="u-text-warn">
              STALE · no fresh rows, full set
            </span>
          ) : (
            "MIN – MAX"
          )
        }
        tone="neutral"
        trend={[]}
      />
      <StatCard
        label="Tilt (H − C)"
        value={`${tilt >= 0 ? "+" : ""}${tilt}`}
        caption={`${hikes}H · ${cuts}C · ${holds}HO`}
        // P2.6: the bare "H − C" label is opaque; the info marker spells out
        // that tilt = number of hikes minus number of cuts across the universe.
        rightSlot={
          <span
            className="btmm-info"
            title="Tilt = hikes minus cuts across the visible central banks. Positive = net tightening (red); negative = net easing (green)."
            aria-label="Tilt is hikes minus cuts across the visible central banks"
          >
            ⓘ
          </span>
        }
        tone={tilt > 0 ? "negative" : tilt < 0 ? "positive" : "neutral"}
        trend={[]}
      />
      <StatCard
        label="Largest move"
        value={
          largestMove
            ? `${largestMove.country_code ?? "—"} ${fmtBp(largestMove.change_bp)}`
            : "—"
        }
        caption={
          // BTMM#1: the card names the observation date, since the move is
          // drawn from fresh rows only and must not read as undated.
          [
            largestMove?.central_bank ? truncate(largestMove.central_bank, 22) : null,
            largestMove?.as_of ?? null,
          ]
            .filter(Boolean)
            .join(" · ") || "—"
        }
        tone={
          largestMove?.change_bp == null
            ? "neutral"
            : (largestMove.change_bp ?? 0) >= 0
              ? "negative"
              : "positive"
        }
        trend={[]}
      />
    </section>
  );
}

function PolicyRateHistory({ row }: { row?: BTMMRow }) {
  const points = (row?.history ?? []).filter(
    (point) => typeof point.policy_rate === "number" && point.date,
  );
  if (points.length < 2) return null;
  const values = points.map((point) => Number(point.policy_rate));
  // UA-HIGH-12: stack-safe.
  const min = minOf(values);
  const max = maxOf(values);
  const span = max - min || 1;
  const width = 720;
  const height = 132;
  const path = points
    .map((point, index) => {
      const x = (index / Math.max(1, points.length - 1)) * width;
      const y =
        height -
        ((Number(point.policy_rate) - min) / span) * (height - 24) -
        12;
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const areaPath = `${path} L${width},${height} L0,${height} Z`;
  const latest = points[points.length - 1];
  const first = points[0];
  // P2.4: text alternative for the raw <svg> so screen readers get country +
  // date range + min/max instead of an unlabelled graphic.
  const chartAriaLabel =
    `${row?.country_code ?? "Policy rate"} policy-rate history, ` +
    `${first?.date ?? "?"} to ${latest?.date ?? "?"}, ` +
    `min ${fmtPct(min)}, max ${fmtPct(max)}`;
  return (
    <ResizableChartFrame
      storageId={`BTMM.policy-rate.${row?.country_code ?? "default"}`}
      defaultHeight={{ vh: 0.24, max: 260, min: 160 }}
      minHeight={160}
      minWidth={420}
      maxHeight={620}
      style={chartPanelStyle}
      ariaLabel="Resize policy-rate chart"
    >
      <div style={chartHeaderStyle}>
        <div className="u-flex u-flex-col u-gap-2">
          <span style={metaLabel}>{row?.country_code ?? "—"} · policy-rate history</span>
          <strong style={chartLatestStyle}>{fmtPct(latest?.policy_rate)}</strong>
        </div>
        <div style={chartCaptionRow}>
          <Pill tone="muted" variant="soft" withDot={false}>
            {points.length} obs
          </Pill>
          <Pill tone="accent" variant="soft" withDot={false}>
            {latest?.date}
          </Pill>
        </div>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={chartAriaLabel}
        style={{ width: "100%", flex: "1 1 0", minHeight: 0, minWidth: 0 }}
      >
        <defs>
          <linearGradient id="btmm-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.32" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <line
          x1="0"
          y1={height - 12}
          x2={width}
          y2={height - 12}
          stroke="var(--border-subtle)"
        />
        <line x1="0" y1="12" x2={width} y2="12" stroke="var(--border-row)" />
        <path d={areaPath} fill="url(#btmm-area)" />
        <path
          d={path}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2.2"
          vectorEffect="non-scaling-stroke"
          strokeLinecap="round"
        />
      </svg>
      <div style={chartFooterStyle}>
        <span>min · {fmtPct(min)}</span>
        <span>max · {fmtPct(max)}</span>
        <span>span · {(max - min).toFixed(2)} pp</span>
      </div>
    </ResizableChartFrame>
  );
}

// P1.1 data-honesty: only return a series when we have a REAL trend. The old
// implementation fabricated a deterministic pseudo-random walk for rows with
// < 4 observations and rendered it as a plain sparkline — a fake line shown as
// data. We now return at least 2 real points or nothing; the caller renders a
// muted "insufficient history" placeholder instead of a synthetic curve.
function realTrendSeries(row: BTMMRow): number[] {
  const values = (row.history ?? [])
    .filter((p) => typeof p.policy_rate === "number")
    .map((p) => Number(p.policy_rate))
    .slice(-12);
  return values.length >= 4 ? values : [];
}

function filterRows(rows: BTMMRow[], search: string): BTMMRow[] {
  const needle = foldSearchText(search.trim());
  if (!needle) return rows;
  return rows.filter((row) =>
    foldSearchText(
      [
        row.country_code,
        row.bis_ref_area,
        row.country,
        row.central_bank,
        row.currency,
        row.region,
      ]
        .filter(Boolean)
        .join(" "),
    ).includes(needle),
  );
}

function BTMMHelp() {
  return (
    <div className="u-grid-gap-8">
      <strong
        style={{
          color: "var(--accent)",
          fontFamily: "JetBrains Mono, monospace",
        }}
      >
        BTMM · Central-bank monitor
      </strong>
      <span className="u-text-secondary">
        Country buttons isolate one policy-rate series. Region buttons switch to
        a central-bank universe such as G10, EM, Europe, Americas, APAC, or MEA.
      </span>
      <span className="u-text-secondary">
        Rate is the latest BIS CBPOL daily value. Last move compares the latest
        rate with the previous different rate; 3M bp compares with the value
        roughly 90 calendar days earlier.
      </span>
      <span className="u-text-mute">
        Data updates automatically. The backend caches BIS data for six
        hours and shows a warning if it has to fall back.
      </span>
    </div>
  );
}

function normalizePayload(payload: BTMMPayload | unknown): BTMMPayload {
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const rows = Array.isArray(obj.rows) ? (obj.rows as BTMMRow[]) : [];
    return {
      country: typeof obj.country === "string" ? obj.country : undefined,
      region: typeof obj.region === "string" ? obj.region : undefined,
      rows,
      summary:
        obj.summary && typeof obj.summary === "object"
          ? (obj.summary as BTMMSummary)
          : undefined,
      // Bug #24 fix: thread the data-freshness envelope through so the
      // header can render "Data as of <as_of>" instead of fabricating a
      // wall-clock stamp.
      as_of: typeof obj.as_of === "string" ? obj.as_of : undefined,
      stale_seconds:
        typeof obj.stale_seconds === "number" ? obj.stale_seconds : null,
    };
  }
  return { rows: [] };
}

// P3.7: rates/yields share format.ts's `formatPercent` (already-percent
// contract, fixed 2dp) so the columns never jitter. The previous bespoke
// `fmtPct` allowed 2–4 decimals which made the Rate column shift width as
// magnitudes changed; `fmtPctCompact` duplicated the 2dp variant.
function fmtPct(value: number | null | undefined): string {
  return formatPercent(value, { digits: 2 });
}

// bps: format.ts has no "+12bp" unit helper, so this stays a thin local wrapper
// — but it reuses the shared `formatMissing`/`formatNumber` sentinel + locale
// so sign + unit are consistent with the rest of the dashboard.
function fmtBp(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return formatMissing;
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${formatNumber(value, 0)}bp`;
}

// INVERTED fixed-income convention: a hike (positive bp) is tightening
// (bearish → "down"/red), a cut (negative bp) is easing (bullish → "up"/green).
// DeltaChip defaults to the equity mapping (positive=green), so BTMM passes
// `direction` explicitly everywhere a bps delta is shown.
function bpDirection(bp: number): "up" | "down" | "flat" {
  if (bp > 0) return "down";
  if (bp < 0) return "up";
  return "flat";
}

function movePill(move: BTMMRow["last_move"]): ReactNode {
  const normalized = String(move ?? "hold").toLowerCase();
  const tone: "negative" | "positive" | "muted" =
    normalized === "hike"
      ? "negative"
      : normalized === "cut"
        ? "positive"
        : "muted";
  return (
    <Pill tone={tone} variant="soft" withDot={false}>
      {normalized}
    </Pill>
  );
}

/** True when a BIS row is the central bank of the given currency. */
function rowMatchesCurrency(row: BTMMRow, ccy: Exclude<CurrencyId, "all">): boolean {
  if (row.currency && row.currency.toUpperCase() === ccy) return true;
  const code = (row.country_code ?? row.bis_ref_area ?? "").toUpperCase();
  return code === CURRENCY_CENTRAL_BANK[ccy].countryCode;
}

/** The central bank behind the selected currency: its BIS series and any explorer series. */
function CentralBankStrip({ currency, row }: { currency: CurrencyId; row?: BTMMRow }) {
  if (currency === "all") return null;
  if (!row) {
    return (
      <div role="note" data-testid="btmm-ccy-missing" style={ccyStripStyle}>
        <span className="u-text-secondary">
          {currency} has no central bank in the BIS CBPOL feed for this view, so no
          rate is shown for it.
        </span>
      </div>
    );
  }
  const explorer = CURRENCY_CENTRAL_BANK[currency].explorerSeries;
  return (
    <div
      role="group"
      aria-label="Central bank for the selected currency"
      data-testid="btmm-ccy-strip"
      style={ccyStripStyle}
    >
      <span>
        <strong>{row.central_bank ?? row.country ?? "—"}</strong>{" "}
        <span className="u-text-secondary">
          · {currency} · policy rate from BIS CBPOL
          {explorer
            ? ` · FRED ${explorer.seriesId}${explorer.plottedIn ? ` is plotted in ${explorer.plottedIn}` : ""}`
            : ""}
        </span>
      </span>
      <span style={ccyActionsStyle}>
        {explorer ? (
          <button
            type="button"
            className="btn"
            data-testid="btmm-explorer-link"
            onClick={() => {
              // Keyless FRED series: queue it for the Data Explorer, then open DEXP.
              queueExplorerSeries({
                provider: "fred",
                seriesId: explorer.seriesId,
                label: explorer.label,
                unit: explorer.unit,
              });
              openFunctionTarget("DEXP");
            }}
            title={`Open FRED ${explorer.seriesId} (${explorer.label}) in the Data Explorer`}
          >
            Open FRED {explorer.seriesId} in Data Explorer
          </button>
        ) : null}
        {currency === ECB_CURRENCY ? (
          <button
            type="button"
            className="btn"
            data-testid="btmm-ecbs-link"
            onClick={() => openFunctionTarget("ECBS")}
            title="Open the ECB Data Portal pane (ECBS): deposit facility rate and rate changes"
          >
            ECB rates in ECBS
          </button>
        ) : null}
        {currency === WIRP_CURRENCY ? (
        <button
          type="button"
          className="btn"
          data-testid="btmm-wirp-link"
          onClick={() => openFunctionTarget("WIRP")}
          title="Open the WIRP pane: FedWatch meeting probabilities"
        >
          Meeting probabilities (WIRP)
        </button>
      ) : (
        <span className="u-text-secondary">WIRP covers the Federal Reserve only</span>
      )}
      </span>
    </div>
  );
}

const ccyActionsStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
};

const ccyStripStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: 8,
  fontSize: "var(--font-size-sm)",
};

function regionLabel(region: RegionId): string {
  return REGIONS.find((item) => item.value === region)?.label ?? region;
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

const policyCardOptions = { unit: "%", changeUnit: "pp", digits: 2 } as const;
const policyToolbarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  flexWrap: "wrap",
};
const policyHintStyle: CSSProperties = { fontSize: 12 };

const BTMM_CSV_COLUMNS: GridCsvColumn<BTMMRow>[] = [
  { key: "country", header: "Country" },
  { key: "central_bank", header: "Central bank" },
  { key: "currency", header: "Currency" },
  { key: "region", header: "Region" },
  { key: "policy_rate", header: "Policy rate %" },
  { key: "as_of", header: "As of" },
  { key: "previous_rate", header: "Previous rate %" },
  { key: "previous_date", header: "Previous date" },
  { key: "change_bp", header: "Change bp" },
  { key: "trend_3m_bp", header: "Trend 3m bp" },
  { key: "source", header: "Source" },
];

/**
 * Policy-rate observations for the LATEST and CHG cards: the row's rate history
 * when it has at least two points, else the stored previous and current rate.
 * Missing values are left out, never filled.
 */
export function policyObservations(row?: BTMMRow): ObsPoint[] {
  if (!row) return [];
  const history = (row.history ?? [])
    .filter((h) => h.date && typeof h.policy_rate === "number" && Number.isFinite(h.policy_rate))
    .map((h) => ({ date: String(h.date).slice(0, 10), value: h.policy_rate as number }));
  if (history.length >= 2) return history;
  const out: ObsPoint[] = [];
  if (row.previous_rate != null && Number.isFinite(row.previous_rate) && row.previous_date) {
    out.push({ date: String(row.previous_date).slice(0, 10), value: row.previous_rate });
  }
  if (typeof row.policy_rate === "number" && Number.isFinite(row.policy_rate) && row.as_of) {
    out.push({ date: String(row.as_of).slice(0, 10), value: row.policy_rate });
  }
  return out;
}

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
  gap: 10,
};

const filterBarStyle: CSSProperties = {
  display: "grid",
  gap: 8,
  padding: "10px 14px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
};

const searchLabelStyle: CSSProperties = {
  display: "grid",
  gap: 3,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
};

const searchInputStyle: CSSProperties = {
  minWidth: 200,
  background: "var(--surface-1)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  color: "var(--text-primary)",
  padding: "6px 8px",
  font: "inherit",
  textTransform: "none",
  letterSpacing: 0,
  transition: "border-color var(--motion-base)",
};

const countryCellStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "baseline",
  gap: 8,
};

const countryCodeStyle: CSSProperties = {
  color: "var(--accent)",
  fontFamily: "JetBrains Mono, monospace",
  fontWeight: 700,
  fontSize: "var(--font-size-md)",
  letterSpacing: "0.06em",
};

const countryNameStyle: CSSProperties = {
  color: "var(--text-secondary)",
  fontSize: "var(--font-size-md)",
};

const primaryNumStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-display)",
  fontWeight: 600,
};

const mutedNumStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
};

const chartPanelStyle: CSSProperties = {
  border: "1px solid var(--border-card)",
  borderRadius: "var(--radius-md)",
  background: "var(--surface-2)",
  position: "relative",
  display: "flex",
  flexDirection: "column",
};

const chartHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: 12,
  padding: "12px 12px 4px 12px",
  flexShrink: 0,
};

const chartLatestStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-3xl)",
  color: "var(--text-display)",
  fontWeight: 600,
  letterSpacing: "-0.01em",
};

const chartCaptionRow: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
};

const chartFooterStyle: CSSProperties = {
  display: "flex",
  gap: 18,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--text-mute)",
  padding: "6px 12px 10px 12px",
  flexShrink: 0,
};

const metaLabel: CSSProperties = {
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  textTransform: "uppercase",
  letterSpacing: "0.08em",
};

const warnStyle: CSSProperties = {
  border: "1px solid color-mix(in srgb, var(--warn) 40%, transparent)",
  borderRadius: "var(--radius-sm)",
  padding: "9px 10px",
  background: "var(--warn-soft)",
  display: "grid",
  gap: 4,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-sm)",
};
