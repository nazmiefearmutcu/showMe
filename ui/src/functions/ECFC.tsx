/**
 * ECFC — Economic forecasts.
 *
 * IMF/OECD-style multi-indicator multi-year forecast table for a given country.
 * Header SegmentedControl picks the country; KPI ribbon renders the backend's
 * `cards` array; DataGrid lists every (indicator, year) row with units and
 * source-mode chips. Growth/inflation indicators show their value as a delta
 * chip so the table reads as "policy-relevant deltas" not raw numbers.
 */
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
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

const COUNTRIES = [
  { value: "USA", label: "USA" },
  { value: "EUR", label: "EUR" },
  { value: "GBR", label: "GBR" },
  { value: "TUR", label: "TUR" },
  { value: "CHN", label: "CHN" },
  { value: "JPN", label: "JPN" },
  { value: "BRA", label: "BRA" },
  { value: "IND", label: "IND" },
] as const;
const COUNTRY_IDS = COUNTRIES.map((c) => c.value);

// Indicators whose `forecast_value` should be read as a signed delta (growth %).
const DELTA_INDICATORS = new Set(["NGDP_RPCH", "PCPIPCH"]);

// Two views of the same country: the IMF WEO table, and the yield implied move per maturity.
const VIEW_IDS = ["forecasts", "yield"] as const;
type EcfcView = (typeof VIEW_IDS)[number];
const VIEW_TABS: { id: EcfcView; label: string }[] = [
  { id: "forecasts", label: "IMF forecasts" },
  { id: "yield", label: "Yield implied move" },
];

interface EcfcYieldRow {
  country?: string;
  maturity?: string | null;
  current_yield?: number | null;
  forecast_yield?: number | null;
  implied_move_bp?: number | null;
  status?: string;
  reason?: string | null;
}

interface EcfcForecastSource {
  source?: string;
  configured?: boolean;
  state?: string;
  needs?: string;
  reason?: string;
}

interface EcfcYieldForecast {
  status?: string;
  source?: string | null;
  forecast_sources?: EcfcForecastSource[];
  formula?: string;
  as_of?: string | null;
  base_maturity?: string | null;
  reason?: string | null;
  rows?: EcfcYieldRow[];
}

interface EcfcRow {
  country?: string;
  indicator?: string;
  metric?: string;
  year?: number | string;
  forecast_value?: number | string | null;
  unit?: string;
  source_mode?: string;
}

interface EcfcCard {
  label?: string;
  value?: number | string | null;
}

interface EcfcPayload {
  country?: string;
  rows?: EcfcRow[];
  series?: EcfcRow[];
  cards?: EcfcCard[];
  status?: string;
  data_state?: string;
  reason?: string;
  next_actions?: string[];
  methodology?: string;
  field_dictionary?: Record<string, string>;
  source_mode?: string;
  yield_forecast?: EcfcYieldForecast;
}

export function ECFCPane({ code }: FunctionPaneProps) {
  const [country, setCountry] = usePersistentOption(
    "showme.ecfc.country",
    COUNTRY_IDS,
    "USA",
  );
  const [view, setView] = usePersistentOption<EcfcView>(
    "showme.ecfc.view",
    VIEW_IDS,
    "forecasts",
  );

  const { state, data, error, refetch } = useFunction<EcfcPayload>({
    code,
    params: { country },
  });
  // The yield view is its own request (policy-futures ladder only), fired when its tab opens.
  const yieldQuery = useFunction<EcfcPayload>({
    code,
    params: { country, view: "yield" },
    enabled: view === "yield",
  });

  const payload = data?.data ?? {};
  const rows = useMemo<EcfcRow[]>(
    () => normalizeRows(payload.rows ?? payload.series),
    [payload.rows, payload.series],
  );
  const cards = useMemo<EcfcCard[]>(
    () => (Array.isArray(payload.cards) ? payload.cards : []),
    [payload.cards],
  );
  const sourceMode = payload.source_mode ?? data?.sources?.[0] ?? "—";

  const indicatorCount = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) {
      if (row.indicator) set.add(String(row.indicator));
    }
    return set.size;
  }, [rows]);

  const yearCount = useMemo(() => {
    const set = new Set<number>();
    for (const row of rows) {
      const y = toYear(row.year);
      if (y != null) set.add(y);
    }
    return set.size;
  }, [rows]);

  // Availability is folded into the "live" state: an HTTP-200
  // `provider_unavailable` envelope must never light the green live pill.
  const providerUnavailable =
    payload.status === "provider_unavailable" ||
    payload.data_state === "provider_unavailable";
  const isLive = state === "ok" && !providerUnavailable;
  const providerReason =
    (typeof payload.reason === "string" && payload.reason) ||
    (Array.isArray(data?.warnings) ? data.warnings[0] : undefined) ||
    "The IMF DataMapper feed is momentarily unreachable — retry in a moment.";

  const COLS: DataGridColumn<EcfcRow>[] = useMemo(
    () => [
      {
        key: "metric",
        header: "Indicator",
        render: (row) => (
          <span style={metricCellStyle}>
            <span style={metricNameStyle}>{row.metric ?? row.indicator ?? "—"}</span>
            {row.indicator && (
              <span style={metricCodeStyle}>{row.indicator}</span>
            )}
          </span>
        ),
      },
      {
        key: "indicator",
        header: "Series",
        width: 132,
        render: (row) => (
          <Pill tone="muted" variant="soft" withDot={false}>
            {row.indicator ?? "—"}
          </Pill>
        ),
      },
      {
        key: "year",
        header: "Year",
        width: 72,
        numeric: true,
        render: (row) => (
          <span style={yearCellStyle}>{toYear(row.year) ?? "—"}</span>
        ),
      },
      {
        key: "forecast_value",
        header: "Forecast",
        width: 128,
        numeric: true,
        render: (row) => <ForecastCell row={row} />,
      },
      {
        key: "source_mode",
        header: "Source",
        width: 168,
        render: (row) => (
          <Pill
            tone={row.source_mode === "imf_oecd" ? "positive" : "muted"}
            variant="soft"
            withDot={false}
          >
            {row.source_mode ?? "—"}
          </Pill>
        ),
      },
    ],
    [],
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Economic forecasts"
          subtitle={`${country} · ${indicatorCount || rows.length} indicator${indicatorCount === 1 ? "" : "s"} · ${yearCount || 0} year${yearCount === 1 ? "" : "s"}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {indicatorCount} ind
              </Pill>
              <Pill
                tone={sourceMode === "imf_oecd" ? "positive" : "muted"}
                variant="soft"
                withDot={false}
              >
                {sourceMode}
              </Pill>
              <Pill tone={isLive ? "positive" : "warn"} variant="soft">
                {isLive ? "live" : providerUnavailable ? "provider unavailable" : state}
              </Pill>
              <SegmentedControl
                label="COUNTRY"
                value={country}
                options={COUNTRIES}
                onChange={setCountry}
              />
              <LoadStatePill state={state} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <Tabs
            items={VIEW_TABS}
            active={view}
            onChange={(id) => setView(id as EcfcView)}
            variant="segmented"
            ariaLabel="ECFC views"
          />
          {view === "yield" ? (
            <YieldForecastPanel
              yieldForecast={yieldQuery.data?.data?.yield_forecast}
              country={country}
              loading={yieldQuery.state === "loading" || yieldQuery.state === "idle"}
              requestFailed={yieldQuery.state === "error"}
              errorMessage={yieldQuery.error?.message}
              onRetry={yieldQuery.refetch}
            />
          ) : state === "loading" || state === "idle" ? (
            <div className="u-grid-gap-12">
              <Skeleton height={88} />
              <Skeleton height={240} />
            </div>
          ) : state === "error" ? (
            <Empty
              title="Forecast load failed"
              body={error?.message ?? "—"}
              icon="!"
              action={
                <button onClick={refetch} className="btn btn--accent">
                  Retry
                </button>
              }
            />
          ) : providerUnavailable ? (
            <Empty
              title="Forecast provider unavailable"
              body={providerReason}
              icon="!"
              action={
                <button onClick={refetch} className="btn btn--accent">
                  Retry
                </button>
              }
            />
          ) : rows.length === 0 ? (
            <Empty
              title="No forecast rows"
              body={`No forecast data for ${country} in the current view.`}
              action={
                null
              }
            />
          ) : (
            <div className="u-grid-gap-14">
              <KPIRibbon cards={cards} country={country} />
              <DataGrid
                columns={COLS}
                rows={rows}
                rowKey={(row, i) =>
                  `${row.country ?? ""}-${row.indicator ?? ""}-${row.year ?? ""}-${i}`
                }
                density="compact"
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
          <StatusSection label="country" value={country} tone="accent" />
          <StatusDivider />
          <StatusSection label="rows" value={rows.length} />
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

/**
 * Signed-tone policy per IMF metric label. Sign tone ONLY where "higher is
 * good" (growth, fiscal balance, current account); unemployment and debt are
 * inverse (higher = worse); inflation / GDP levels carry no inherent good or
 * bad — they stay neutral so the ribbon never paints a bad number green.
 */
const CARD_POLARITY: Record<string, "sign" | "inverse" | "neutral"> = {
  "Real GDP growth": "sign",
  Inflation: "neutral",
  "Unemployment rate": "inverse",
  "Fiscal balance": "sign",
  "Government debt": "inverse",
  "Current account": "sign",
  GDP: "neutral",
};

function cardTone(
  label: string | undefined,
  n: number | null,
): "positive" | "negative" | "neutral" {
  if (n == null) return "neutral";
  const polarity = CARD_POLARITY[label ?? ""] ?? "neutral";
  if (polarity === "neutral" || n === 0) return "neutral";
  const higher = n > 0 ? "positive" : "negative";
  if (polarity === "sign") return higher;
  return higher === "positive" ? "negative" : "positive";
}

function KPIRibbon({
  cards,
  country,
}: {
  cards: EcfcCard[];
  country: string;
}) {
  if (cards.length === 0) {
    return (
      <section style={kpiGridStyle} aria-label="ECFC KPI ribbon">
        <StatCard
          label="Country"
          value={country}
          caption="NO CARDS RETURNED"
          tone="neutral"
        />
      </section>
    );
  }
  return (
    <section style={kpiGridStyle} aria-label="ECFC KPI ribbon">
      {cards.map((card, i) => {
        const n = numeric(card.value);
        const tone = cardTone(card.label, n);
        return (
          <StatCard
            key={`${card.label ?? "card"}-${i}`}
            label={card.label ?? "—"}
            value={
              n == null
                ? card.value == null
                  ? "—"
                  : String(card.value)
                : `${n >= 0 ? "+" : ""}${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`
            }
            caption={country}
            tone={tone}
          />
        );
      })}
    </section>
  );
}

function ForecastCell({ row }: { row: EcfcRow }): ReactNode {
  const n = numeric(row.forecast_value);
  if (n == null) {
    return <span style={primaryNumStyle}>—</span>;
  }
  if (row.indicator && DELTA_INDICATORS.has(row.indicator)) {
    return (
      <span style={deltaCellStyle}>
        <DeltaChip value={n} format="raw" fractionDigits={2} />
        {row.unit && <span style={unitStyle}>{row.unit}</span>}
      </span>
    );
  }
  return (
    <span style={primaryNumStyle}>
      {n.toLocaleString("en-US", { maximumFractionDigits: 2 })}
      {row.unit ? <span style={unitStyle}> {row.unit}</span> : null}
    </span>
  );
}

/**
 * Yield implied move per maturity. The backend computes every number (SURF policy path,
 * keyless US ladder); the pane shows them with the formula and the source beside them.
 * A country without a keyless source gets a "no forecast source" row, never an estimate.
 */
function YieldForecastPanel({
  yieldForecast,
  country,
  loading,
  requestFailed,
  errorMessage,
  onRetry,
}: {
  yieldForecast?: EcfcYieldForecast;
  country: string;
  loading: boolean;
  requestFailed: boolean;
  errorMessage?: string;
  onRetry: () => void;
}) {
  const rows = useMemo<EcfcYieldRow[]>(
    () => (Array.isArray(yieldForecast?.rows) ? yieldForecast.rows : []),
    [yieldForecast],
  );
  const COLS: DataGridColumn<EcfcYieldRow>[] = useMemo(
    () => [
      {
        key: "country",
        header: "Country",
        width: 84,
        render: (row) => <span style={metricNameStyle}>{row.country ?? "—"}</span>,
      },
      {
        key: "maturity",
        header: "Maturity (contract)",
        render: (row) =>
          row.maturity ? (
            <span style={yearCellStyle}>{row.maturity}</span>
          ) : (
            <span style={metricCodeStyle}>—</span>
          ),
      },
      {
        key: "current_yield",
        header: "Current yield",
        width: 140,
        numeric: true,
        render: (row) => <span style={primaryNumStyle}>{fmtRate(row.current_yield)}</span>,
      },
      {
        key: "forecast_yield",
        header: "Futures-implied yield",
        width: 140,
        numeric: true,
        render: (row) => <span style={primaryNumStyle}>{fmtRate(row.forecast_yield)}</span>,
      },
      {
        key: "implied_move_bp",
        header: "Implied move (bp)",
        width: 160,
        numeric: true,
        render: (row) => (
          <span style={primaryNumStyle}>{fmtBp(row.implied_move_bp)}</span>
        ),
      },
      {
        key: "status",
        header: "Status",
        width: 180,
        render: (row) => (
          <Pill
            tone={row.status === "ok" ? "positive" : "warn"}
            variant="soft"
            withDot={false}
          >
            {row.status === "ok" ? "policy futures" : "no forecast source"}
          </Pill>
        ),
      },
    ],
    [],
  );

  if (loading) {
    return (
      <div className="u-grid-gap-12">
        <Skeleton height={56} />
        <Skeleton height={200} />
      </div>
    );
  }
  if (requestFailed) {
    return (
      <Empty
        title="Forecast load failed"
        body={errorMessage ?? "—"}
        icon="!"
        action={
          <button onClick={onRetry} className="btn btn--accent">
            Retry
          </button>
        }
      />
    );
  }
  if (!yieldForecast) {
    return (
      <Empty
        title="No yield forecast returned"
        body={`The backend returned no yield block for ${country}.`}
        action={null}
      />
    );
  }
  const asOf = yieldForecast.as_of ? String(yieldForecast.as_of).slice(0, 10) : "—";
  return (
    <div className="u-grid-gap-12" data-testid="ecfc-yield-panel">
      <p role="note" style={yieldNoteStyle}>
        <strong>Formula.</strong> {yieldForecast.formula ?? "—"}
      </p>
      <p role="note" style={yieldNoteStyle} data-testid="ecfc-yield-caveat">
        <strong>Read with care.</strong> These yields are market-implied (risk-neutral) rates
        from policy-futures prices, not an economic forecast.
      </p>
      <p style={yieldSourceStyle}>
        Source: {yieldForecast.source ?? "no keyless source"} · as of {asOf}
        {yieldForecast.base_maturity ? ` · current = ${yieldForecast.base_maturity}` : ""}
      </p>
      {(yieldForecast.forecast_sources ?? []).map((fs) => (
        <p
          key={fs.source ?? fs.reason ?? "forecast-source"}
          role="note"
          data-testid="ecfc-forecast-source"
          data-state={fs.state ?? "unknown"}
          style={yieldSourceStyle}
        >
          Paid forecast source ({fs.source === "trading_economics" ? "Trading Economics" : fs.source ?? "unknown"}):{" "}
          {fs.reason ?? "not configured"}
        </p>
      ))}
      {rows.length === 0 ? (
        <Empty
          title={
            yieldForecast.status === "no_forecast_source"
              ? "No forecast source"
              : "Yield forecast unavailable"
          }
          body={yieldForecast.reason ?? "No yield forecast is available for this view."}
          action={null}
        />
      ) : (
        <DataGrid
          columns={COLS}
          rows={rows}
          rowKey={(row, i) => `${row.country ?? ""}-${row.maturity ?? "none"}-${i}`}
          density="compact"
          ariaLabel="ECFC yield implied move"
        />
      )}
    </div>
  );
}

function fmtRate(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

function fmtBp(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} bp`;
}

const yieldNoteStyle: CSSProperties = {
  margin: 0,
  fontSize: "var(--font-size-sm)",
  color: "var(--text-secondary)",
};

const yieldSourceStyle: CSSProperties = {
  margin: 0,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.04em",
};

function normalizeRows(payload: unknown): EcfcRow[] {
  if (Array.isArray(payload)) {
    return payload.filter((item): item is EcfcRow => typeof item === "object" && item !== null);
  }
  return [];
}

function toYear(value: number | string | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  const n = Number(String(value).slice(0, 4));
  return Number.isFinite(n) ? n : null;
}

function numeric(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const n = Number(value.replace(/[%,]/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
  gap: 10,
};

const metricCellStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 2,
  minWidth: 0,
};

const metricNameStyle: CSSProperties = {
  color: "var(--text-primary)",
  fontWeight: 500,
};

const metricCodeStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.04em",
};

const yearCellStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
  fontWeight: 500,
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

const deltaCellStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
};

const unitStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
};
