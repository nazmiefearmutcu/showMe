/**
 * Shared macro-pane kit: LATEST and CHG vs PREV cards, grid CSV and clipboard
 * export over every row (not just the visible page), a footer provenance line,
 * and an offline banner that keeps the last good copy on screen with a retry.
 *
 * Rules the kit enforces: a missing value is an em dash, never zero; a cached or
 * stale copy is always labelled as such; the banner stays until a live answer
 * arrives. Nothing here fabricates a number.
 */
import { useEffect, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { StatCard } from "@/design-system/StatCard";
import type { DataGridColumn } from "@/design-system/DataGrid";
import {
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  type GridCsvColumn,
} from "@/design-system/grid-csv";
import { buildTsvRow, copyTextToClipboard } from "@/design-system/clipboard";
import { computeStats, type ObsPoint } from "./ECST-model";

const DASH = "—";

export interface LatestChangeOptions {
  unit?: string | null;
  /** Caption for the change card, for example "bp" or "pp". */
  changeUnit?: string;
  /** Decimal places for the latest value. */
  digits?: number;
}

/** Plain text for a latest value: a gap is an em dash. */
export function fmtLatest(value: number | null | undefined, digits = 3): string {
  if (value == null || !Number.isFinite(value)) return DASH;
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}

/** Signed change text: a gap is an em dash, zero is shown as zero only when it is real. */
export function fmtChange(value: number | null | undefined, digits = 3): string {
  if (value == null || !Number.isFinite(value)) return DASH;
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${Math.abs(value).toLocaleString("en-US", { maximumFractionDigits: digits })}`;
}

/**
 * LATEST and CHG vs PREV for one observation list, using the ECST computation
 * (`computeStats`). Returns the two card models; both are null-safe.
 */
export function latestChangeCards(
  obs: readonly ObsPoint[],
  options: LatestChangeOptions = {},
): {
  latest: { value: string; caption: string };
  change: { value: string; caption: string; tone: "positive" | "negative" | "neutral" };
} {
  const stats = computeStats(obs);
  const digits = options.digits ?? 3;
  const unit = options.unit ?? "";
  const changeUnit = options.changeUnit ?? unit;
  const latest = stats.latest;
  const prev = stats.prev;
  const change = stats.change;
  const tone: "positive" | "negative" | "neutral" =
    change == null
      ? "neutral"
      : change > 0
        ? "positive"
        : change < 0
          ? "negative"
          : "neutral";
  return {
    latest: {
      value: fmtLatest(latest?.value ?? null, digits),
      caption: latest ? `${unit ? `${unit} · ` : ""}${latest.date}` : "no observation",
    },
    change: {
      value: fmtChange(change, digits),
      caption: prev
        ? `${changeUnit ? `${changeUnit} · ` : ""}vs ${prev.date}`
        : "needs two observations",
      tone,
    },
  };
}

/** Two stat cards, LATEST and CHG vs PREV. */
export function LatestChangeCards({
  obs,
  title,
  options,
  testId,
}: {
  obs: readonly ObsPoint[];
  title: string;
  options?: LatestChangeOptions;
  testId?: string;
}) {
  const cards = useMemo(() => latestChangeCards(obs, options), [obs, options]);
  return (
    <section
      style={cardRowStyle}
      aria-label={`${title} latest and change`}
      data-testid={testId}
    >
      <StatCard
        label="LATEST"
        value={cards.latest.value}
        caption={cards.latest.caption}
        tone="neutral"
      />
      <StatCard
        label="CHG VS PREV"
        value={cards.change.value}
        caption={cards.change.caption}
        tone={cards.change.tone}
      />
    </section>
  );
}

const cardRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
};

/** Whether a payload came from the disk cache (any of the envelope spellings). */
export function isCachedPayload(
  payload: unknown,
  metadata?: Record<string, unknown> | null,
): boolean {
  const body = (payload ?? {}) as Record<string, unknown>;
  return (
    body.cached === true ||
    body.from_cache === true ||
    body.source_mode === "cache" ||
    metadata?.cached === true ||
    metadata?.from_cache === true
  );
}

/** Footer provenance text: source, as-of, fetched time and whether it is a cached copy. */
export function provenanceText(input: {
  source?: string | null;
  asOf?: string | null;
  fetchedAt?: string | null;
  cached?: boolean;
}): string {
  const parts = [`Source: ${input.source || DASH}`];
  parts.push(`as of ${input.asOf || DASH}`);
  parts.push(`fetched ${formatFetched(input.fetchedAt)}`);
  parts.push(input.cached ? "cached copy" : "live");
  return parts.join(" · ");
}

function formatFetched(text: string | null | undefined): string {
  if (!text) return DASH;
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return DASH;
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function ProvenanceLine(
  props: Parameters<typeof provenanceText>[0] & { testId?: string },
) {
  return (
    <span
      className="u-text-mute"
      style={provenanceStyle}
      data-testid={props.testId ?? "macro-provenance"}
    >
      {provenanceText(props)}
    </span>
  );
}

const provenanceStyle: CSSProperties = { fontSize: 12, fontVariantNumeric: "tabular-nums" };

/**
 * Keep the last successful payload so an outage shows the last good copy, labelled,
 * instead of an empty pane. Returns what to draw and whether it is the stored copy.
 *
 * `scope` names the request the payload answered (for example the JSON of the
 * pane's selectors). A stored copy is only offered back for the same scope, so a
 * failed request for another country, bank, date or dataset never shows the
 * previous selection's numbers under the new controls.
 */
export function useLastGood<T>(
  state: "idle" | "loading" | "ok" | "error" | "refreshing",
  payload: T | undefined,
  fetchedAt: string | null | undefined,
  scope = "",
): { shown: T | undefined; usingStoredCopy: boolean; storedAt: string | null } {
  const stored = useRef<{ payload: T; fetchedAt: string | null; scope: string } | null>(null);
  useEffect(() => {
    if ((state === "ok" || state === "refreshing") && payload !== undefined) {
      stored.current = { payload, fetchedAt: fetchedAt ?? null, scope };
    }
  }, [state, payload, fetchedAt, scope]);
  if ((state === "ok" || state === "refreshing") && payload !== undefined) {
    return { shown: payload, usingStoredCopy: false, storedAt: fetchedAt ?? null };
  }
  if (state === "error" && stored.current && stored.current.scope === scope) {
    return {
      shown: stored.current.payload,
      usingStoredCopy: true,
      storedAt: stored.current.fetchedAt,
    };
  }
  return { shown: payload, usingStoredCopy: false, storedAt: null };
}

/** Offline banner: names the stored copy and its time, with a retry. Silent when live. */
export function OfflineBanner({
  active,
  storedAt,
  hasStoredCopy,
  onRetry,
  testId,
}: {
  active: boolean;
  storedAt: string | null;
  hasStoredCopy: boolean;
  onRetry: () => void;
  testId?: string;
}): ReactNode {
  if (!active) return null;
  const when = storedAt ? formatFetched(storedAt) : "an earlier fetch";
  return (
    <div
      role="status"
      aria-live="polite"
      style={bannerStyle}
      data-testid={testId ?? "macro-offline-banner"}
    >
      <strong className="u-text-warn">Offline</strong>
      <span className="u-text-secondary">
        {hasStoredCopy
          ? ` Showing the last cached copy from ${when}. Numbers may be stale until the provider answers.`
          : " The provider did not answer and there is no cached copy yet."}
      </span>
      <button type="button" className="btn" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

const bannerStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 8,
  fontSize: 12,
  padding: "6px 10px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  background: "var(--surface-2)",
};

/** Build the CSV text over every row (pass the full row set, not the visible page). */
export function gridCsvText<T>(columns: GridCsvColumn<T>[], rows: readonly T[]): string {
  return buildGridCsv(columns, [...rows]);
}

/** Download the full row set as CSV, named by the pane and the date. */
export function exportGridCsv<T>(
  base: string,
  columns: GridCsvColumn<T>[],
  rows: readonly T[],
): boolean {
  return downloadGridCsv(gridCsvFilename(base), gridCsvText(columns, rows));
}

/** Tab-separated text (header plus every row) for a spreadsheet paste. */
export function gridTsvText<T>(columns: GridCsvColumn<T>[], rows: readonly T[]): string {
  const header = buildTsvRow(columns.map((c) => c.header));
  const body = rows.map((row) =>
    buildTsvRow(
      columns.map((c) =>
        c.value ? c.value(row) : (row as Record<string, unknown>)[c.key],
      ),
    ),
  );
  return [header, ...body].join("\n");
}

/** Button pair: CSV of all rows and copy of all rows to the clipboard. */
export function ExportButtons<T>({
  base,
  columns,
  rows,
  disabled,
}: {
  base: string;
  columns: GridCsvColumn<T>[];
  rows: readonly T[];
  disabled?: boolean;
}) {
  const off = disabled || rows.length === 0;
  return (
    <span style={buttonRowStyle}>
      <button
        type="button"
        className="btn"
        disabled={off}
        onClick={() => exportGridCsv(base, columns, rows)}
      >
        Export CSV
      </button>
      <button
        type="button"
        className="btn"
        disabled={off}
        onClick={() => copyTextToClipboard(gridTsvText(columns, rows))}
      >
        Copy table
      </button>
    </span>
  );
}

const buttonRowStyle: CSSProperties = {
  display: "inline-flex",
  gap: 6,
  alignItems: "center",
};

/** Cell-level source tooltip text: `"<source> · <as of>"`. */
export function cellSourceTitle(
  source: string | null | undefined,
  asOf: string | null | undefined,
): string {
  return `${source || DASH}${asOf ? ` · ${asOf}` : ""}`;
}

/**
 * Wraps every column's cell in a span whose title is the cell's source and
 * as-of (`cellSourceTitle`), so hovering any value names where it came from.
 * Columns listed in `exclude` (labels, dates that carry their own date) keep
 * their renderer. The built-in sorter and quick filter still read the raw row.
 */
export function withCellSource<T>(
  columns: DataGridColumn<T>[],
  pick: (row: T) => { source?: string | null; asOf?: string | null },
  exclude: readonly string[] = [],
): DataGridColumn<T>[] {
  return columns.map((column) => {
    if (exclude.includes(column.key)) return column;
    const base = column.render;
    return {
      ...column,
      render: (row: T, index: number): ReactNode => {
        const content: ReactNode = base
          ? base(row, index)
          : ((row as unknown as Record<string, ReactNode>)[column.key] ?? DASH);
        const { source, asOf } = pick(row);
        return <span title={cellSourceTitle(source, asOf)}>{content}</span>;
      },
    };
  });
}
