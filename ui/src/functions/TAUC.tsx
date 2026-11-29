/**
 * TAUC — Treasury Auction Calendar, results, prices and Fiscal Data.
 *
 * One pane, four views behind a VIEW switch:
 *  - Auctions: upcoming (or recent) US Treasury auctions from TreasuryDirect, with
 *    the next-auction countdown, a security-type filter and a date-sorted table.
 *  - Results: completed auctions that have published results, grouped by security
 *    type with high yield and bid-to-cover, each linked to TreasuryDirect.
 *  - Prices: the daily US Treasury par yield curve as a weekday table. A weekday the
 *    feed has no value for is a gap, shown as a dash, never interpolated.
 *  - Fiscal Data: Debt to the Penny or Interest expense from the US Fiscal Data API.
 *
 * Honesty: when the auction payload's source_mode is NOT "treasurydirect" the pane
 * renders a prominent "NOT live TreasuryDirect" note instead of passing model rows
 * off as the real calendar. A provider that did not answer shows the reason the
 * backend returned, never invented rows.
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
import { useFunction } from "@/lib/useFunction";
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

interface TAUCRow {
  auction_date?: string;
  issue_date?: string;
  security_type?: string;
  security_term?: string;
  term?: string;
  offering_amount?: number | string;
  cusip?: string;
  reopening?: string;
  high_yield?: string | number;
  high_discount_rate?: string | number;
  high_investment_rate?: string | number;
  bid_to_cover?: string | number;
}

interface TAUCByType {
  security_type?: string;
  count?: number;
  total_offering?: number;
}

interface PriceRow {
  date: string;
  gap: boolean;
  [tenor: string]: string | number | boolean | null;
}

interface FiscalRow {
  record_date: string;
  category?: string | null;
  value?: number | null;
  debt_held_public?: number | null;
  intragov_hold?: number | null;
}

interface TAUCData {
  rows?: unknown[];
  n?: number;
  by_type?: TAUCByType[];
  horizon_days?: number;
  status?: string;
  reason?: string;
  as_of?: string | null;
  tenors?: string[];
  gaps?: number;
  unit?: string | null;
  dataset_label?: string | null;
  value_label?: string | null;
  from_date?: string | null;
  truncated?: boolean;
  truncation_note?: string | null;
  summary?: {
    action?: string;
    horizon_days?: number;
    auctions?: number;
    source_mode?: string;
    security_filter?: string;
  };
}

const HORIZON_OPTIONS = [
  { value: 7, label: "7d" },
  { value: 14, label: "14d" },
  { value: 30, label: "30d" },
] as const;
const HORIZON_IDS = HORIZON_OPTIONS.map((o) => o.value);

const ACTION_OPTIONS = [
  { value: "upcoming", label: "Upcoming" },
  { value: "recent", label: "Recent" },
] as const;

type AuctionAction = (typeof ACTION_OPTIONS)[number]["value"];

const VIEW_OPTIONS = [
  { value: "auctions", label: "Auctions" },
  { value: "results", label: "Results" },
  { value: "prices", label: "Prices" },
  { value: "fiscal", label: "Fiscal Data" },
] as const;

type TaucView = (typeof VIEW_OPTIONS)[number]["value"];

const FISCAL_OPTIONS = [
  { value: "debt_to_the_penny", label: "Debt to the penny" },
  { value: "interest_expense", label: "Interest expense" },
] as const;

type FiscalDatasetId = (typeof FISCAL_OPTIONS)[number]["value"];

/** Fiscal Data is read over a fixed 12-month look-back; the horizon control is not used there. */
const FISCAL_LOOKBACK_DAYS = 365;
const TREASURY_RESULTS_URL = "https://www.treasurydirect.gov/auctions/auction-query/";
/** Tenors shown in the prices table; the backend returns the full curve. */
const PRICE_DISPLAY_TENORS = ["1 Mo", "3 Mo", "6 Mo", "1 Yr", "2 Yr", "5 Yr", "10 Yr", "30 Yr"] as const;

export function TAUCPane({ code }: FunctionPaneProps) {
  const [view, setView] = useState<TaucView>("auctions");
  const [horizon, setHorizon] = usePersistentOption<number>(
    "showme.tauc.horizon",
    HORIZON_IDS,
    30,
  );
  const [action, setAction] = useState<AuctionAction>("upcoming");
  const [typeFilter, setTypeFilter] = useState<string | null>(null);
  const [fiscalDataset, setFiscalDataset] = useState<FiscalDatasetId>("debt_to_the_penny");

  // TAUC is a macro function — the backend ignores the instrument, so no
  // symbol is required and the pane works without one.
  const params =
    view === "prices"
      ? { action: "prices", horizon_days: horizon }
      : view === "fiscal"
        ? { action: "fiscal", dataset: fiscalDataset, horizon_days: FISCAL_LOOKBACK_DAYS }
        : view === "results"
          ? { action: "recent", horizon_days: horizon }
          : { action, horizon_days: horizon };
  const { state, data, error, refetch } = useFunction<TAUCData>({ code, params });
  // Offline: keep the last good payload on screen, labelled, until a live answer arrives.
  const good = useLastGood<TAUCData>(state, data?.data, data?.fetched_at, JSON.stringify(params));
  const payload = good.shown;
  const status = payload?.status ?? "—";
  const sourceMode = payload?.summary?.source_mode ?? "";
  const isLive = state === "ok" && sourceMode === "treasurydirect";
  const feedOk = state === "ok" && (payload?.status === "ok" || payload?.status === "empty");

  const allRows = useMemo<TAUCRow[]>(() => (payload?.rows ?? []) as TAUCRow[], [payload]);
  const sortedRows = useMemo(
    () => [...allRows].sort((a, b) => dateKey(a) - dateKey(b)),
    [allRows],
  );
  const typeAgg = useMemo(() => aggregateByType(allRows), [allRows]);
  const yieldObs = useMemo(() => yieldSeriesFromRows(allRows), [allRows]);
  const rows = useMemo(
    () =>
      typeFilter
        ? sortedRows.filter((r) => String(r.security_type ?? "") === typeFilter)
        : sortedRows,
    [sortedRows, typeFilter],
  );
  const totalOffering = useMemo(
    () => rows.reduce((acc, r) => acc + toNum(r.offering_amount), 0),
    [rows],
  );
  // A size is only shown when the row carries one. The labelled model has no
  // sizes, so the total is "—" rather than a sum of zeros.
  const sizesKnown = useMemo(
    () => rows.some((r) => hasSize(r.offering_amount)),
    [rows],
  );

  const actionTag = action === "recent" ? "Recent" : "Upcoming";
  const nextRow = rows[0];
  const nextDate = nextRow ? String(nextRow.auction_date ?? "").slice(0, 10) : "—";

  const cellAsOf = data?.asOf ?? null;
  const COLS: DataGridColumn<TAUCRow>[] = useMemo(
    () => withCellSource<TAUCRow>([
      {
        key: "auction_date",
        header: "Auction date",
        width: 116,
        render: (r) => (
          <span style={monoPrimaryStyle}>
            {String(r.auction_date ?? "—").slice(0, 10)}
          </span>
        ),
      },
      {
        key: "security",
        header: "Security",
        width: 200,
        render: (r) => (
          <span
            style={monoPrimaryStyle}
            title={r.reopening === "Yes" ? "Reopening" : undefined}
          >
            {String(r.security_type ?? "—")} ·{" "}
            {String(r.term || r.security_term || "—")}
            {r.reopening === "Yes" ? (
              <span style={monoMutedStyle}> ↻</span>
            ) : null}
          </span>
        ),
      },
      {
        key: "cusip",
        header: "CUSIP",
        width: 112,
        render: (r) => (
          <span style={monoMutedStyle}>{String(r.cusip ?? "—")}</span>
        ),
      },
      {
        key: "offering_amount",
        header: "Offering",
        numeric: true,
        width: 128,
        render: (r) => (
          <span style={monoStrongStyle}>
            {hasSize(r.offering_amount) ? fmtUsd(r.offering_amount) : "—"}
          </span>
        ),
      },
      {
        key: "status",
        header: "Status",
        width: 116,
        render: (r) => {
          const s = auctionStatus(r);
          return (
            <Pill tone={s.tone} variant="soft" withDot={false}>
              {s.label}
            </Pill>
          );
        },
      },
    ], () => ({ source: sourceMode || null, asOf: cellAsOf })),
    [sourceMode, cellAsOf],
  );

  const resultRows = useMemo(
    () => [...sortedRows].filter(hasAuctionResult).sort((a, b) => dateKey(b) - dateKey(a)),
    [sortedRows],
  );
  const resultGroups = useMemo(() => groupResults(resultRows), [resultRows]);

  const RESULT_COLS: DataGridColumn<TAUCRow>[] = useMemo(
    () => [
      {
        key: "auction_date",
        header: "Auction date",
        width: 116,
        render: (r) => (
          <span style={monoPrimaryStyle}>{String(r.auction_date ?? "—").slice(0, 10)}</span>
        ),
      },
      {
        key: "term",
        header: "Term",
        width: 120,
        render: (r) => (
          <span style={monoPrimaryStyle}>{String(r.term || r.security_term || "—")}</span>
        ),
      },
      {
        key: "cusip",
        header: "CUSIP",
        width: 112,
        render: (r) => <span style={monoMutedStyle}>{String(r.cusip ?? "—")}</span>,
      },
      {
        key: "high_yield",
        header: "High yield",
        numeric: true,
        width: 116,
        render: (r) => <span style={monoStrongStyle}>{fmtPct(r.high_yield)}</span>,
      },
      {
        key: "bid_to_cover",
        header: "Bid-to-cover",
        numeric: true,
        width: 116,
        render: (r) => <span style={monoStrongStyle}>{fmtRatio(r.bid_to_cover)}</span>,
      },
      {
        key: "result_link",
        header: "Result",
        width: 150,
        render: (r) => (
          <a
            href={TREASURY_RESULTS_URL}
            target="_blank"
            rel="noopener noreferrer"
            style={linkStyle}
            aria-label={`TreasuryDirect results for ${String(r.cusip ?? r.term ?? "auction")}`}
          >
            TreasuryDirect ↗
          </a>
        ),
      },
    ],
    [],
  );

  const PRICE_COLS: DataGridColumn<PriceRow>[] = useMemo(() => {
    const tenors = PRICE_DISPLAY_TENORS.filter((t) =>
      (payload?.tenors ?? []).includes(t),
    );
    return [
      {
        key: "date",
        header: "Date",
        width: 116,
        render: (r) => <span style={monoPrimaryStyle}>{r.date}</span>,
      },
      ...tenors.map<DataGridColumn<PriceRow>>((tenor) => ({
        key: tenor,
        header: tenor,
        numeric: true,
        width: 84,
        render: (r) => {
          const v = r[tenor];
          return (
            <span style={r.gap ? monoMutedStyle : monoStrongStyle}>
              {typeof v === "number" ? `${v.toFixed(2)}` : "—"}
            </span>
          );
        },
      })),
      {
        key: "gap",
        header: "Feed",
        width: 96,
        render: (r) =>
          r.gap ? (
            <Pill tone="muted" variant="soft" withDot={false}>
              gap
            </Pill>
          ) : (
            <Pill tone="positive" variant="soft" withDot={false}>
              observed
            </Pill>
          ),
      },
    ];
  }, [payload]);

  const priceRows = useMemo<PriceRow[]>(
    () => ((payload?.rows ?? []) as PriceRow[]).slice(),
    [payload],
  );

  const FISCAL_COLS: DataGridColumn<FiscalRow>[] = useMemo(() => {
    const unit = payload?.unit ?? null;
    const debtDataset = payload?.dataset_label === "Debt to the Penny";
    const cols: DataGridColumn<FiscalRow>[] = [
      {
        key: "record_date",
        header: "Record date",
        width: 116,
        render: (r) => <span style={monoPrimaryStyle}>{r.record_date}</span>,
      },
    ];
    if (!debtDataset) {
      cols.push({
        key: "category",
        header: "Category",
        width: 200,
        render: (r) => <span>{r.category ?? "—"}</span>,
      });
    }
    cols.push({
      key: "value",
      header: payload?.value_label ?? "Value",
      numeric: true,
      width: 176,
      render: (r) => (
        <span style={monoStrongStyle}>{fmtFiscal(r.value, unit)}</span>
      ),
    });
    if (debtDataset) {
      cols.push(
        {
          key: "debt_held_public",
          header: "Held by public",
          numeric: true,
          width: 160,
          render: (r) => <span style={monoMutedStyle}>{fmtFiscal(r.debt_held_public, unit)}</span>,
        },
        {
          key: "intragov_hold",
          header: "Intragovernmental",
          numeric: true,
          width: 160,
          render: (r) => <span style={monoMutedStyle}>{fmtFiscal(r.intragov_hold, unit)}</span>,
        },
      );
    }
    return cols;
  }, [payload]);

  const fiscalRows = useMemo<FiscalRow[]>(
    () => ((payload?.rows ?? []) as FiscalRow[]).slice().reverse(),
    [payload],
  );

  const body =
    state === "loading" || state === "idle" ? (
      <div className="u-grid-gap-8" aria-busy="true">
        <Skeleton height={56} />
        <Skeleton height={20} />
        <Skeleton height={20} />
        <Skeleton height={20} width="80%" />
      </div>
    ) : state === "error" && allRows.length === 0 ? (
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
    ) : view === "prices" ? (
      renderPrices()
    ) : view === "fiscal" ? (
      renderFiscal()
    ) : view === "results" ? (
      renderResults()
    ) : allRows.length === 0 ? (
      <Empty
        title="No auctions returned"
        body={
          payload?.reason ??
          (sourceMode === "treasurydirect"
            ? `TreasuryDirect returned no ${action} auction rows that fall in the ${horizon}-day window.`
            : `No ${action} auction rows were produced for the ${horizon}-day window.`)
        }
        icon="⌦"
        action={
          <button onClick={refetch} className="btn">
            Retry
          </button>
        }
      />
    ) : rows.length === 0 ? (
      <Empty
        title={`No ${typeFilter ?? ""} auctions in the ${horizon}d window`}
        body="The selected security type has no auctions in this horizon."
        icon="⌦"
        action={
          <button onClick={() => setTypeFilter(null)} className="btn">
            Show all types
          </button>
        }
      />
    ) : (
      <div className="u-grid-gap-14">
        <LatestChangeCards
          obs={yieldObs}
          title="High yield"
          options={yieldCardOptions}
          testId="tauc-latest-change"
        />
        <section style={kpiGridStyle} aria-label="TAUC KPI ribbon">
          <StatCard
            label="Auctions"
            value={String(rows.length)}
            caption={`${actionTag.toUpperCase()} · ${horizon}D`}
            tone="neutral"
          />
          <StatCard
            label="Total offering"
            value={sizesKnown ? fmtUsd(totalOffering) : "—"}
            caption={sizesKnown ? `${typeAgg.length} TYPES` : "SIZES NOT MODELED"}
            tone="neutral"
          />
          <StatCard
            label={action === "recent" ? "Oldest in window" : "Next auction"}
            value={nextDate}
            caption={
              nextRow
                ? [
                    `${String(nextRow.security_type ?? "")} ${String(
                      nextRow.term || nextRow.security_term || "",
                    )}`.trim(),
                    action === "upcoming"
                      ? auctionCountdown(String(nextRow.auction_date ?? ""))
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : "—"
            }
            tone="neutral"
          />
          <StatCard
            label="Source"
            value={sourceMode || "—"}
            caption={isLive ? "LIVE TREASURYDIRECT" : "MODEL — NOT LIVE"}
            tone={isLive ? "positive" : "neutral"}
          />
        </section>
        {!isLive ? (
          <div role="note" style={noteStyle}>
            NOT live TreasuryDirect data — rows come from the{" "}
            {sourceMode || "model"} calendar model and may not match the real
            auction schedule.
          </div>
        ) : null}
        <div
          role="group"
          aria-label="Security type filter"
          style={chipRowStyle}
        >
          <span style={chipLabelStyle}>TYPE</span>
          <button
            type="button"
            aria-pressed={typeFilter === null}
            onClick={() => setTypeFilter(null)}
            style={chipStyle(typeFilter === null)}
          >
            All {allRows.length}
          </button>
          {typeAgg.map((t) => (
            <button
              key={t.type}
              type="button"
              aria-pressed={typeFilter === t.type}
              onClick={() => setTypeFilter(t.type)}
              title={`${t.type}: ${t.count} auctions · ${t.total > 0 ? `${fmtUsd(t.total)} offering` : "offering size not modelled"}`}
              style={chipStyle(typeFilter === t.type)}
            >
              {t.type} {t.count}
            </button>
          ))}
        </div>
        <div style={toolbarRowStyle}>
          <span className="u-text-mute" style={chipLabelStyle}>
            {rows.length} rows · every row exports, not only this page
          </span>
          <ExportButtons base={`tauc-${action}`} columns={TAUC_CSV_COLUMNS} rows={rows} />
        </div>
        <DataGrid
          columns={COLS}
          rows={rows}
          rowKey={(r, i) => `${r.cusip ?? ""}-${r.auction_date ?? ""}-${i}`}
          density="compact"
          ariaLabel="Treasury auction calendar"
          pageSize={25}
        />
        <div role="status" aria-label="TAUC totals" style={totalsStyle}>
          Total {rows.length} auction{rows.length === 1 ? "" : "s"} ·{" "}
          {fmtUsd(totalOffering)} offering · {horizon}d {actionTag.toLowerCase()}{" "}
          window · source {sourceMode || "—"}
        </div>
      </div>
    );

  function renderResults() {
    if (allRows.length === 0) {
      return (
        <Empty
          title="No completed auctions in this window"
          body={
            payload?.reason ??
            `No recently completed Treasury auctions fall in the ${horizon}-day window.`
          }
          icon="⌦"
          action={
            <button onClick={refetch} className="btn">
              Retry
            </button>
          }
        />
      );
    }
    if (resultRows.length === 0) {
      return (
        <Empty
          title="No results published yet"
          body={`None of the ${allRows.length} auctions in the ${horizon}-day window has published high yield or bid-to-cover yet.`}
          icon="⌦"
        />
      );
    }
    return (
      <div className="u-grid-gap-14">
        <section style={kpiGridStyle} aria-label="TAUC results summary">
          <StatCard
            label="Results out"
            value={String(resultRows.length)}
            caption={`OF ${allRows.length} IN WINDOW`}
            tone="positive"
          />
          <StatCard
            label="Latest result"
            value={String(resultRows[0].auction_date ?? "—").slice(0, 10)}
            caption={`${String(resultRows[0].security_type ?? "")} ${String(
              resultRows[0].term || resultRows[0].security_term || "",
            )}`.trim()}
            tone="neutral"
          />
          <StatCard
            label="Source"
            value={sourceMode || "—"}
            caption={isLive ? "LIVE TREASURYDIRECT" : "MODEL — NOT LIVE"}
            tone={isLive ? "positive" : "neutral"}
          />
        </section>
        {resultGroups.map((group) => (
          <section key={group.type} aria-label={`${group.type} results`} className="u-grid-gap-8">
            <h3 style={groupHeadStyle}>
              {group.type} · {group.rows.length} result{group.rows.length === 1 ? "" : "s"} · avg
              bid-to-cover {group.avgBidToCover === null ? "—" : fmtRatio(group.avgBidToCover)}
            </h3>
            <DataGrid
              columns={RESULT_COLS}
              rows={group.rows}
              rowKey={(r, i) => `${r.cusip ?? ""}-${r.auction_date ?? ""}-${i}`}
              density="compact"
              ariaLabel={`${group.type} auction results`}
            />
          </section>
        ))}
        <p role="note" style={noteStyle}>
          Results are the high yield and bid-to-cover TreasuryDirect publishes for each auction. Open a
          link for the full award detail; search by CUSIP there.
        </p>
      </div>
    );
  }

  function renderPrices() {
    if (state === "ok" && payload?.status === "provider_unavailable") {
      return (
        <Empty
          title="Yield curve unavailable"
          body={payload.reason ?? "The US Treasury daily yield curve did not answer."}
          icon="!"
          action={
            <button onClick={refetch} className="btn">
              Retry
            </button>
          }
        />
      );
    }
    const observed = payload?.n ?? 0;
    const gaps = payload?.gaps ?? 0;
    return (
      <div className="u-grid-gap-14">
        <section style={kpiGridStyle} aria-label="TAUC yield curve summary">
          <StatCard
            label="Observed days"
            value={String(observed)}
            caption={`${payload?.horizon_days ?? horizon}-DAY WINDOW`}
            tone="neutral"
          />
          <StatCard
            label="Gaps"
            value={String(gaps)}
            caption={gaps ? "NO FEED VALUE" : "NONE"}
            tone="neutral"
          />
          <StatCard
            label="As of"
            value={payload?.as_of ?? "—"}
            caption="LATEST OBSERVED DAY"
            tone="neutral"
          />
          <StatCard
            label="Source"
            value="US Treasury"
            caption="DAILY PAR YIELD CURVE"
            tone={feedOk ? "positive" : "neutral"}
          />
        </section>
        {payload?.reason ? (
          <p role="note" style={noteStyle}>
            {payload.reason}
          </p>
        ) : (
          <p role="note" style={noteStyle}>
            Weekdays with no feed value show a dash. Gaps are never interpolated or carried forward.
          </p>
        )}
        <DataGrid
          columns={PRICE_COLS}
          rows={priceRows}
          rowKey={(r) => r.date}
          density="compact"
          ariaLabel="US Treasury daily par yield curve"
        />
        <div role="status" aria-label="TAUC yield curve totals" style={totalsStyle}>
          {priceRows.length} weekday{priceRows.length === 1 ? "" : "s"} · {observed} observed · {gaps} gap
          {gaps === 1 ? "" : "s"} · par yields in percent · source US Treasury
        </div>
      </div>
    );
  }

  function renderFiscal() {
    if (state === "ok" && payload?.status === "provider_unavailable") {
      return (
        <Empty
          title="Fiscal Data unavailable"
          body={payload.reason ?? "US Fiscal Data did not answer. No rows are shown."}
          icon="!"
          action={
            <button onClick={refetch} className="btn">
              Retry
            </button>
          }
        />
      );
    }
    if (state === "ok" && payload?.status === "input_error") {
      return <Empty title="Check the dataset" body={payload.reason ?? "Unknown dataset."} icon="!" />;
    }
    if (fiscalRows.length === 0) {
      return (
        <Empty
          title={`No ${payload?.dataset_label ?? "Fiscal Data"} rows`}
          body={payload?.reason ?? "Fiscal Data returned no rows for this look-back."}
          icon="⌦"
        />
      );
    }
    const latest = fiscalRows[0];
    const unit = payload?.unit ?? null;
    // The KPI names the category of the newest row: an interest-expense day has several
    // categories, so a bare value would read as the total.
    const latestCaption = `${latest.category ?? payload?.value_label ?? "VALUE"} · ${latest.record_date}`;
    return (
      <div className="u-grid-gap-14">
        <section style={kpiGridStyle} aria-label="Fiscal Data summary">
          <StatCard
            label={payload?.dataset_label ?? "Fiscal Data"}
            value={fmtFiscal(latest.value, unit)}
            caption={latestCaption}
            tone="neutral"
          />
          <StatCard
            label="Records"
            value={String(fiscalRows.length)}
            caption={`SINCE ${payload?.from_date ?? "—"}`}
            tone="neutral"
          />
          <StatCard
            label="Unit"
            value={unit ?? "—"}
            caption="AS PUBLISHED"
            tone="neutral"
          />
          <StatCard
            label="Source"
            value="Fiscal Data"
            caption={state === "ok" ? "LIVE US TREASURY" : "—"}
            tone={state === "ok" ? "positive" : "neutral"}
          />
        </section>
        {payload?.truncated ? (
          <p role="note" style={noteStyle}>
            {payload.truncation_note ??
              "Only the newest records fit the look-back limit; older records are not shown."}
          </p>
        ) : null}
        <DataGrid
          columns={FISCAL_COLS}
          rows={fiscalRows}
          rowKey={(r, i) => `${r.record_date}-${r.category ?? ""}-${i}`}
          density="compact"
          ariaLabel="US Fiscal Data rows"
        />
        <div role="status" aria-label="TAUC Fiscal Data totals" style={totalsStyle}>
          {fiscalRows.length} record{fiscalRows.length === 1 ? "" : "s"} · as of {payload?.as_of ?? "—"} ·
          source US Fiscal Data
        </div>
      </div>
    );
  }

  const viewStatus =
    view === "auctions" || view === "results"
      ? { tone: isLive ? ("positive" as const) : ("warn" as const), label: isLive ? "live" : "model" }
      : feedOk
        ? { tone: "positive" as const, label: "live" }
        : { tone: "warn" as const, label: "no data" };

  const subtitle =
    view === "auctions"
      ? `${actionTag} · ${horizon}d horizon · ${rows.length} auctions`
      : view === "results"
        ? `Results · ${horizon}d · ${resultRows.length} with results`
        : view === "prices"
          ? `Daily par yield curve · ${horizon}d · ${priceRows.length} weekdays`
          : `${payload?.dataset_label ?? "Fiscal Data"} · ${FISCAL_LOOKBACK_DAYS}d look-back`;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Treasury Auction Calendar"
          subtitle={subtitle}
          trailing={
            <FunctionControlGroup>
              <Pill tone={viewStatus.tone} variant="soft">
                {viewStatus.label}
              </Pill>
              <SegmentedControl
                label="VIEW"
                value={view}
                options={VIEW_OPTIONS}
                onChange={setView}
              />
              {view === "auctions" ? (
                <SegmentedControl
                  label="WINDOW"
                  value={action}
                  options={ACTION_OPTIONS}
                  onChange={setAction}
                />
              ) : null}
              {view === "fiscal" ? (
                <SegmentedControl
                  label="DATASET"
                  value={fiscalDataset}
                  options={FISCAL_OPTIONS}
                  onChange={setFiscalDataset}
                />
              ) : (
                <SegmentedControl
                  label="HORIZON"
                  value={horizon}
                  options={HORIZON_OPTIONS}
                  onChange={setHorizon}
                />
              )}
              <LoadStatePill state={state} status={status} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <OfflineBanner
            active={good.usingStoredCopy}
            storedAt={good.storedAt}
            hasStoredCopy={good.shown !== undefined}
            onRetry={refetch}
          />
          {body}
        </PaneBody>
        <PaneFooter>
          <ProvenanceLine
            source={data?.sources?.join(", ") || sourceMode || null}
            asOf={data?.asOf ?? null}
            fetchedAt={data?.fetched_at ?? null}
            cached={isCachedPayload(payload, data?.metadata)}
          />
          <StatusDivider />
          <StatusSection
            label="sources"
            value={data?.sources?.join(", ") || "—"}
          />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection
            label="rows"
            value={view === "prices" ? priceRows.length : view === "fiscal" ? fiscalRows.length : rows.length}
          />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection
            label="window"
            value={view === "fiscal" ? `${FISCAL_LOOKBACK_DAYS}d` : `${horizon}d`}
            tone="accent"
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── helpers ───────────────────────────────────────────────────────── */

const yieldCardOptions = { unit: "%", changeUnit: "pp", digits: 3 } as const;

const TAUC_CSV_COLUMNS: GridCsvColumn<TAUCRow>[] = [
  { key: "auction_date", header: "Auction date", value: (r) => String(r.auction_date ?? "").slice(0, 10) },
  { key: "security_type", header: "Security type", value: (r) => r.security_type ?? "" },
  { key: "term", header: "Term", value: (r) => r.term || r.security_term || "" },
  { key: "cusip", header: "CUSIP", value: (r) => r.cusip ?? "" },
  { key: "offering_amount", header: "Offering amount", value: (r) => (hasSize(r.offering_amount) ? toNum(r.offering_amount) : null) },
  { key: "high_yield", header: "High yield %", value: (r) => numericOrNull(r.high_yield) },
  { key: "bid_to_cover", header: "Bid to cover", value: (r) => numericOrNull(r.bid_to_cover) },
];

/** A finite number from a provider value, or null (never zero for a blank). */
export function numericOrNull(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.replace(/,/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * High-yield history for the LATEST and CHG vs PREV cards: the security type of
 * the most recent auction that has a yield, then its prior auctions of that type.
 * Upcoming auctions carry no yield, so the cards read a dash there.
 */
export function yieldSeriesFromRows(rows: readonly TAUCRow[]): ObsPoint[] {
  const withYield = rows
    .map((r) => ({ row: r, value: numericOrNull(r.high_yield), date: String(r.auction_date ?? "").slice(0, 10) }))
    .filter((item) => item.value != null && item.date.length === 10)
    .sort((a, b) => a.date.localeCompare(b.date));
  const last = withYield[withYield.length - 1];
  if (!last) return [];
  const type = String(last.row.security_type ?? "");
  return withYield
    .filter((item) => String(item.row.security_type ?? "") === type)
    .map((item) => ({ date: item.date, value: item.value }));
}

interface TypeAgg {
  type: string;
  count: number;
  total: number;
}

function aggregateByType(rows: TAUCRow[]): TypeAgg[] {
  const map = new Map<string, TypeAgg>();
  for (const r of rows) {
    const type = String(r.security_type || "Unknown");
    const slot = map.get(type) ?? { type, count: 0, total: 0 };
    slot.count += 1;
    slot.total += toNum(r.offering_amount);
    map.set(type, slot);
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

interface ResultGroup {
  type: string;
  rows: TAUCRow[];
  /** Mean of the numeric bid-to-cover values in the group; null when none is numeric. */
  avgBidToCover: number | null;
}

/** Groups completed auctions by security type; rows keep their (newest-first) order. */
export function groupResults(rows: TAUCRow[]): ResultGroup[] {
  const map = new Map<string, TAUCRow[]>();
  for (const r of rows) {
    const type = String(r.security_type || "Unknown");
    const list = map.get(type) ?? [];
    list.push(r);
    map.set(type, list);
  }
  return [...map.entries()]
    .map(([type, list]) => {
      const ratios = list
        .map((r) => (r.bid_to_cover === undefined || r.bid_to_cover === null || String(r.bid_to_cover).trim() === "" ? NaN : Number(r.bid_to_cover)))
        .filter((n) => Number.isFinite(n));
      const avg = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null;
      return { type, rows: list, avgBidToCover: avg };
    })
    .sort((a, b) => b.rows.length - a.rows.length);
}

/** True when an auction row carries any published result field. */
export function hasAuctionResult(r: TAUCRow): boolean {
  return [r.high_yield, r.high_discount_rate, r.high_investment_rate, r.bid_to_cover].some(
    (v) => v != null && String(v).trim() !== "",
  );
}

interface StatusInfo {
  label: string;
  tone: "positive" | "warn" | "muted";
}

function auctionStatus(r: TAUCRow): StatusInfo {
  if (hasAuctionResult(r)) return { label: "results out", tone: "positive" };
  const d = String(r.auction_date ?? "").slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  if (d && d < today) return { label: "closed", tone: "warn" };
  return { label: "scheduled", tone: "muted" };
}

/**
 * Days until an auction date, as copy. The feed gives a calendar date with no clock time, so
 * the count is in whole days from today (UTC): "today", "tomorrow", "in N days". A past date
 * or an unreadable one returns null rather than a guess.
 */
export function auctionCountdown(dateText: string, nowMs: number = Date.now()): string | null {
  const day = String(dateText ?? "").slice(0, 10);
  const t = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  const today = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00Z`);
  const days = Math.round((t - today) / 86_400_000);
  if (days < 0) return null;
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return `in ${days} days`;
}

function dateKey(r: TAUCRow): number {
  const t = Date.parse(String(r.auction_date ?? ""));
  return Number.isFinite(t) ? t : 0;
}

function hasSize(v: unknown): boolean {
  if (v === null || v === undefined || v === "") return false;
  return Number.isFinite(Number(v));
}

function toNum(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function fmtUsd(v: unknown): string {
  const n = toNum(v);
  const a = Math.abs(n);
  if (a >= 1e12) return `$${(n / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

/** A percent with three decimals (auction yields), or an em dash when the value is missing. */
function fmtPct(v: unknown): string {
  if (v === null || v === undefined || String(v).trim() === "") return "—";
  const n = Number(v);
  return Number.isFinite(n) ? `${n.toFixed(3)}%` : "—";
}

/** A bid-to-cover ratio with two decimals, or an em dash. */
function fmtRatio(v: unknown): string {
  if (v === null || v === undefined || String(v).trim() === "") return "—";
  const n = Number(v);
  return Number.isFinite(n) ? `${n.toFixed(2)}x` : "—";
}

/** A Fiscal Data amount: a missing value is an em dash, never zero. Millions are scaled to USD. */
function fmtFiscal(v: number | null | undefined, unit: string | null): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const usd = unit === "USD millions" ? v * 1e6 : v;
  return fmtUsd(usd);
}

/* ── styles (tokens only) ──────────────────────────────────────────── */

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const noteStyle: CSSProperties = {
  border: "1px solid var(--grid-color)",
  borderLeft: "3px solid var(--accent)",
  padding: "8px 10px",
  fontSize: "var(--font-size-md)",
  color: "var(--text-mute)",
};

const groupHeadStyle: CSSProperties = {
  margin: "4px 0 0",
  fontSize: "var(--font-size-md)",
  fontWeight: 600,
  color: "var(--text-primary)",
};

const linkStyle: CSSProperties = {
  color: "var(--accent)",
  fontSize: "var(--font-size-sm)",
  fontFamily: "JetBrains Mono, monospace",
};

const chipRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
};

const toolbarRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  flexWrap: "wrap",
};

const chipLabelStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  letterSpacing: 1,
  color: "var(--text-mute)",
};

function chipStyle(active: boolean): CSSProperties {
  return {
    fontSize: "var(--font-size-sm)",
    fontFamily: "JetBrains Mono, monospace",
    fontVariantNumeric: "tabular-nums",
    padding: "2px 8px",
    borderRadius: 999,
    border: `1px solid ${active ? "var(--accent)" : "var(--grid-color)"}`,
    background: "transparent",
    color: active ? "var(--text-primary)" : "var(--text-mute)",
    cursor: "pointer",
  };
}

const totalsStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 10,
  borderTop: "1px solid var(--grid-color)",
  paddingTop: 8,
  fontSize: "var(--font-size-md)",
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-mute)",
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
