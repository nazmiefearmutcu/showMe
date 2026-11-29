/**
 * BISD — BIS statistics by country.
 *
 * Keyless BIS bulk statistics for one area code: credit to the private non-financial
 * sector, residential property prices (real) or debt securities outstanding. The pane
 * shows the chart and a latest-first table; a period with no published value is a dash
 * (a gap), never zero. The BIS dataset id, series key, series title and unit are shown
 * exactly as the BIS file publishes them, so the figure can be traced.
 *
 * Honesty: every panel names its source and as-of date. A feed that cannot be read or a
 * dataset with no matching series is stated with the backend's reason; no rows are
 * invented. Data is refreshed automatically by the live policy (no manual refresh).
 */
import { useMemo, useState, type CSSProperties, type FormEvent } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

export type BisdDatasetId = "credit" | "property_prices" | "debt_securities";

interface BisdRow {
  period: string;
  date: string;
  value: number | null;
}

interface BisdData {
  status?: "ok" | "empty" | "provider_unavailable" | "input_error";
  reason?: string | null;
  dataset?: string;
  dataset_label?: string | null;
  dataset_id?: string | null;
  dataset_filter?: string | null;
  country?: string;
  from_year?: number;
  series_key?: string | null;
  series_title?: string | null;
  unit?: string | null;
  unit_multiplier?: string | null;
  rows?: BisdRow[];
  n?: number;
  gaps?: number;
  as_of?: string | null;
  source?: string;
  source_url?: string | null;
  source_mode?: string;
  fetched_at?: string | null;
  matches?: number;
  methodology?: string;
}

const DATASET_OPTIONS: { value: BisdDatasetId; label: string }[] = [
  { value: "credit", label: "Credit" },
  { value: "property_prices", label: "Property prices" },
  { value: "debt_securities", label: "Debt securities" },
];
const DATASET_IDS: readonly BisdDatasetId[] = DATASET_OPTIONS.map((o) => o.value);

const FROM_YEARS = [1990, 2000, 2010, 2020] as const;
const DEFAULT_COUNTRY = "US";
/** Common BIS area codes offered as suggestions; any valid BIS code can be typed. */
const COUNTRY_SUGGESTIONS = [
  "US",
  "GB",
  "JP",
  "DE",
  "FR",
  "CN",
  "KR",
  "CA",
  "AU",
  "XM",
] as const;

const STATUS_TITLE: Record<string, string> = {
  empty: "No series",
  provider_unavailable: "BIS unavailable",
  input_error: "Check the input",
};

export function BISDPane({ code }: FunctionPaneProps) {
  const [dataset, setDataset] = usePersistentOption<BisdDatasetId>(
    "showme.bisd.dataset",
    DATASET_IDS,
    "credit",
  );
  const [fromYear, setFromYear] = usePersistentOption<number>(
    "showme.bisd.fromYear",
    FROM_YEARS,
    2000,
  );
  const [country, setCountry] = useState<string>(DEFAULT_COUNTRY);
  const [draft, setDraft] = useState<string>(DEFAULT_COUNTRY);

  const params = { dataset, country, from_year: fromYear };
  const { state, data, error, refetch } = useFunction<BisdData>({ code, params });
  const payload = data?.data;
  const isOk = state === "ok" && payload?.status === "ok";
  const rows = useMemo<BisdRow[]>(() => (payload?.rows ?? []) as BisdRow[], [payload]);
  const latestFirst = useMemo(() => [...rows].reverse(), [rows]);
  const observed = payload?.n ?? rows.filter((r) => r.value !== null).length;
  const gaps = payload?.gaps ?? rows.filter((r) => r.value === null).length;
  const datasetLabel =
    payload?.dataset_label ??
    DATASET_OPTIONS.find((o) => o.value === dataset)?.label ??
    "BIS";
  const unitText = unitLabel(payload?.unit, payload?.unit_multiplier);
  const latest = useMemo(
    () => rows.filter((r) => r.value !== null).slice(-1)[0] ?? null,
    [rows],
  );

  const chartSeries = useMemo<TsSeries[]>(() => {
    const points = rows
      .map((r) => ({ t: Date.parse(`${r.date}T00:00:00Z`), v: r.value }))
      .filter((p) => Number.isFinite(p.t));
    return [{ id: "bis", label: payload?.series_title ?? datasetLabel, points }];
  }, [rows, payload, datasetLabel]);

  const columns = useMemo<DataGridColumn<BisdRow>[]>(
    () => [
      {
        key: "period",
        header: "Period",
        width: 120,
        render: (r) => <span style={monoPrimaryStyle}>{r.period}</span>,
      },
      {
        key: "value",
        header: unitText ? `Value (${unitText})` : "Value",
        numeric: true,
        width: 220,
        render: (r) => (
          <span style={r.value === null ? monoMutedStyle : monoStrongStyle}>
            {r.value === null ? "—" : formatValue(r.value)}
          </span>
        ),
      },
      {
        key: "feed",
        header: "Feed",
        width: 96,
        render: (r) =>
          r.value === null ? (
            <Pill tone="muted" variant="soft" withDot={false}>
              gap
            </Pill>
          ) : (
            <Pill tone="positive" variant="soft" withDot={false}>
              published
            </Pill>
          ),
      },
    ],
    [unitText],
  );

  const onCountry = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const next = draft.trim().toUpperCase();
    if (next) setCountry(next);
  };

  const trailing = (
    <FunctionControlGroup>
      <SegmentedControl
        label="DATASET"
        value={dataset}
        options={DATASET_OPTIONS}
        onChange={setDataset}
      />
      <form
        onSubmit={onCountry}
        role="search"
        aria-label="Area code lookup"
        style={formStyle}
      >
        <label className="u-inline-form">
          <span className="u-text-mute">AREA</span>
          <input
            className="input"
            aria-label="BIS area code"
            list="bisd-area-codes"
            maxLength={3}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            style={inputStyle}
            spellCheck={false}
            autoCapitalize="characters"
          />
        </label>
        <datalist id="bisd-area-codes">
          {COUNTRY_SUGGESTIONS.map((area) => (
            <option key={area} value={area} />
          ))}
        </datalist>
        <button type="submit" className="btn">
          Show
        </button>
      </form>
      <label className="u-inline-form">
        <span className="u-text-mute">FROM</span>
        <select
          className="input"
          aria-label="From year"
          value={fromYear}
          onChange={(e) => setFromYear(Number(e.target.value))}
        >
          {FROM_YEARS.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
      </label>
      <LoadStatePill state={state} status={payload?.status ?? "—"} />
    </FunctionControlGroup>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="BIS Statistics"
          subtitle={`${datasetLabel} · ${country} · from ${fromYear}`}
          trailing={trailing}
        />
        <PaneBody>
          <PaneState
            state={state}
            error={error}
            empty={!isOk || rows.length === 0}
            emptyTitle={STATUS_TITLE[payload?.status ?? ""] ?? "No rows"}
            emptyBody={payload?.reason ?? "BIS returned no rows for this selection."}
            emptyIcon="⌂"
            onRetry={refetch}
          >
            <div className="u-grid-gap-14">
              <section style={kpiGridStyle} aria-label="BIS summary">
                <StatCard
                  label="Latest"
                  value={latest && latest.value !== null ? formatValue(latest.value) : "—"}
                  caption={
                    latest
                      ? `${latest.period}${unitText ? ` · ${unitText}` : ""}`
                      : "NO PUBLISHED VALUE"
                  }
                  tone="neutral"
                />
                <StatCard
                  label="Observed periods"
                  value={String(observed)}
                  caption={gaps ? `${gaps} GAP${gaps === 1 ? "" : "S"}` : "NO GAPS"}
                  tone="neutral"
                />
                <StatCard
                  label="Series key"
                  value={payload?.series_key ?? "—"}
                  caption={payload?.dataset_id ? `BIS ${payload.dataset_id}` : "—"}
                  tone="neutral"
                />
                <StatCard
                  label="Source"
                  value={
                    payload?.source_mode === "live_official"
                      ? "LIVE BIS"
                      : (payload?.source_mode ?? "—")
                  }
                  caption={payload?.as_of ? `AS OF ${payload.as_of}` : "—"}
                  tone={payload?.source_mode === "live_official" ? "positive" : "neutral"}
                />
              </section>
              {payload?.series_title ? (
                <p role="note" style={noteStyle}>
                  {payload.series_title}
                  {payload.dataset_filter ? ` — ${payload.dataset_filter}` : ""}
                  {payload.unit_multiplier && payload.unit_multiplier !== "Units"
                    ? ` Values are in ${payload.unit_multiplier.toLowerCase()} of the unit shown.`
                    : ""}
                </p>
              ) : null}
              <TimeSeriesChart
                series={chartSeries}
                height={260}
                title={`${datasetLabel} · ${country}`}
                valueFormat={{ decimals: dataset === "credit" ? 1 : 2 }}
                source={payload?.source ?? null}
                asOf={payload?.as_of ?? null}
                exportName={`bisd-${dataset}-${country}-${fromYear}`}
                hideValueModes
                hidePresets
                emptyText="No published values"
              />
              <DataGrid<BisdRow>
                columns={columns}
                rows={latestFirst}
                rowKey={(r) => r.period}
                ariaLabel="BIS statistics periods"
                density="compact"
              />
            </div>
          </PaneState>
        </PaneBody>
        <PaneFooter>
          <StatusSection label="source" value={payload?.source ?? "BIS"} />
          <StatusDivider />
          <StatusSection label="dataset" value={payload?.dataset_id ?? "—"} />
          <StatusDivider />
          <StatusSection label="status" value={payload?.status ?? "—"} />
          <StatusDivider />
          <StatusSection label="as of" value={payload?.as_of ?? "—"} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── helpers ───────────────────────────────────────────────────────── */

/** The published unit with its multiplier, e.g. "Percentage of GDP" or "US dollar (Millions)". */
export function unitLabel(unit?: string | null, multiplier?: string | null): string | null {
  const base = (unit ?? "").trim();
  const mult = (multiplier ?? "").trim();
  if (!base) return mult && mult !== "Units" ? mult : null;
  return mult && mult !== "Units" ? `${base} (${mult})` : base;
}

function formatValue(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/* ── styles (tokens only) ──────────────────────────────────────────── */

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const noteStyle: CSSProperties = {
  margin: 0,
  border: "1px solid var(--grid-color)",
  borderLeft: "3px solid var(--accent)",
  padding: "8px 10px",
  fontSize: "var(--font-size-md)",
  color: "var(--text-mute)",
};

const formStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
};

const inputStyle: CSSProperties = {
  width: 64,
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  textTransform: "uppercase",
};

const monoPrimaryStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
};

const monoStrongStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  fontWeight: 600,
  textAlign: "right",
};

const monoMutedStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-mute)",
  textAlign: "right",
};
