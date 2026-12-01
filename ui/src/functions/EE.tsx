/**
 * EE — Earnings & Estimates.
 *
 * Historical EPS actual vs consensus + surprise % from Finnhub/yfinance.
 * Header: history segmented control + live mode + status + refresh.
 * Body: KPI ribbon (last actual, last estimate, last surprise %, beat rate)
 * + earnings grid with surprise DeltaChip + source pill.
 */
import { useMemo, type CSSProperties } from "react";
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
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { envelopeAsOf } from "@/sheet/stamp";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { ProviderHealthStrip } from "./awareness/ProviderHealthStrip";
import type { AwarenessMeta, DatasetFreshness } from "./awareness/types";
import { dateStatusOf, isHttpUrl, timeLabel } from "./awareness/cal-format";
import "@/styles/awareness-cal.css";

interface EERow {
  symbol?: string;
  period?: string | null;
  date?: string | null;
  actual?: number | null;
  estimate?: number | null;
  surprisePercent?: number | null;
  source_mode?: string;
  /** Awareness v2: time of day, date status, derived-from-filing flag, filing link, per-field sources. */
  time_of_day?: string | null;
  date_status?: string | null;
  eps_actual_derived?: boolean | null;
  sec_url?: string | null;
  value_sources?: Record<string, string> | null;
}

interface EEData {
  status?: string;
  rows?: EERow[];
  earnings?: unknown;
  calendar?: unknown;
  earnings_dates?: unknown;
  methodology?: string;
  field_dictionary?: Record<string, unknown>;
  next_report?: {
    date?: string | null;
    estimate?: number | null;
    status?: string;
    date_status?: string | null;
  } | null;
  meta?: AwarenessMeta;
  dataset_freshness?: DatasetFreshness[] | null;
}

const HISTORY_OPTIONS = [
  { value: 4, label: "4q" },
  { value: 8, label: "8q" },
  { value: 12, label: "12q" },
  { value: 20, label: "20q" },
] as const;
const HISTORY_IDS = HISTORY_OPTIONS.map((o) => o.value);

const LIVE_OPTIONS = [
  { value: "live", label: "Live" },
  { value: "model", label: "Model" },
] as const;
const LIVE_IDS = LIVE_OPTIONS.map((o) => o.value);
type LiveMode = (typeof LIVE_OPTIONS)[number]["value"];

export function EEPane({ code, symbol }: FunctionPaneProps) {
  const [history, setHistory] = usePersistentOption<number>(
    "showme.ee.history",
    HISTORY_IDS,
    8,
  );
  const [mode, setMode] = usePersistentOption<LiveMode>(
    "showme.ee.mode",
    LIVE_IDS,
    "live",
  );
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY"]);
  const { state, data, error, refetch } = useFunction<EEData>({
    code,
    symbol: effectiveSymbol,
    params: { history, reference: mode !== "live" },
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const rows: EERow[] = useMemo(
    () => (payload?.rows ?? []) as EERow[],
    [payload?.rows],
  );

  const stats = useMemo(() => deriveStats(rows), [rows]);
  const nextReportDate = payload?.next_report?.date ?? null;
  const nextReportLabel = dateStatusOf(payload?.next_report?.date_status, null)?.label ?? null;
  const status = payload?.status ?? "—";
  const isUnavailable =
    rows.length > 0 &&
    rows[0]?.period === "provider_unavailable";
  // Honesty (F6): the placeholder path keeps data.status="ok" but stamps
  // metadata.fallback=True and the shared envelope reports
  // provider_unavailable. A green "live" pill over a placeholder row is a
  // false live claim — fold both signals into isLive and label honestly.
  const isLive =
    state === "ok" &&
    status === "ok" &&
    !isUnavailable &&
    data?.status !== "provider_unavailable";
  const pillLabel = isLive ? "live" : isUnavailable ? "unavailable" : status;
  const realRowCount = useMemo(
    () => rows.filter((r) => r.period !== "provider_unavailable").length,
    [rows],
  );
  const sheetSource = useMemo(
    () => ({
      sourceCode: "EE",
      title: `Earnings & Estimates — ${effectiveSymbol || "—"}`,
      asOf: envelopeAsOf(data) ?? null,
    }),
    [effectiveSymbol, data],
  );

  const COLS: DataGridColumn<EERow>[] = useMemo(
    () => [
      {
        key: "period",
        sortValue: (r) => r.period ?? r.date ?? null,
        header: "Period",
        width: 124,
        render: (r) => {
          const dateStatus = dateStatusOf(r.date_status, null);
          return (
            <span>
              <span style={monoPrimaryStyle}>{String(r.period ?? r.date ?? "—").slice(0, 16)}</span>
              {dateStatus ? (
                <span className={`aw-state aw-state--${dateStatus.tone}`} data-date-status={r.date_status ?? undefined}>
                  {dateStatus.label}
                </span>
              ) : null}
              {timeLabel(r.time_of_day) ? <span className="aw-cal__note">{timeLabel(r.time_of_day)}</span> : null}
            </span>
          );
        },
      },
      {
        key: "estimate",
        header: "Estimate",
        numeric: true,
        width: 104,
        render: (r) => (
          <span>
            <span style={monoMutedStyle}>{fmtEps(r.estimate)}</span>
            {r.value_sources?.eps_estimate ? (
              <span className="aw-cal__note">estimate: {r.value_sources.eps_estimate}</span>
            ) : null}
          </span>
        ),
      },
      {
        key: "actual",
        header: "Actual",
        numeric: true,
        width: 104,
        render: (r) => (
          <span>
            <span style={monoStrongStyle}>{fmtEps(r.actual)}</span>
            {r.eps_actual_derived === true ? (
              <span className="aw-cal__note" title="EPS actual derived from the filing">
                derived from filing
              </span>
            ) : null}
          </span>
        ),
      },
      {
        key: "surprisePercent",
        header: "Surprise",
        numeric: true,
        width: 104,
        render: (r) =>
          typeof r.surprisePercent === "number" &&
          Number.isFinite(r.surprisePercent) ? (
            <DeltaChip value={r.surprisePercent} format="percent" fractionDigits={2} />
          ) : (
            <span className="u-text-mute">—</span>
          ),
      },
      {
        key: "source_mode",
        header: "Source",
        width: 200,
        render: (r) => (
          <span>
            {r.source_mode ? (
              <Pill
                tone={
                  r.source_mode.includes("unavailable")
                    ? "warn"
                    : r.source_mode.includes("finnhub") ||
                        r.source_mode.includes("yfinance")
                      ? "accent"
                      : "muted"
                }
                variant="soft"
                withDot={false}
              >
                {r.source_mode}
              </Pill>
            ) : (
              <span className="u-text-mute">—</span>
            )}
            {isHttpUrl(r.sec_url) ? (
              <a
                href={r.sec_url!.trim()}
                target="_blank"
                rel="noopener noreferrer"
                className="aw-ern__sec"
              >
                SEC
              </a>
            ) : null}
          </span>
        ),
      },
    ],
    [],
  );

  const body = !effectiveSymbol ? (
    <Empty title="Pick a symbol" body="EE needs an equity ticker." icon="⌖" />
  ) : state === "loading" || state === "idle" ? (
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
  ) : isUnavailable || rows.length === 0 ? (
    <Empty
      title={isUnavailable ? "Provider unavailable" : "No earnings history"}
      body={
        isUnavailable
          ? "Earnings calendar feed is unavailable for this symbol."
          : mode !== "live"
            ? "Model mode carries no earnings figures. Switch MODE to live."
            : "Switch mode to live or pick another ticker."
      }
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : (
    <div className="u-grid-gap-14">
      <section style={kpiGridStyle} aria-label="EE KPI ribbon">
        <StatCard
          label="Last actual"
          value={fmtEps(stats.lastActual)}
          caption={stats.lastPeriod ?? "—"}
          tone="neutral"
          trend={stats.actualTrend}
        />
        <StatCard
          label="Last estimate"
          value={fmtEps(stats.lastEstimate)}
          caption="CONSENSUS"
          tone="neutral"
        />
        <StatCard
          label="Last surprise"
          value={
            stats.lastSurprise != null
              ? `${stats.lastSurprise >= 0 ? "+" : ""}${stats.lastSurprise.toFixed(2)}%`
              : "—"
          }
          caption="vs ESTIMATE"
          tone={
            stats.lastSurprise == null
              ? "neutral"
              : stats.lastSurprise >= 0
                ? "positive"
                : "negative"
          }
          trend={stats.surpriseTrend}
        />
        <StatCard
          label="Beat rate"
          value={
            stats.beatRate != null ? `${(stats.beatRate * 100).toFixed(0)}%` : "—"
          }
          caption={`${stats.beatCount}/${stats.surpriseCount} BEAT`}
          tone={
            stats.beatRate == null
              ? "neutral"
              : stats.beatRate >= 0.5
                ? "positive"
                : "negative"
          }
        />
      </section>
      <DataGrid
        columns={COLS}
        rows={rows}
        rowKey={(r, i) => `${r.period ?? ""}-${r.date ?? ""}-${i}`}
        density="compact"
        ariaLabel="EE earnings history"
        sheetSource={sheetSource}
      />
    </div>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Earnings & Estimates — ${effectiveSymbol || ""}`}
          subtitle={`${effectiveSymbol || "—"} · ${realRowCount} quarters`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {realRowCount} q
              </Pill>
              <Pill tone={isLive ? "positive" : "warn"} variant="soft">
                {pillLabel}
              </Pill>
              <SegmentedControl
                label="HIST"
                value={history}
                options={HISTORY_OPTIONS}
                onChange={setHistory}
              />
              <SegmentedControl
                label="MODE"
                value={mode}
                options={LIVE_OPTIONS}
                onChange={setMode}
              />
              <LoadStatePill state={state} status={status} />

            </FunctionControlGroup>
          }
        />
        <ProviderHealthStrip
          providers={payload?.meta?.providers}
          feedHealth={payload?.meta?.feed_health}
          generatedAt={payload?.meta?.generated_at}
          datasets={payload?.dataset_freshness}
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection
            label="sources"
            value={data?.sources?.join(", ") || "—"}
          />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection label="rows" value={rows.length} />
          <StatusDivider />
          <StatusSection
            label="next report"
            value={
              nextReportDate
                ? `${nextReportDate}${nextReportLabel ? ` · ${nextReportLabel}` : ""}`
                : "—"
            }
          />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection label="history" value={history} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

interface EEStats {
  lastActual: number | null;
  lastEstimate: number | null;
  lastSurprise: number | null;
  lastPeriod: string | null;
  beatCount: number;
  surpriseCount: number;
  beatRate: number | null;
  actualTrend: number[];
  surpriseTrend: number[];
}

function deriveStats(rows: EERow[]): EEStats {
  // EE#1: "last reported" means the newest row that carries an actual EPS.
  // The provider's not-yet-reported quarter has actual=null and must never
  // stand in for the last actual, its estimate or its surprise.
  const reported = rows.filter((r) => typeof r.actual === "number");
  const last = reported[0];
  const surpriseList = rows
    .map((r) => (typeof r.surprisePercent === "number" ? r.surprisePercent : null))
    .filter((v): v is number => v != null && Number.isFinite(v));
  const actuals = rows
    .map((r) => (typeof r.actual === "number" ? r.actual : null))
    .filter((v): v is number => v != null && Number.isFinite(v));
  const beatCount = surpriseList.filter((v) => v > 0).length;
  return {
    lastActual: typeof last?.actual === "number" ? last.actual : null,
    lastEstimate: typeof last?.estimate === "number" ? last.estimate : null,
    lastSurprise:
      typeof last?.surprisePercent === "number" ? last.surprisePercent : null,
    lastPeriod: (last?.period ?? last?.date ?? null) as string | null,
    beatCount,
    surpriseCount: surpriseList.length,
    beatRate: surpriseList.length ? beatCount / surpriseList.length : null,
    actualTrend: actuals.slice(0, 22).reverse(),
    surpriseTrend: surpriseList.slice(0, 22).reverse(),
  };
}

function fmtEps(v: unknown): string {
  if (v == null) return "—";
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "—";
  return `$${n.toFixed(2)}`;
}

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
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
