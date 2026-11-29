/**
 * OMON panels: the strike screener and the OI build-up table.
 *
 * Screener filters are read from and written to the page URL query
 * (`?ivMin=0.2&atm=5`), never to browser storage, so a screen can be shared
 * and re-runs on refresh. Build-up needs a prior snapshot; until one exists the
 * panel says "collecting since" instead of showing a classification.
 */
import { useMemo, type CSSProperties } from "react";
import { DataGrid, type DataGridColumn } from "@/design-system";
import {
  applyScreener,
  atmIndex,
  BUILDUP_LABELS,
  buildupCountsForSide,
  decimalToPctInput,
  isActiveFilter,
  rankBuildup,
  sideField,
  EMPTY_FILTERS,
  type BuildupRow,
  type ChainRow,
  type OmonSide,
  type ScreenerFilters,
} from "./OMON-math";
import { fmtStrike } from "./OMON-charts";

/* ── formatting ───────────────────────────────────────────────────────── */

function fmtInt(v: number | null): string {
  return v == null || !Number.isFinite(v) ? "—" : Math.round(v).toLocaleString("en-US");
}

function fmtIvPct(v: number | null): string {
  return v == null || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(1)}%`;
}

function fmtSignedInt(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const r = Math.round(v);
  return `${r > 0 ? "+" : ""}${r.toLocaleString("en-US")}`;
}

function fmtSignedPct(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
}

/* ── screener ─────────────────────────────────────────────────────────── */

const ATM_WINDOW_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "Any strike" },
  { value: "2", label: "±2 strikes" },
  { value: "5", label: "±5 strikes" },
  { value: "10", label: "±10 strikes" },
];

export interface ScreenerPanelProps {
  rows: readonly ChainRow[];
  spot: number | null;
  side: OmonSide;
  filters: ScreenerFilters;
  onChange: (next: ScreenerFilters) => void;
  source: string;
  asOf: string | null;
}

interface ScreenerRowView {
  strike: number;
  oi: number | null;
  volume: number | null;
  iv: number | null;
  distance: number | null;
}

const numInputStyle: CSSProperties = {
  width: 96,
  padding: "4px 6px",
  borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border)",
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};

const fieldLabelStyle: CSSProperties = {
  display: "grid",
  gap: 3,
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
};

function parseNum(raw: string): number | null {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function ScreenerPanel({
  rows,
  spot,
  side,
  filters,
  onChange,
  source,
  asOf,
}: ScreenerPanelProps) {
  const result = useMemo(
    () => applyScreener(rows, spot, side, filters),
    [rows, spot, side, filters],
  );
  const atm = useMemo(() => atmIndex(rows, spot), [rows, spot]);

  const viewRows = useMemo<ScreenerRowView[]>(() => {
    return result.matches.map((r) => {
      const i = rows.indexOf(r);
      return {
        strike: r.strike ?? Number.NaN,
        oi: sideField(r, side, "oi"),
        volume: sideField(r, side, "volume"),
        iv: sideField(r, side, "iv"),
        distance: atm >= 0 && i >= 0 ? i - atm : null,
      };
    });
  }, [result.matches, rows, side, atm]);

  const cols = useMemo<DataGridColumn<ScreenerRowView>[]>(
    () => [
      {
        key: "strike",
        header: "Strike",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.strike,
        render: (r) => fmtStrike(r.strike),
      },
      {
        key: "distance",
        header: "vs ATM",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.distance,
        render: (r) => (r.distance == null ? "—" : fmtSignedInt(r.distance)),
      },
      {
        key: "oi",
        header: "OI",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.oi,
        render: (r) => fmtInt(r.oi),
      },
      {
        key: "volume",
        header: "Vol",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.volume,
        render: (r) => fmtInt(r.volume),
      },
      {
        key: "iv",
        header: "IV",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.iv,
        render: (r) => fmtIvPct(r.iv),
      },
    ],
    [],
  );

  const setNumber = (key: keyof ScreenerFilters, raw: string, scale = 1) => {
    const n = parseNum(raw);
    onChange({ ...filters, [key]: n == null ? null : n / scale });
  };

  const summary =
    result.blocked ??
    `${result.matches.length} of ${result.total} strikes match${
      result.missing > 0 ? ` · ${result.missing} excluded for missing data` : ""
    }`;

  return (
    <section aria-label="Strike screener" style={{ display: "grid", gap: 10 }}>
      <div
        role="group"
        aria-label="Screener filters"
        style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "end" }}
      >
        <label style={fieldLabelStyle}>
          IV min %
          <input
            type="number"
            min={0}
            step={0.5}
            aria-label="IV minimum percent"
            value={decimalToPctInput(filters.ivMin)}
            onChange={(e) => setNumber("ivMin", e.target.value, 100)}
            style={numInputStyle}
          />
        </label>
        <label style={fieldLabelStyle}>
          IV max %
          <input
            type="number"
            min={0}
            step={0.5}
            aria-label="IV maximum percent"
            value={decimalToPctInput(filters.ivMax)}
            onChange={(e) => setNumber("ivMax", e.target.value, 100)}
            style={numInputStyle}
          />
        </label>
        <label style={fieldLabelStyle}>
          Distance from ATM
          <select
            aria-label="Strikes from ATM"
            value={filters.atmWindow == null ? "" : String(filters.atmWindow)}
            onChange={(e) =>
              onChange({
                ...filters,
                atmWindow: e.target.value === "" ? null : Number(e.target.value),
              })
            }
            style={numInputStyle}
          >
            {ATM_WINDOW_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label style={fieldLabelStyle}>
          Min OI
          <input
            type="number"
            min={0}
            step={10}
            aria-label="Minimum open interest"
            value={filters.minOi ?? ""}
            onChange={(e) => setNumber("minOi", e.target.value)}
            style={numInputStyle}
          />
        </label>
        <label style={fieldLabelStyle}>
          Min volume
          <input
            type="number"
            min={0}
            step={10}
            aria-label="Minimum volume"
            value={filters.minVolume ?? ""}
            onChange={(e) => setNumber("minVolume", e.target.value)}
            style={numInputStyle}
          />
        </label>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={!isActiveFilter(filters)}
          onClick={() => onChange(EMPTY_FILTERS)}
        >
          Clear filters
        </button>
      </div>
      <div
        role="status"
        style={{ fontSize: "var(--font-size-sm)", color: "var(--text-primary)" }}
      >
        {summary}
      </div>
      <DataGrid
        columns={cols}
        rows={viewRows}
        rowKey={(r) => `${r.strike}`}
        density="compact"
        ariaLabel={`Screened ${side} strikes`}
        defaultSortKey="strike"
        defaultSortDir="ascending"
        keyboardNavigable
        empty={
          isActiveFilter(filters)
            ? "No strikes match these filters."
            : "Set a filter to narrow the chain."
        }
      />
      <div style={{ fontSize: "var(--font-size-2xs)", color: "var(--text-mute)" }}>
        Source {source} · as of {asOf ?? "—"} · filters are kept in the page URL
      </div>
    </section>
  );
}

/* ── build-up ─────────────────────────────────────────────────────────── */

export interface BuildupPayload {
  status: string;
  baseline_date: string | null;
  collecting_since: string | null;
  live: boolean;
  rows: BuildupRow[];
  counts: Record<string, number>;
}

export interface BuildupPanelProps {
  buildup: BuildupPayload;
  side: OmonSide;
  source: string;
  asOf: string | null;
}

const STATE_TONE: Record<string, string> = {
  long_buildup: "var(--positive)",
  short_covering: "var(--positive)",
  short_buildup: "var(--negative)",
  long_unwinding: "var(--negative)",
  flat: "var(--text-mute)",
};

export function BuildupPanel({ buildup, side, source, asOf }: BuildupPanelProps) {
  const ranked = useMemo(() => rankBuildup(buildup.rows, side), [buildup.rows, side]);

  const cols = useMemo<DataGridColumn<BuildupRow>[]>(
    () => [
      {
        key: "strike",
        header: "Strike",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.strike,
        render: (r) => fmtStrike(r.strike),
      },
      {
        key: "ltp",
        header: "LTP",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.ltp,
        render: (r) => (r.ltp == null ? "—" : r.ltp.toFixed(2)),
      },
      {
        key: "ltp_pct",
        header: "LTP Δ",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.ltp_change_pct,
        render: (r) => fmtSignedPct(r.ltp_change_pct),
      },
      {
        key: "oi",
        header: "OI",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.oi,
        render: (r) => fmtInt(r.oi),
      },
      {
        key: "oi_chg",
        header: "OI Δ",
        numeric: true,
        sortable: true,
        sortValue: (r) => r.oi_change,
        render: (r) => fmtSignedInt(r.oi_change),
      },
      {
        key: "state",
        header: "Build-up",
        sortable: true,
        sortValue: (r) => r.state,
        render: (r) =>
          r.state == null ? (
            "—"
          ) : (
            <span style={{ color: STATE_TONE[r.state] ?? "var(--text-primary)" }}>
              {BUILDUP_LABELS[r.state] ?? r.state}
            </span>
          ),
      },
    ],
    [],
  );

  const sideCounts = useMemo(
    () => buildupCountsForSide(buildup.rows, side),
    [buildup.rows, side],
  );

  if (buildup.status === "collecting_since" || buildup.rows.length === 0) {
    const since = buildup.collecting_since;
    const message =
      buildup.status === "no_common_strikes"
        ? `The stored baseline (${buildup.baseline_date ?? "—"}) shares no strikes with this chain, so no build-up can be classified.`
        : since
          ? `Collecting since ${since}. Build-up compares this chain with the previous trading day's close, so it appears after the next trading day.`
          : "No local history yet. Build-up appears once a live chain has been stored on a previous day.";
    return (
      <section
        aria-label="OI build-up"
        data-testid="omon-buildup-empty"
        style={{ display: "grid", gap: 6 }}
      >
        <div role="status" style={{ fontSize: "var(--font-size-sm)" }}>
          {message}
        </div>
        <div style={{ fontSize: "var(--font-size-2xs)", color: "var(--text-mute)" }}>
          Source {source} · local snapshots · as of {asOf ?? "—"}
        </div>
      </section>
    );
  }

  return (
    <section aria-label="OI build-up" style={{ display: "grid", gap: 10 }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 14,
          fontSize: "var(--font-size-sm)",
        }}
      >
        {Object.entries(BUILDUP_LABELS).map(([key, label]) => (
          <span key={key} style={{ color: STATE_TONE[key] ?? "var(--text-primary)" }}>
            {label}:{" "}
            <span style={{ fontVariantNumeric: "tabular-nums" }}>
              {sideCounts[key] ?? 0}
            </span>
          </span>
        ))}
      </div>
      <DataGrid
        columns={cols}
        rows={ranked}
        rowKey={(r) => `${r.strike}-${r.side}`}
        density="compact"
        ariaLabel={`Build-up for ${side} strikes`}
        defaultSortKey="oi_chg"
        defaultSortDir="descending"
        keyboardNavigable
      />
      <div style={{ fontSize: "var(--font-size-2xs)", color: "var(--text-mute)" }}>
        Baseline: close of {buildup.baseline_date ?? "—"} ·{" "}
        {buildup.live
          ? "live chain"
          : "chain not live: changes reflect the last trade, not today's flow"}{" "}
        · source {source} · as of {asOf ?? "—"}
      </div>
    </section>
  );
}
