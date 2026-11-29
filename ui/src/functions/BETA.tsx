/**
 * BETA — CAPM beta vs benchmark.
 *
 * Header: benchmark + headline window + rolling-history window controls
 * (persisted) + status pill + refresh.
 * Body: beta / R² / correlation / samples headline cards for the selected
 * window, an inline-SVG rolling-beta sparkline, and the full per-window
 * regression table.
 *
 * Honesty: the benchmark control is sent to the backend and the caption
 * shows the benchmark the payload reports (never a hard-coded default).
 * provider_unavailable / input_required reasons are surfaced verbatim; the
 * backend no longer emits a seeded baseline, so there is no baseline branch.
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
  Pill,
  Skeleton,
  Sparkline,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { formatNumberPlain } from "@/lib/format";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import {
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  type GridCsvColumn,
} from "@/design-system/grid-csv";
import { Heatmap } from "@/viz";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

interface BetaWindowRow {
  window?: string;
  window_days?: number;
  beta?: number;
  alpha?: number;
  r_squared?: number;
  correlation?: number;
  samples?: number;
  annualized_volatility_target?: number;
  annualized_volatility_bench?: number;
}

interface BetaHistoryPoint {
  date?: string;
  beta?: number;
  rolling_window?: number;
  samples?: number;
}

interface BetaGrid {
  horizon_labels?: string[];
  dates?: string[];
  values?: (number | null)[][];
  step_days?: number;
  observations?: number;
  as_of?: string | null;
}

interface BetaData {
  status?: string;
  reason?: string;
  benchmark?: string;
  rows?: BetaWindowRow[];
  history?: BetaHistoryPoint[];
  beta_grid?: BetaGrid;
  methodology?: string;
}

/** Market proxies offered in the benchmark control; the first is the
 *  manifest default (^GSPC). */
const BENCHMARK_OPTIONS = [
  { value: "^GSPC", label: "^GSPC" },
  { value: "SPY", label: "SPY" },
  { value: "QQQ", label: "QQQ" },
  { value: "IWM", label: "IWM" },
] as const;
const BENCHMARK_IDS = BENCHMARK_OPTIONS.map((o) => o.value);

const WINDOW_OPTIONS = [
  { value: "1Y", label: "1Y" },
  { value: "2Y", label: "2Y" },
  { value: "5Y", label: "5Y" },
] as const;
const WINDOW_IDS = WINDOW_OPTIONS.map((o) => o.value);

const ROLLING_OPTIONS = [
  { value: 30, label: "30d" },
  { value: 60, label: "60d" },
  { value: 90, label: "90d" },
  { value: 120, label: "120d" },
] as const;
const ROLLING_IDS = ROLLING_OPTIONS.map((o) => o.value);

export function BetaPane({ code, symbol }: FunctionPaneProps) {
  const [window, setWindow] = usePersistentOption<string>(
    "showme.beta.window",
    WINDOW_IDS,
    "1Y",
  );
  const [rolling, setRolling] = usePersistentOption<number>(
    "showme.beta.rolling",
    ROLLING_IDS,
    60,
  );
  const [benchmark, setBenchmark] = usePersistentOption<string>(
    "showme.beta.benchmark",
    BENCHMARK_IDS,
    "^GSPC",
  );
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY", "ETF", "INDEX"]);
  const { state, data, error, refetch } = useFunction<BetaData>({
    code,
    symbol: effectiveSymbol,
    params: { rolling_window: rolling, benchmark },
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const status = payload?.status ?? "—";
  const isLive = state === "ok" && status === "ok";
  const warnings = data?.warnings ?? [];
  // Benchmark the figures were regressed against: the payload's echo wins,
  // the requested control value covers the pre-response state.
  const shownBenchmark = payload?.benchmark ?? benchmark;
  const rows: BetaWindowRow[] = useMemo(() => payload?.rows ?? [], [payload]);
  const selected = rows.find((r) => r.window === window) ?? rows[0];
  const history = useMemo(() => payload?.history ?? [], [payload]);
  const historyValues = useMemo(
    () =>
      history
        .map((h) => h.beta)
        .filter((v): v is number => typeof v === "number"),
    [history],
  );
  // The backend reports r_squared (= correlation² for the single-factor fit);
  // fall back to correlation² only for payloads that omit it.
  const rSquared =
    typeof selected?.r_squared === "number"
      ? selected.r_squared
      : typeof selected?.correlation === "number"
        ? selected.correlation * selected.correlation
        : null;

  // CSV export of the per-window regression table — RAW payload numbers.
  const csvColumns = useMemo<GridCsvColumn<BetaWindowRow>[]>(
    () => [
      { key: "window", header: "Window", value: (r) => r.window ?? "" },
      { key: "window_days", header: "Window days", value: (r) => r.window_days ?? "" },
      { key: "beta", header: "Beta", value: (r) => r.beta ?? "" },
      {
        key: "correlation",
        header: "Correlation",
        value: (r) => r.correlation ?? "",
      },
      { key: "samples", header: "Samples", value: (r) => r.samples ?? "" },
      {
        key: "annualized_volatility_target",
        header: "Ann vol target",
        value: (r) => r.annualized_volatility_target ?? "",
      },
      {
        key: "annualized_volatility_bench",
        header: "Ann vol bench",
        value: (r) => r.annualized_volatility_bench ?? "",
      },
    ],
    [],
  );

  const exportCsv = () => {
    const csv = buildGridCsv(csvColumns, rows);
    downloadGridCsv(
      gridCsvFilename(`beta-${effectiveSymbol || "windows"}`),
      csv,
    );
  };

  const body = !effectiveSymbol ? (
    <Empty title="Pick a symbol" body="BETA needs a ticker to regress." icon="⌖" />
  ) : state === "loading" || state === "idle" ? (
    <div className="u-grid-gap-8">
      <Skeleton height={56} />
      <Skeleton height={72} />
      <Skeleton height={140} />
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
  ) : status === "provider_unavailable" || status === "input_required" ? (
    <Empty
      title="Beta unavailable"
      body={payload?.reason ?? status}
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : !selected || typeof selected.beta !== "number" ? (
    <Empty
      title="No beta computed"
      body="Provider returned no overlapping return history for this symbol."
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : (
    <div className="u-grid-gap-14">
      {warnings.length > 0 && (
        <div style={noteStyle} role="note">
          {warnings.map((w, i) => (
            <span key={i}>{w}</span>
          ))}
        </div>
      )}
      <section style={kpiGridStyle} aria-label="BETA headline cards">
        <StatCard
          label={`Beta (${selected.window ?? window})`}
          value={fmtNum(selected.beta, 2)}
          caption={`vs ${shownBenchmark} · simple daily returns`}
          tone={selected.beta >= 1 ? "positive" : "neutral"}
        />
        <StatCard
          label={`R² (${selected.window ?? window})`}
          value={rSquared == null ? "—" : fmtNum(rSquared, 3)}
          caption="correlation² — fit quality"
          tone="neutral"
        />
        <StatCard
          label="Correlation"
          value={
            typeof selected.correlation === "number"
              ? fmtNum(selected.correlation, 2)
              : "—"
          }
          caption={`samples ${selected.samples ?? "—"}`}
          tone="neutral"
        />
        <StatCard
          label="Ann. vol (target / bench)"
          value={`${fmtPct(selected.annualized_volatility_target)} / ${fmtPct(selected.annualized_volatility_bench)}`}
          caption="annualized σ of daily returns"
          tone="neutral"
        />
      </section>
      <section aria-label="Rolling beta sparkline">
        <SectionTitle>Rolling beta — trailing history</SectionTitle>
        {historyValues.length > 1 ? (
          <div style={sparkWrapStyle}>
            <Sparkline
              values={historyValues}
              width={420}
              height={64}
              tone="accent"
              ariaLabel="Rolling beta history sparkline"
            />
            <span className="u-text-mute" style={sparkMetaStyle}>
              {historyValues.length} points · window {history[0]?.rolling_window ?? rolling}d ·
              last {fmtNum(historyValues[historyValues.length - 1], 2)} · min{" "}
              {fmtNum(Math.min(...historyValues), 2)} · max{" "}
              {fmtNum(Math.max(...historyValues), 2)}
            </span>
          </div>
        ) : (
          <span className="u-text-mute">No rolling beta history returned.</span>
        )}
      </section>
      <BetaHorizonGrid grid={payload?.beta_grid} benchmark={payload?.benchmark} />
      <WindowTable rows={rows} />
    </div>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`CAPM Beta — ${effectiveSymbol || ""}`}
          subtitle={`${effectiveSymbol || "—"} · β = cov(rᵢ, rₘ) / var(rₘ)`}
          trailing={
            <FunctionControlGroup>
              <Pill tone={isLive ? "positive" : "warn"} variant="soft">
                {isLive ? "live" : status}
              </Pill>
              <SegmentedControl
                label="BENCH"
                value={benchmark}
                options={BENCHMARK_OPTIONS}
                onChange={setBenchmark}
                title="Benchmark index the beta is regressed against"
              />
              <SegmentedControl
                label="WINDOW"
                value={window}
                options={WINDOW_OPTIONS}
                onChange={setWindow}
                title="Headline regression window"
              />
              <SegmentedControl
                label="ROLLING"
                value={rolling}
                options={ROLLING_OPTIONS}
                onChange={setRolling}
                title="Rolling history window (days)"
              />
              <button
                type="button"
                className="btn"
                onClick={exportCsv}
                disabled={rows.length === 0}
                title="Download CSV"
                aria-label={`Download ${rows.length} regression windows as CSV`}
              >
                CSV
              </button>
              <LoadStatePill state={state} status={status} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "—"} />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection label="benchmark" value={shownBenchmark} tone="accent" />
          <StatusDivider />
          <StatusSection label="window" value={window} tone="accent" />
          <StatusDivider />
          <StatusSection label="rolling" value={`${rolling}d`} tone="accent" />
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

/* ── per-window regression table ───────────────────────────────────── */

function WindowTable({ rows }: { rows: BetaWindowRow[] }) {
  const COLS: DataGridColumn<BetaWindowRow>[] = useMemo(
    () => [
      {
        key: "window",
        header: "Window",
        width: 90,
        render: (r) => <span style={monoPrimaryStyle}>{r.window ?? "—"}</span>,
      },
      {
        key: "beta",
        header: "Beta",
        numeric: true,
        width: 90,
        render: (r) => (
          <span style={monoStrongStyle}>
            {typeof r.beta === "number" ? fmtNum(r.beta, 2) : "—"}
          </span>
        ),
      },
      {
        key: "correlation",
        header: "Corr",
        numeric: true,
        width: 84,
        render: (r) => (
          <span style={monoMutedStyle}>
            {typeof r.correlation === "number" ? fmtNum(r.correlation, 2) : "—"}
          </span>
        ),
      },
      {
        key: "samples",
        header: "Samples",
        numeric: true,
        width: 90,
        render: (r) => (
          <span style={monoMutedStyle}>{r.samples ?? "—"}</span>
        ),
      },
      {
        key: "annualized_volatility_target",
        header: "Ann vol target",
        numeric: true,
        width: 120,
        render: (r) => <span style={monoMutedStyle}>{fmtPct(r.annualized_volatility_target)}</span>,
      },
      {
        key: "annualized_volatility_bench",
        header: "Ann vol bench",
        numeric: true,
        width: 120,
        render: (r) => <span style={monoMutedStyle}>{fmtPct(r.annualized_volatility_bench)}</span>,
      },
    ],
    [],
  );
  if (!rows.length) return null;
  return (
    <DataGrid
      columns={COLS}
      rows={rows}
      rowKey={(r) => r.window ?? String(r.window_days)}
      density="compact"
      ariaLabel="Beta by regression window"
    />
  );
}

/* ── formatting + styles ───────────────────────────────────────────── */

function fmtNum(v: number, digits: number): string {
  if (!Number.isFinite(v)) return "—";
  return formatNumberPlain(v, digits);
}

function fmtPct(v: unknown): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "—";
  return `${(n * 100).toFixed(1)}%`;
}

/**
 * SURFCMP: beta by trailing horizon (rows) and month-spaced end date (columns), against
 * the same benchmark as the headline beta. A cell without enough history is a gap.
 */
function BetaHorizonGrid({ grid, benchmark }: { grid: BetaGrid | undefined; benchmark?: string }) {
  const labels = grid?.horizon_labels ?? [];
  const dates = grid?.dates ?? [];
  const values = grid?.values ?? [];
  if (labels.length === 0 || dates.length === 0 || values.length !== labels.length) return null;
  const finiteValues = values.flat().filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (finiteValues.length === 0) return null;
  return (
    <section aria-label="Beta by horizon and end date">
      <Heatmap
        title="Beta by horizon and end date"
        subtitle={`Trailing-window beta versus ${benchmark ?? "the benchmark"}, sampled every ${grid?.step_days ?? 21} trading days. Blank cells lack enough history.`}
        rows={labels}
        cols={dates}
        values={values}
        scale="sequential"
        valueFormat={{ decimals: 2 }}
        height={180}
        source="Daily simple returns (Yahoo daily close)"
        asOf={grid?.as_of ?? undefined}
        exportName="beta-horizon-grid"
      />
    </section>
  );
}

function SectionTitle({ children }: { children: string }) {
  return (
    <div
      style={{
        fontSize: "var(--font-size-2xs)",
        letterSpacing: "0.08em",
        color: "var(--text-mute)",
        marginBottom: 6,
        textTransform: "uppercase",
      }}
    >
      {children}
    </div>
  );
}

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
  gap: 10,
};

const noteStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "6px 10px",
  border: "1px solid var(--warn-soft)",
  borderRadius: 4,
  color: "var(--text-secondary)",
  fontSize: "var(--font-size-md)",
};

const sparkWrapStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
};

const sparkMetaStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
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
  color: "var(--text-secondary)",
};
